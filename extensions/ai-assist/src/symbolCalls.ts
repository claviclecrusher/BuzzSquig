/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { languageOf, RawFile } from './symbolExtract';
import { append, isPython, isSameLanguage, lastPart, MapSymbol, outerPart, SymbolModel } from './symbolModel';

// Which function or class of the project a call means. Only what the text makes certain is told: a call of
// something in a variable, for example, is left out.

export interface Call {
	/** The id of the symbol with the call. Missing for code outside of classes and functions. */
	readonly from?: string;
	/** The id of the function or method, or of the class when it has no constructor of its own. */
	readonly to: string;
	/** In how many places. */
	readonly count: number;
}

interface ClassInfo {
	readonly symbol: MapSymbol;
	readonly path: string;
	readonly methods: Map<string, string /* id */>;
}

interface FunctionInfo {
	readonly id: string;
	readonly path: string;
	readonly isTop: boolean;
}

const constructors = ['__init__', 'constructor', 'new'];
const isCpp = (path: string) => languageOf(path) === 'cpp';
const isScript = (path: string) => /\.[cm]?[jt]sx?$/.test(path);
/** A path without what an import can leave out. */
const asModule = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, '').replace(/(?:^|\/)index$/, '');
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

export class SymbolCalls {
	private readonly calls = new Map<string /* path */, readonly Call[]>();
	/** What other files can see of each file. */
	private readonly surfaces = new Map<string /* path */, string>();
	private classes = new Map<string /* id */, ClassInfo>();
	private classesByName = new Map<string, ClassInfo[]>();
	private functions = new Map<string /* last part of the name */, FunctionInfo[]>();
	/** The files of JavaScript by their path as an import writes it. */
	private scripts = new Map<string, string[]>();
	/** What `modules` found. */
	private readonly modulesByName = new Map<string, readonly string[]>();

	of(path: string): readonly Call[] | undefined {
		return this.calls.get(path);
	}

	/** Which folders are projects is different: a name can mean something else in every file. */
	forget(): void {
		this.surfaces.clear();
	}

	/** Takes over changed files of the model and returns the paths whose calls are different now. */
	update(model: SymbolModel, changes: Iterable<string>): string[] {
		let paths = [...changes];
		let isVisible = false;
		for (const path of paths) {
			const symbols = model.files.get(path);
			const surface = symbols && JSON.stringify([model.rawFiles.get(path)?.imports, model.rawFiles.get(path)?.passesOn, model.rawFiles.get(path)?.namespaces, symbols.map(({ id, kind, parent, bases, has }) => [id, kind, parent, bases, has])]);
			if (surface === undefined) {
				isVisible = this.surfaces.delete(path) || isVisible;
			} else if (this.surfaces.get(path) !== surface) {
				this.surfaces.set(path, surface);
				isVisible = true;
			}
		}
		if (isVisible) {
			this.index(model.files);
			paths = [...new Set([...paths, ...model.files.keys()])];
		}
		const changed: string[] = [];
		for (const path of paths) {
			const file = model.rawFiles.get(path);
			const calls = file && this.resolve(model, path, file);
			if (JSON.stringify(calls) !== JSON.stringify(this.calls.get(path))) {
				changed.push(path);
			}
			if (calls) {
				this.calls.set(path, calls);
			} else {
				this.calls.delete(path);
			}
		}
		return changed;
	}

	private index(files: ReadonlyMap<string, readonly MapSymbol[]>): void {
		this.classes = new Map();
		this.classesByName = new Map();
		this.functions = new Map();
		this.scripts = new Map();
		this.modulesByName.clear();
		for (const [path, symbols] of files) {
			if (isScript(path)) {
				append(this.scripts, asModule(path), path);
			}
			for (const symbol of symbols) {
				if (symbol.kind === 'class') {
					const info: ClassInfo = { symbol, path, methods: new Map() };
					this.classes.set(symbol.id, info);
					append(this.classesByName, symbol.name, info);
				}
			}
		}
		for (const [path, symbols] of files) {
			for (const { id, kind, name, parent } of symbols) {
				if (kind === 'class') {
					continue;
				}
				const methods = parent === undefined ? undefined : this.classes.get(parent)?.methods;
				if (methods) {
					// Of several with one name, such as a declaration and its definition, the last counts.
					methods.set(lastPart(name), id);
				} else if (kind === 'function') {
					append(this.functions, lastPart(name), { id, path, isTop: !name.includes('.') });
				}
			}
		}
	}

