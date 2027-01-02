/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { UriComponents } from '../../../../base/common/uri.js';

// The classes of the project and how they belong together, from the symbol map of the AI Assist extension.

/** What changes of the AI that wait for review do to a class, a function or a call. */
export type StructureChange = 'added' | 'removed';

// --- what the extension gives

export interface ISymbolReference {
	/** The name as it is written in the code. */
	readonly name: string;
	/** The id of the one class of the project with that name. Missing when the class is from elsewhere or when there are several. */
	readonly target?: string;
}

export interface ISymbolEntry {
	/** Path, '#' and qualified name, such as `model.py#GPT.forward`. */
	readonly id: string;
	readonly name: string;
	readonly kind: 'class' | 'method' | 'function';
	/** From 1, inclusive. */
	readonly startLine: number;
	readonly endLine: number;
	/** Parameters and the type of the result, as written. */
	readonly signature?: string;
	/** C++: a method that the class only names. Its code is elsewhere. */
	readonly isDeclaration?: boolean;
	/** As it was before a syntax error that the file has now, which hides it. */
	readonly isKept?: boolean;
	/** The id of the symbol around it. */
	readonly parent?: string;
	readonly bases?: readonly ISymbolReference[];
	/** What an instance holds: `self.attribute = Name()`. */
	readonly has?: readonly (ISymbolReference & { readonly attribute: string })[];
}

/** Code that calls something of the project. Only calls that the code makes certain are known. */
export interface ISymbolCall {
	/** The id of the symbol with the call. Missing for code outside of classes and functions. */
	readonly from?: string;
	/** The id of the function or method, or of the class when it has no constructor of its own. */
	readonly to: string;
	/** In how many places. */
	readonly count: number;
	/** Set only by `withChanges`. */
	readonly change?: StructureChange;
}

export interface ISymbolFile {
	readonly uri: UriComponents;
	/** Missing in an update: the file is gone. */
	readonly symbols?: readonly ISymbolEntry[];
	readonly calls?: readonly ISymbolCall[];
}

export interface ISymbolMap {
	readonly files: readonly ISymbolFile[];
}

// --- the graph

/** A method of a class, or a function of a file. */
export interface ICoreMember extends ISymbolEntry {
	/** The address of its file when that is not the one of its block. */
	readonly file?: string;
	/** C++: the id of the line in the class that names it. */
	readonly declaration?: string;
}

/** A block of the diagram: a class, or what a file has outside of classes. */
export interface ICoreNode {
	/** The id of the class, or the address of the file. */
	readonly id: string;
	readonly kind: 'class' | 'file';
	readonly name: string;
	/** The address of the file. */
	readonly file: string;
	readonly startLine: number;
	readonly endLine: number;
	/** Methods of the class, or functions of the file. An entry without a name is the code of the file outside of all of them. */
	readonly members: readonly ICoreMember[];
	/** Base classes that are not in the project, or not clear. */
	readonly otherBases: readonly string[];
	/** Of the whole class or file. The lines of what is removed are those from before. */
	readonly change?: StructureChange;
}

/** How two classes belong together, from the upper to the lower one. */
export interface ICoreEdge {
	readonly from: string;
	readonly to: string;
	/** `has`: the upper class holds the lower one. `inherits`: the lower class extends the upper one. */
	readonly kind: 'has' | 'inherits';
	/** The attributes that hold it. */
	readonly label: string;
}

/** Calls from one member of a block to one of another, or of the same. */
export interface ICoreCall {
	/** The blocks. */
	readonly from: string;
	readonly to: string;
	/** The ids of the members. Missing when the class itself is meant. */
	readonly fromMember?: string;
	readonly toMember?: string;
	readonly count: number;
	readonly change?: StructureChange;
}

export class CoreGraph {

	static readonly empty = new CoreGraph([], [], []);

	readonly nodes: ReadonlyMap<string, ICoreNode>;
	private readonly _byFile = new Map<string, ICoreNode[]>();

	constructor(nodes: readonly ICoreNode[], readonly edges: readonly ICoreEdge[], readonly calls: readonly ICoreCall[]) {
		this.nodes = new Map(nodes.map(node => [node.id, node]));
		for (const node of nodes) {
			push(this._byFile, node.file, node);
		}
	}

	/** The addresses of the files with blocks. */
	get files(): Iterable<string> {
		return this._byFile.keys();
	}

