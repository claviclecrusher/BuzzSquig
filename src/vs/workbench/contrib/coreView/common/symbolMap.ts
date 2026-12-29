/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { UriComponents } from '../../../../base/common/uri.js';

// The classes of the project and how they belong together, from the symbol map of the AI Assist extension.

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
	/** The id of the symbol around it. */
	readonly parent?: string;
	readonly bases?: readonly ISymbolReference[];
	/** What an instance holds: `self.attribute = Name()`. */
	readonly has?: readonly (ISymbolReference & { readonly attribute: string })[];
}

export interface ISymbolFile {
	readonly uri: UriComponents;
	/** Missing in an update: the file is gone. */
	readonly symbols?: readonly ISymbolEntry[];
}

export interface ISymbolMap {
	readonly files: readonly ISymbolFile[];
}

// --- the graph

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
	/** Methods of the class, or functions of the file. */
	readonly members: readonly ISymbolEntry[];
	/** Base classes that are not in the project, or not clear. */
	readonly otherBases: readonly string[];
}

/** A line of the diagram, from the upper to the lower block. */
export interface ICoreEdge {
	readonly from: string;
	readonly to: string;
	/** `has`: the upper class holds the lower one. `inherits`: the lower class extends the upper one. */
	readonly kind: 'has' | 'inherits';
	/** The attributes that hold it. */
	readonly label: string;
}

const none: readonly ICoreEdge[] = [];

export class CoreGraph {

	static readonly empty = new CoreGraph([], []);

	readonly nodes: ReadonlyMap<string, ICoreNode>;
	private readonly _down = new Map<string, ICoreEdge[]>();
	private readonly _up = new Map<string, ICoreEdge[]>();
	private readonly _byFile = new Map<string, ICoreNode[]>();
	private _ranked: readonly string[] | undefined;
	private readonly _importance = new Map<string, number>();

	constructor(nodes: readonly ICoreNode[], readonly edges: readonly ICoreEdge[]) {
		this.nodes = new Map(nodes.map(node => [node.id, node]));
		for (const node of nodes) {
			push(this._byFile, node.file, node);
		}
		for (const edge of edges) {
			push(this._down, edge.from, edge);
			push(this._up, edge.to, edge);
		}
	}

	/** The lines to what belongs to `id`. */
	below(id: string): readonly ICoreEdge[] {
		return this._down.get(id) ?? none;
	}

	/** The lines to what `id` belongs to. */
	above(id: string): readonly ICoreEdge[] {
		return this._up.get(id) ?? none;
	}

	inFile(file: string): readonly ICoreNode[] {
		return this._byFile.get(file) ?? [];
	}

	/** Everything below `id`, directly or not, without `id` itself. */
	descendants(id: string): Set<string> {
		const found = new Set<string>();
		const open = [id];
		while (open.length) {
			for (const { to } of this.below(open.pop()!)) {
				if (to !== id && !found.has(to)) {
					found.add(to);
					open.push(to);
				}
			}
		}
		return found;
	}

	/** How many classes belong to `id`, directly or not. */
	importance(id: string): number {
		let importance = this._importance.get(id);
		if (importance === undefined) {
			importance = this.descendants(id).size;
			this._importance.set(id, importance);
		}
		return importance;
	}

	/** All blocks, the most important first. Files come after the classes. */
	get ranked(): readonly string[] {
		return this._ranked ??= [...this.nodes.values()]
			.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'class' ? -1 : 1)
				|| this.importance(b.id) - this.importance(a.id)
				|| this.below(b.id).length - this.below(a.id).length
				|| (a.id < b.id ? -1 : 1))
			.map(node => node.id);
	}

	/** The smallest class around `line` of `file`, or else the block of the file. */
	nodeAt(file: string, line: number): ICoreNode | undefined {
		let found: ICoreNode | undefined;
		for (const node of this.inFile(file)) {
			if (node.kind === 'file') {
				found ??= node;
			} else if (node.startLine <= line && line <= node.endLine && (!found || found.kind === 'file' || node.endLine - node.startLine < found.endLine - found.startLine)) {
				found = node;
			}
		}
		return found;
	}
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const values = map.get(key);
	if (values) {
		values.push(value);
	} else {
		map.set(key, [value]);
	}
}

export function fileName(file: string): string {
	return decodeURIComponent(file.slice(file.lastIndexOf('/') + 1));
}

/**
 * Builds the graph. `files` maps the address of each file to its symbols. The files in `alsoShown` get a block
 * even when they have nothing outside of classes, because something in them has to be shown.
 */
export function buildCoreGraph(files: ReadonlyMap<string, readonly ISymbolEntry[]>, alsoShown: Iterable<string> = []): CoreGraph {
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

	const shown = new Set(alsoShown);
	for (const file of new Set([...files.keys(), ...shown])) {
		const symbols = files.get(file) ?? [];
		const members = new Map<string, ISymbolEntry[]>();
		const functions: ISymbolEntry[] = [];
		for (const symbol of symbols) {
			if (symbol.kind === 'class') {
				if (symbol.parent) {
					connect(symbol.parent, symbol.id, 'has', symbol.name);
				}
			} else if (symbol.parent && classes.has(symbol.parent)) {
				push(members, symbol.parent, symbol);
			} else if (!symbol.parent) {
				functions.push(symbol);
			}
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
			nodes.push({ id: file, kind: 'file', name: fileName(file), file, startLine: 1, endLine: Number.MAX_SAFE_INTEGER, members: functions, otherBases: [] });
		}
	}
	return new CoreGraph(nodes, [...edges.values()].map(({ from, to, kind, attributes }) => ({ from, to, kind, label: attributes.join(', ') })));
}