	private resolve(model: SymbolModel, path: string, file: RawFile): Call[] {
		const symbols = model.files.get(path) ?? [];
		const found: Call[] = [];
		const add = (symbol: MapSymbol | undefined, calls: RawFile['calls']) => {
			const own = symbol?.kind === 'class' ? symbol.id : symbol?.parent;
			const counts = new Map<string, number>();
			for (const [name, count] of calls ?? []) {
				const to = this.target(name, path, file, own, model);
				if (to && to !== symbol?.id) {
					counts.set(to, (counts.get(to) ?? 0) + count);
				}
			}
			for (const [to, count] of counts) {
				found.push({ ...(symbol ? { from: symbol.id } : {}), to, count });
			}
		};
		file.symbols.forEach((symbol, index) => add(symbols[index], symbol.calls));
		add(undefined, file.calls);
		return found;
	}

	private target(name: string, path: string, file: RawFile, own: string | undefined, model: SymbolModel): string | undefined {
		const parts = name.split('.');
		const last = parts[parts.length - 1];
		if (parts[0] === 'self') {
			return own && parts.length > 1 ? this.member(own, parts.slice(1), isPython(path)) : own && parts.length === 1 ? this.construct(own) : undefined;
		}
		if (parts[0] === 'super') {
			const bases = (own && this.classes.get(own)?.symbol.bases) || [];
			// Elsewhere only the first can be the class that is extended; the others are interfaces.
			for (const { target } of isPython(path) ? bases : bases.slice(0, 1)) {
				const method = target && (parts.length > 1 ? this.method(target, parts[1]) : this.construct(target));
				if (method) {
					return method;
				}
			}
			return undefined;
		}
		if (isPython(path)) {
			return this.pythonTarget(name, path, file, model);
		}
		if (isScript(path)) {
			return this.scriptTarget(name, path, file, model);
		}
		if (isCpp(path)) {
			return this.cppTarget(name, path, file, own, model);
		}
		if (path.endsWith('.go')) {
			return this.goTarget(name, path, file, model);
		}
		// Java leaves out `this`.
		const method = own && path.endsWith('.java') ? this.member(own, parts, false) : undefined;
		if (method) {
			return method;
		}
		const outer = outerPart(name);
		const outerType = outer ? model.find(outer, path, file) : undefined;
		if (outerType) {
			return this.method(outerType, last);
		}
		const all = (this.functions.get(last) ?? []).filter(entry => isSameLanguage(path, entry.path));
		const within = lastPart(outer);
		const functions = path.endsWith('.rs') && outer && !['crate', 'super'].includes(within) ? all.filter(entry => `/${entry.path}`.replace(/(?:\/mod)?\.rs$/, '').endsWith(`/${within}`)) : all;
		const type = model.find(name, path, file);
		return this.only(model.near(functions, path), path) ?? (type && !functions.length ? this.construct(type) : undefined);
	}

	private cppTarget(name: string, path: string, file: RawFile, own: string | undefined, model: SymbolModel): string | undefined {
		const scopes = name.split('::');
		const last = scopes.pop()!;
		// `a.f()` is a method of what is in `a`, which is known for the fields of the own class only.
		const method = own && !scopes.length ? this.member(own, last.split('.'), false) : undefined;
		if (method || last.includes('.') || scopes[0] === 'std') {
			return method;
		}
		const outerType = scopes.length ? model.find(scopes.join('.'), path, file) : undefined;
		if (outerType) {
			return this.method(outerType, last);
		}
		const functions = (this.functions.get(last) ?? []).filter(entry => isCpp(entry.path) && (!scopes.length || model.rawFiles.get(entry.path)?.namespaces?.includes(scopes[scopes.length - 1])));
		const type = functions.length ? undefined : model.find([...scopes, last].join('.'), path, file);
		return this.only(model.near(functions, path), path) ?? (type && this.construct(type));
	}