	inFile(file: string): readonly ICoreNode[] {
		return this._byFile.get(file) ?? [];
	}

	/** The smallest class around `line` of `file`, or else the block of the file. Not one that is removed. */
	nodeAt(file: string, line: number): ICoreNode | undefined {
		let found: ICoreNode | undefined;
		for (const node of this.inFile(file)) {
			if (node.change === 'removed') {
				continue;
			}
			if (node.kind === 'file') {
				found ??= node;
			} else if (node.startLine <= line && line <= node.endLine && (!found || found.kind === 'file' || node.endLine - node.startLine < found.endLine - found.startLine)) {
				found = node;
			}
		}
		return found;
	}
}

export function push<K, V>(map: Map<K, V[]>, key: K, ...added: readonly V[]): void {
	const values = map.get(key);
	if (values) {
		values.push(...added);
	} else {
		map.set(key, [...added]);
	}
}

/** The id of the code of a file outside of its classes and functions. */
const outerCodeOf = (file: string) => `${file}#`;

export function fileName(file: string): string {
	return decodeURIComponent(file.slice(file.lastIndexOf('/') + 1));
}

/** The types of the parameters of a C++ function, which tell several of one name apart. */
function parameterTypes(signature: string): string {
	let depth = 0;
	let end = 0;
	const parts = [''];
	for (; end < signature.length; end++) {
		const character = signature[end];
		if ('(<[{'.includes(character)) {
			depth++;
		} else if (')>]}'.includes(character)) {
			depth--;
		}
		if (!depth) {
			break;
		}
		if (character === ',' && depth === 1) {
			parts.push('');
		} else if (end) {
			parts[parts.length - 1] += character;
		}
	}
	const types = parts.map(part => part.replace(/=.*$/, '').trim().replace(/(?<=[\s*&>])\w+(?=(?:\s*\[[^\]]*\])?$)/, '').replace(/\s+/g, ''));
	return `${types.join()}${/^\)\s*const\b/.test(signature.slice(end)) ? ' const' : ''}`;
}

/** C++: finds for the methods that a class only names where their code is, by the id of each. What is not certain is left out. */
function definitionsOf(files: ReadonlyMap<string, readonly ISymbolEntry[]>): Map<string, ICoreMember> {
	const keyOf = ({ parent, name }: ISymbolEntry) => `${parent}\n${name.slice(name.lastIndexOf('.') + 1)}`;
	const declared = new Map<string, ISymbolEntry[]>();
	for (const symbol of [...files.values()].flat()) {
		if (symbol.isDeclaration && symbol.parent) {
			push(declared, keyOf(symbol), symbol);
		}
	}
	const defined = new Map<string, ICoreMember[]>();
	for (const [file, symbols] of declared.size ? files : []) {
		for (const symbol of symbols) {
			if (symbol.kind === 'method' && !symbol.isDeclaration && declared.has(keyOf(symbol))) {
				push(defined, keyOf(symbol), { ...symbol, file });
			}
		}
	}
	const found = new Map<string, ICoreMember>();
	for (const [key, definitions] of defined) {
		const left = new Set(definitions);
		const open = declared.get(key)!.filter(declaration => {
			const types = parameterTypes(declaration.signature ?? '');
			const same = [...left].filter(({ signature }) => parameterTypes(signature ?? '') === types);
			if (same.length === 1) {
				found.set(declaration.id, same[0]);
				left.delete(same[0]);
			}
			return same.length !== 1;
		});
		// A type can be written in two ways, such as `Size` and `Net::Size`.
		if (open.length === 1 && left.size === 1) {
			found.set(open[0].id, [...left][0]);
		}
	}
	return found;
}

/**
 * Builds the graph. `files` maps the address of each file to its symbols. The files in `alsoShown` get a block
 * even when they have nothing outside of classes, because something in them has to be shown. `changes` has the ids of
 * classes and functions, and the addresses of files, that are added or removed.
 */
export function buildCoreGraph(files: ReadonlyMap<string, readonly ISymbolEntry[]>, callsOf: ReadonlyMap<string, readonly ISymbolCall[]>, alsoShown: Iterable<string> = [], changes: ReadonlyMap<string, StructureChange> = new Map()): CoreGraph {
	const changeOf = (id: string) => changes.has(id) ? { change: changes.get(id) } : {};
	const nodes: ICoreNode[] = [];
	const edges = new Map<string, { from: string; to: string; kind: ICoreEdge['kind']; attributes: string[] }>();
	const classes = new Set<string>();
	for (const symbols of files.values()) {
		for (const symbol of symbols) {
			if (symbol.kind === 'class') {
				classes.add(symbol.id);
			}
		}
	}
	const connect = (from: string, to: string | undefined, kind: ICoreEdge['kind'], attribute?: string) => {
		if (!to || !classes.has(from) || !classes.has(to) || from === to) {
			return;
		}
		const key = `${kind}\n${from}\n${to}`;
		const edge = edges.get(key);
		if (!edge) {
			edges.set(key, { from, to, kind, attributes: attribute ? [attribute] : [] });
		} else if (attribute && !edge.attributes.includes(attribute)) {
			edge.attributes.push(attribute);
		}
	};

	/** The block and the member that each symbol is. */
	const places = new Map<string, { node: string; member?: string }>();
	const shown = new Set(alsoShown);
	const definitions = definitionsOf(files);
	const shownByDeclaration = new Set([...definitions.values()].map(({ id }) => id));
	// What the AI added or removed of only one of them has to be seen as that.
	const isOneChange = (declaration: string, id: string) => changes.get(declaration) === changes.get(id) || !changes.has(declaration) && changes.get(id) === 'added';
	for (const file of new Set([...files.keys(), ...shown])) {
		const symbols = files.get(file) ?? [];
		const members = new Map<string, ICoreMember[]>();
		const functions: ISymbolEntry[] = [];
		for (const symbol of symbols) {
			if (symbol.kind === 'class') {
				places.set(symbol.id, { node: symbol.id });
				if (symbol.parent) {
					connect(symbol.parent, symbol.id, 'has', symbol.name);
				}
			} else if (symbol.parent && classes.has(symbol.parent)) {
				const definition = definitions.get(symbol.id);
				const isJoined = definition && isOneChange(symbol.id, definition.id);
				if (definition) {
					const { file: of, ...method } = definition;
					const member = { ...method, ...(of === file ? {} : { file: of }), ...(isJoined ? { declaration: symbol.id } : {}) };
					push(members, symbol.parent, ...(isJoined ? [member] : [symbol, member]));
				} else if (!shownByDeclaration.has(symbol.id)) {
					push(members, symbol.parent, symbol);
				}
				places.set(symbol.id, { node: symbol.parent, member: isJoined ? definition.id : symbol.id });
			} else if (!symbol.parent) {
				functions.push(symbol);
				places.set(symbol.id, { node: file, member: symbol.id });
			}
		}
		if (callsOf.get(file)?.some(call => !call.from)) {
			functions.push({ id: outerCodeOf(file), name: '', kind: 'function', startLine: 1, endLine: 1 });
		}
		for (const symbol of symbols) {
			if (symbol.kind !== 'class') {
				continue;
			}
			const bases = symbol.bases ?? [];
			nodes.push({
				id: symbol.id,
				kind: 'class',
				name: symbol.name,
				file,
				startLine: symbol.startLine,
				endLine: symbol.endLine,
				members: members.get(symbol.id) ?? [],
				otherBases: bases.filter(base => !base.target || !classes.has(base.target)).map(base => base.name),
				...changeOf(symbol.id),
			});
			for (const base of bases) {
				if (base.target) {
					connect(base.target, symbol.id, 'inherits');
				}
			}
			for (const part of symbol.has ?? []) {
				connect(symbol.id, part.target, 'has', part.attribute);
			}
		}
		if (functions.length || shown.has(file)) {
			nodes.push({ id: file, kind: 'file', name: fileName(file), file, startLine: 1, endLine: Number.MAX_SAFE_INTEGER, members: functions, otherBases: [], ...changeOf(file) });
		}
	}
	const calls: ICoreCall[] = [];
	for (const [file, own] of callsOf) {
		for (const call of own) {
			const from = call.from === undefined ? { node: file, member: outerCodeOf(file) } : places.get(call.from);
			const to = places.get(call.to);
			if (from && to) {
				calls.push({ from: from.node, to: to.node, fromMember: from.member, toMember: to.member, count: call.count, ...(call.change ? { change: call.change } : {}) });
			}
		}
	}
	return new CoreGraph(nodes, [...edges.values()].map(({ from, to, kind, attributes }) => ({ from, to, kind, label: attributes.join(', ') })), calls);
}