	private goTarget(name: string, path: string, file: RawFile, model: SymbolModel): string | undefined {
		const outer = outerPart(name);
		const all = (this.functions.get(lastPart(name)) ?? []).filter(entry => entry.path.endsWith('.go'));
		if (!outer) {
			return this.only(all.filter(entry => folderOf(entry.path) === folderOf(path)), path);
		}
		const imported = file.imports && Object.hasOwn(file.imports, outer) ? file.imports[outer].split('/') : undefined;
		if (!imported) {
			const type = model.find(outer, path, file);
			return type && this.method(type, lastPart(name));
		}
		// The path of a package starts with the name of the module, which is not in the folders of the project.
		const shared = all.map(entry => {
			const folder = folderOf(entry.path).split('/').slice(0, -1);
			const length = [...folder].reverse().findIndex((part, i) => part !== imported[imported.length - 1 - i]);
			const count = length < 0 ? folder.length : length;
			// One name alone can be a package of someone else, such as `errors`.
			return count > 1 || (count && folder.length === 1) ? count : 0;
		});
		const most = Math.max(1, ...shared);
		return this.only(model.near(all.filter((_, i) => shared[i] === most), path), path);
	}

	private pythonTarget(name: string, path: string, file: RawFile, model: SymbolModel): string | undefined {
		const last = lastPart(name);
		const outer = outerPart(name);
		const origin = model.origin(name, path, file);
		if (origin.kind !== 'project') {
			if (origin.kind === 'external') {
				return undefined;
			}
			// Not imported: then it is in this file.
			const inFile = (id: string | undefined) => id && this.classes.get(id)?.path === path ? id : undefined;
			const own = !outer && this.functions.get(last)?.findLast(entry => entry.path === path)?.id;
			const type = inFile(model.find(outer || last, path, file));
			return own || (type && (outer ? this.method(type, last) : this.construct(type)));
		}
		const functions = (this.functions.get(lastPart(origin.name)) ?? []).filter(entry => entry.isTop && isPython(entry.path));
		const inModule = functions.filter(entry => origin.paths.includes(entry.path));
		if (inModule.length === 1) {
			return inModule[0].id;
		}
		const type = model.find(name, path, file);
		if (type) {
			return this.construct(type);
		}
		// `Class.method`, with an imported class.
		const outerType = outer ? model.find(outer, path, file) : undefined;
		if (outerType) {
			return this.method(outerType, last);
		}
		// A package can pass on what another of its files has.
		const near = model.near(functions, path);
		return !inModule.length && near.length === 1 ? near[0].id : undefined;
	}

	private scriptTarget(name: string, path: string, file: RawFile, model: SymbolModel): string | undefined {
		const [first, ...rest] = name.split('.');
		const last = rest.at(-1) ?? first;
		const imported = file.imports && Object.hasOwn(file.imports, first) ? file.imports[first] : undefined;
		if (imported === undefined) {
			const namespace = rest.at(-2) ?? (rest.length ? first : '');
			const own = (this.functions.get(last) ?? []).filter(entry => {
				const full = entry.id.slice(entry.id.lastIndexOf('#') + 1);
				return entry.path === path && lastPart(full) === last && lastPart(outerPart(full)) === namespace;
			});
			const type = rest.length > 1 ? undefined : model.find(first, path, file);
			return own.length ? own[own.length - 1].id
				: type && this.classes.get(type)?.path === path ? (rest.length ? this.method(type, last) : this.construct(type)) : undefined;
		}
		const [module, original] = imported.split('#');
		if (!/^(?:\.|@\/|~|#|src\/)/.test(module)) {
			return undefined;
		}
		// `import * as x`, `import x`, `import { x }`
		const [wanted, ...members] = original === '' ? rest : [original === 'default' ? first : original, ...rest];
		if (!wanted || members.length > 1) {
			return undefined;
		}
		const modules = this.modules(module, path);
		const exported = original || wanted;
		// A module can pass on what another file has. An alias can mean a folder that is not known.
		const isElsewhere = modules.length ? modules.some(other => model.rawFiles.get(other)?.passesOn?.some(passed => passed === '*' || passed === exported)) : !module.startsWith('.');
		const pick = <T extends { readonly path: string }>(all: readonly T[]): T | undefined => {
			const near = model.near(all, path);
			const inModule = near.filter(entry => modules.includes(entry.path));
			return inModule.length === 1 ? inModule[0] : !inModule.length && isElsewhere && near.length === 1 ? near[0] : undefined;
		};
		if (!members.length) {
			const found = pick((this.functions.get(wanted) ?? []).filter(entry => entry.isTop && isScript(entry.path)));
			if (found) {
				return found.id;
			}
		}
		const type = pick((this.classesByName.get(wanted) ?? []).filter(entry => isScript(entry.path)));
		return type && (members.length ? this.method(type.symbol.id, members[0]) : this.construct(type.symbol.id));
	}

	/** The files that the module which the file at `from` imports can be. */
	private modules(module: string, from: string): readonly string[] {
		const isRelative = module.startsWith('.');
		const parts = isRelative ? folderOf(from).split('/').filter(Boolean) : [];
		for (const part of isRelative ? module.split('/') : []) {
			if (part === '..') {
				parts.pop();
			} else if (part !== '.') {
				parts.push(part);
			}
		}
		if (isRelative) {
			return this.scripts.get(asModule(parts.join('/'))) ?? [];
		}
		const name = `/${asModule(module.replace(/^[@~#]?\/?/, ''))}`;
		let found = this.modulesByName.get(name);
		if (!found) {
			this.modulesByName.set(name, found = [...this.scripts].flatMap(([other, paths]) => `/${other}`.endsWith(name) ? paths : []));
		}
		return found;
	}

	/** The function in this file or else the only one. */
	private only(functions: readonly FunctionInfo[], path: string): string | undefined {
		const own = functions.filter(entry => entry.path === path);
		const found = own.length ? own : functions;
		return found.length === 1 ? found[0].id : undefined;
	}

	private construct(type: string): string {
		const { symbol, methods } = this.classes.get(type)!;
		const own = [...constructors, lastPart(symbol.name)].find(name => methods.has(name));
		return own ? methods.get(own)! : type;
	}

	/** The method of a class or of the classes it extends. */
	private method(type: string, name: string, seen = new Set<string>()): string | undefined {
		const info = this.classes.get(type);
		if (!info || seen.has(type)) {
			return undefined;
		}
		seen.add(type);
		const own = info.methods.get(name);
		if (own) {
			return own;
		}
		for (const { target } of info.symbol.bases ?? []) {
			const found = target && this.method(target, name, seen);
			if (found) {
				return found;
			}
		}
		return undefined;
	}

	/** The one class of the project that a field of a class holds. */
	private held(type: string, attribute: string, seen = new Set<string>()): string | undefined {
		const info = this.classes.get(type);
		if (!info || seen.has(type)) {
			return undefined;
		}
		seen.add(type);
		const own = (info.symbol.has ?? []).filter(entry => entry.attribute === attribute);
		if (own.length) {
			// More than one name: a list of objects, for example, or one of two classes.
			return own.length === 1 && !own[0].isInside ? own[0].target : undefined;
		}
		for (const { target } of info.symbol.bases ?? []) {
			const found = target && this.held(target, attribute, seen);
			if (found) {
				return found;
			}
		}
		return undefined;
	}

	/** What `self.a.b()` calls. In Python an object can be called itself, which for a module of PyTorch means `forward`. */
	private member(type: string, parts: readonly string[], isObjectCallable: boolean): string | undefined {
		let current = type;
		for (const part of parts.slice(0, -1)) {
			const next = this.held(current, part);
			if (!next) {
				return undefined;
			}
			current = next;
		}
		const last = parts[parts.length - 1];
		const method = this.method(current, last);
		if (method || !isObjectCallable) {
			return method;
		}
		const object = this.held(current, last);
		return object && (this.method(object, '__call__') ?? this.method(object, 'forward'));
	}
}
