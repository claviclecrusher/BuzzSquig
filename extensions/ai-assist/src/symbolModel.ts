/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { posix } from 'path';
import { ownerOf } from './projectPaths';
import { languageOf, RawFile, RawSymbol, SymbolKind } from './symbolExtract';

// The symbol map of the workspace: which class a name means, and the map as text.

export interface Relation {
	/** As written, such as `nn.Module`. */
	readonly name: string;
	/** The id of the class of the project it means. Missing when that is another library's or not clear. */
	readonly target?: string;
}

/** The form in which the structure view gets it, too. */
export interface MapSymbol {
	/** Path, `#` and qualified name, such as `model.py#GPT.forward`; repeated names get `~2`, `~3`. */
	readonly id: string;
	readonly name: string;
	readonly kind: SymbolKind;
	/** Lines count from 1; the end is inclusive. */
	readonly startLine: number;
	readonly endLine: number;
	readonly signature?: string;
	/** C++: a method that the class only names. Its code is elsewhere. */
	readonly isDeclaration?: true;
	/** As it was before a syntax error that the file has now. */
	readonly isKept?: true;
	/** The id of the class around it. */
	readonly parent?: string;
	readonly bases?: readonly Relation[];
	readonly has?: readonly (Relation & { readonly attribute: string; readonly isInside?: true })[];
	/** What it does, in a sentence. Only in the map as text, not in what the structure view gets. */
	readonly summary?: string;
}

export const lastPart = (name: string) => name.slice(name.lastIndexOf('.') + 1);
export const outerPart = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf('.')));

/** The ids of the symbols of a file, in their order. */
export function idsOf(path: string, file: RawFile): string[] {
	const seen = new Map<string, number>();
	return file.symbols.map(({ name }) => {
		const count = (seen.get(name) ?? 0) + 1;
		seen.set(name, count);
		return `${path}#${name}${count > 1 ? `~${count}` : ''}`;
	});
}

interface ModuleFile {
	readonly path: string;
	/** The folder that the name of the module starts from. */
	readonly root: string;
}

interface ClassEntry {
	readonly id: string;
	readonly path: string;
	readonly name: string;
}

/** What `imports` says about a name. */
export type Origin = { readonly kind: 'unknown' | 'external' } | { readonly kind: 'project'; readonly paths: readonly string[]; /** Without an alias. */ readonly name: string };

export class SymbolModel {
	private readonly raw = new Map<string /* path */, RawFile>();
	private readonly resolved = new Map<string /* path */, readonly MapSymbol[]>();
	private readonly classes = new Map<string /* last part of the name */, ClassEntry[]>();
	/** Python modules by their last part, for `import`. */
	private readonly modules = new Map<string, Set<string /* path */>>();
	private readonly moduleFiles = new Map<string, readonly ModuleFile[]>();
	/** The folders of the repositories, of which several can be open at once. */
	private projects: ReadonlySet<string> = new Set();
	private readonly projectsOfFolders = new Map<string, string>();
	/** What `everythingPassedOn` found since the last change. */
	private readonly starNames = new Map<string, ReadonlyMap<string, readonly string[]>>();
	private readonly namesIn = new WeakMap<RawFile, ReadonlySet<string>>();
	/** What `origin` found since the last change. */
	private readonly origins = new Map<string, Origin>();
	/** Rust: the traits that types implement, which can be written in another file. */
	private readonly traits = new Map<string /* type */, { readonly path: string; readonly trait: string }[]>();

	get files(): ReadonlyMap<string, readonly MapSymbol[]> {
		return this.resolved;
	}

	/** The files as they were parsed. */
	get rawFiles(): ReadonlyMap<string, RawFile> {
		return this.raw;
	}

	/** Takes over changed files (undefined: gone) and returns the paths whose symbols are different now, also because a name means something else. */
	update(changes: ReadonlyMap<string, RawFile | undefined>): string[] {
		const dirty = new Set<string>();
		let modulesChanged = false;
		let scriptsChanged = false;
		this.origins.clear();
		this.starNames.clear();
		for (const [path, file] of changes) {
			const before = this.raw.get(path);
			const namesBefore = this.namesOf(path, before);
			const namesAfter = this.namesOf(path, file);
			this.removeNames(path, namesBefore.keys());
			if (file) {
				this.raw.set(path, file);
				this.addNames(path, file);
			} else {
				this.raw.delete(path);
			}
			for (const name of [...namesBefore.keys(), ...namesAfter.keys()]) {
				if (namesBefore.get(name) !== namesAfter.get(name)) {
					dirty.add(name);
				}
			}
			modulesChanged ||= isPython(path) && (!before !== !file || JSON.stringify([before?.imports, before?.passesOn]) !== JSON.stringify([file?.imports, file?.passesOn]));
			scriptsChanged ||= isScript(path) && (!before !== !file || JSON.stringify(before?.passesOn) !== JSON.stringify(file?.passesOn));
		}
		// A type also changes with a trait that another file implements for it
		for (const [type, implemented] of this.traits) {
			if (implemented.some(({ trait }) => dirty.has(lastPart(trait)))) {
				dirty.add(type);
			}
		}
		if (modulesChanged) {
			this.indexModules();
		}
		const changed: string[] = [];
		for (const [path, file] of this.raw) {
			if (!changes.has(path) && !(file.imports && (modulesChanged && isPython(path) || scriptsChanged && isScript(path))) && !usesAny(file, dirty)) {
				continue;
			}
			const symbols = this.resolve(path, file);
			if (JSON.stringify(symbols) !== JSON.stringify(this.resolved.get(path))) {
				this.resolved.set(path, symbols);
				changed.push(path);
			}
		}
		for (const [path, file] of changes) {
			if (!file && this.resolved.delete(path)) {
				changed.push(path);
			}
		}
		return changed;
	}

	/** Takes over which folders are projects of their own, and returns the paths whose symbols are different now. */
	setProjects(folders: readonly string[]): string[] {
		if (folders.length === this.projects.size && folders.every(folder => this.projects.has(folder))) {
			return [];
		}
		this.projects = new Set(folders);
		this.projectsOfFolders.clear();
		this.origins.clear();
		this.starNames.clear();
		const changed: string[] = [];
		for (const [path, file] of this.raw) {
			const symbols = this.resolve(path, file);
			if (JSON.stringify(symbols) !== JSON.stringify(this.resolved.get(path))) {
				this.resolved.set(path, symbols);
				changed.push(path);
			}
		}
		return changed;
	}

	private projectOf(path: string): string {
		const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
		let project = this.projectsOfFolders.get(folder);
		if (project === undefined) {
			this.projectsOfFolders.set(folder, project = ownerOf(folder, this.projects) ?? '');
		}
		return project;
	}

	/** Those in the project of the file at `from`. Without any, those of other projects unless `isOwnOnly`: a copy of a project next to it has the same names. */
	near<T extends { readonly path: string }>(entries: readonly T[], from: string, isOwnOnly = false): readonly T[] {
		if (!this.projects.size || !entries.length) {
			return entries;
		}
		const project = this.projectOf(from);
		const own = entries.filter(entry => this.projectOf(entry.path) === project);
		return own.length || isOwnOnly ? own : entries;
	}

	/** The names of the classes of a file, each with what others can see of it. */
	private namesOf(path: string, file: RawFile | undefined): Map<string, string> {
		const names = new Map<string, string>();
		const ids = file ? idsOf(path, file) : [];
		for (const [index, { kind, name }] of (file?.symbols ?? []).entries()) {
			if (kind === 'class') {
				names.set(lastPart(name), `${names.get(lastPart(name)) ?? ''} ${ids[index]}`);
			}
		}
		for (const { type, trait } of file?.implemented ?? []) {
			names.set(type, `${names.get(type) ?? ''} ${trait}`);
		}
		return names;
	}

	private addNames(path: string, file: RawFile): void {
		const ids = idsOf(path, file);
		for (const [index, { kind, name }] of file.symbols.entries()) {
			if (kind === 'class') {
				append(this.classes, lastPart(name), { id: ids[index], path, name });
			}
		}
		for (const { type, trait } of file.implemented ?? []) {
			append(this.traits, type, { path, trait });
		}
	}

	private removeNames(path: string, names: Iterable<string>): void {
		for (const name of names) {
			for (const map of [this.classes, this.traits] as Map<string, { readonly path: string }[]>[]) {
				const rest = map.get(name)?.filter(entry => entry.path !== path);
				if (rest?.length) {
					map.set(name, rest);
				} else {
					map.delete(name);
				}
			}
		}
	}

	private indexModules(): void {
		this.modules.clear();
		this.moduleFiles.clear();
		for (const path of this.raw.keys()) {
			if (isPython(path)) {
				const parts = path.replace(/(?:\/__init__)?\.pyi?$/, '').split('/');
				for (const part of new Set(parts)) {
					const paths = this.modules.get(part) ?? new Set();
					this.modules.set(part, paths);
					paths.add(path);
				}
			}
		}
	}

	/** The files of the module `name`, or of the one that `name` is in. */
	private filesOfModule(name: string, from: string): readonly string[] {
		if (name.startsWith('.')) {
			const [, dots, rest] = /^(\.+)(.*)$/.exec(name)!;
			const folder = from.split('/').slice(0, -dots.length);
			const full = [...folder, ...rest.split('.').filter(Boolean)].join('/');
			return this.filesAt(full, true).map(({ path }) => path);
		}
		const found = this.near(this.filesAt(name.replaceAll('.', '/'), false), from);
		// Python looks for it from a folder around the file. The nearest one counts: each experiment can have its own `model.py`.
		const around = found.filter(({ root }) => from.startsWith(root));
		const nearest = Math.max(...around.map(({ root }) => root.length));
		return (around.length ? around.filter(({ root }) => root.length === nearest) : found).map(({ path }) => path);
	}

	/** `isWhole`: `module` is the path from the workspace, not only the end of it. */
	private filesAt(module: string, isWhole: boolean): readonly ModuleFile[] {
		const key = `${isWhole} ${module}`;
		const found = this.moduleFiles.get(key) ?? this.findFilesAt(module, isWhole);
		this.moduleFiles.set(key, found);
		return found;
	}

	private findFilesAt(module: string, isWhole: boolean): ModuleFile[] {
		const parts = module.split('/');
		// The last part can be the class itself.
		for (const length of [parts.length, parts.length - 1]) {
			const wanted = parts.slice(0, length).join('/');
			const found = [...this.modules.get(parts[length - 1]) ?? []].filter(path => {
				const own = path.replace(/(?:\/__init__)?\.pyi?$/, '');
				return isWhole ? own === wanted : own === wanted || own.endsWith(`/${wanted}`);
			});
			if (found.length) {
				return found.map(path => ({ path, root: path.replace(/(?:\/__init__)?\.pyi?$/, '').slice(0, -wanted.length) }));
			}
			// A folder without __init__.py, or a package that is used by its name alone.
			const within = [...this.modules.get(parts[length - 1]) ?? []].filter(path => isWhole ? path.startsWith(`${wanted}/`) : `/${path}`.includes(`/${wanted}/`));
			if (within.length) {
				return within.map(path => ({ path, root: path.slice(0, `/${path}`.indexOf(`/${wanted}/`)) }));
			}
		}
		return [];
	}

	/** Where an imported name comes from. Known for Python only. */
	origin(name: string, path: string, file: RawFile): Origin {
		if (!isPython(path)) {
			return { kind: 'unknown' };
		}
		const [first, ...rest] = name.split('.');
		const imported = file.imports && Object.hasOwn(file.imports, first) ? file.imports[first] : undefined;
		if (imported === undefined) {
			return { kind: 'unknown' };
		}
		const full = [imported, ...rest].join('.');
		// The same name can be another module in another folder
		const key = `${path.slice(0, path.lastIndexOf('/') + 1)} ${full}`;
		let origin = this.origins.get(key);
		if (!origin) {
			const paths = this.filesOfModule(full, path);
			origin = paths.length || imported.startsWith('.') ? { kind: 'project', ...this.passedOn(full, paths) } : { kind: 'external' };
			this.origins.set(key, origin);
		}
		return origin;
	}

	private namesOfFile(path: string): ReadonlySet<string> | undefined {
		const file = this.raw.get(path);
		let names = file && this.namesIn.get(file);
		if (file && !names) {
			names = new Set(file.symbols.map(symbol => symbol.name));
			this.namesIn.set(file, names);
		}
		return names;
	}

	private hasName(path: string, name: string): boolean {
		return !!this.namesOfFile(path)?.has(name);
	}

	/** Follows the name `full`, which is in the modules at `paths`, when those only pass on what another one has, as an `__init__.py` does. */
	private passedOn(full: string, paths: readonly string[], seen = new Set(paths)): { readonly name: string; readonly paths: readonly string[] } {
		const name = lastPart(full);
		for (const path of paths) {
			const file = this.raw.get(path);
			if (!file || this.hasName(path, name)) {
				continue;
			}
			const imported = file.imports && Object.hasOwn(file.imports, name) ? file.imports[name] : undefined;
			const found = imported ? this.passedOn(imported, this.unseen(this.filesOfModule(imported, path), seen), seen)
				: this.passedOn(name, this.unseen(this.everythingPassedOn(path).get(name) ?? [], seen), seen);
			if (found.paths.some(other => this.hasName(other, lastPart(found.name)))) {
				return found;
			}
		}
		return { name: full, paths };
	}

	private unseen(paths: readonly string[], seen: Set<string>): string[] {
		return paths.filter(path => !seen.has(path) && seen.add(path));
	}

	/** For a module that imports everything of others: where each name is that it gets in this way, or is imported. */
	private everythingPassedOn(path: string): ReadonlyMap<string, readonly string[]> {
		const known = this.starNames.get(path);
		if (known) {
			return known;
		}
		const names = new Map<string, readonly string[]>();
		const aliases = new Map<string, readonly string[]>();
		const seen = new Set([path]);
		const queue = [path];
		for (const from of queue) {
			const others = (this.raw.get(from)?.passesOn ?? []).flatMap(module => this.filesOfModule(module, from));
			for (const other of this.unseen(others, seen)) {
				queue.push(other);
				this.namesOfFile(other)?.forEach(name => names.has(name) || names.set(name, [other]));
				Object.keys(this.raw.get(other)?.imports ?? {}).forEach(name => aliases.has(name) || aliases.set(name, [other]));
			}
		}
		aliases.forEach((paths, name) => names.has(name) || names.set(name, paths));
		this.starNames.set(path, names);
		return names;
	}

	/** The one class of the project that `name` means in the file at `path`. */
	find(name: string, path: string, file: RawFile, self?: string): string | undefined {
		const origin = this.origin(name, path, file);
		if (origin.kind === 'external' || (name.startsWith('std.') && languageOf(path) === 'cpp')) {
			return undefined;
		}
		const imported = isScript(path) ? this.findImported(name, path, file, self) : undefined;
		if (imported) {
			return imported.id;
		}
		const outer = outerPart(name);
		const isUnknown = origin.kind === 'unknown' && isPython(path);
		if (isUnknown && file.symbols.some(symbol => symbol.kind === 'function' && symbol.name === name)) {
			return undefined;
		}
		const named = (this.classes.get(lastPart(origin.kind === 'project' ? origin.name : name)) ?? []).filter(entry => entry.id !== self && isSameLanguage(path, entry.path));
		const all = this.near(named, path, isUnknown);
		const narrower = [
			// A name with the class around it.
			outer ? all.filter(entry => entry.name === name) : [],
			origin.kind === 'project' ? named.filter(entry => origin.paths.includes(entry.path)) : all.filter(entry => entry.path === path && !outer),
			all,
		].find(entries => entries.length) ?? [];
		return narrower.length === 1 ? narrower[0].id : undefined;
	}

	/** The class that `name` means when the file imports it from another file of a project in JavaScript, without an id when it is not known. */
	private findImported(name: string, path: string, file: RawFile, self: string | undefined): { readonly id?: string } | undefined {
		const [first, ...rest] = name.split('.');
		const [module, original] = file.imports && Object.hasOwn(file.imports, first) ? file.imports[first].split('#') : [''];
		// An alias for a folder is not known here, and a package can be another folder of the same project.
		if (!module.startsWith('.')) {
			return undefined;
		}
		// `import * as x`, `import x`, `import { y as x }`
		const exported = original === '' ? rest[0] : original === 'default' ? first : original;
		const wanted = asModule(posix.join(posix.dirname(path), module));
		const named = (this.classes.get(rest.at(-1) ?? exported) ?? []).filter(entry => entry.id !== self && isScript(entry.path));
		const all = this.near(named, path);
		const there = named.filter(entry => asModule(entry.path) === wanted);
		if (there.length) {
			return there.length === 1 ? there[0] : {};
		}
		const isPassedOn = scriptEnds.some(end => this.raw.get(`${wanted}${end}`)?.passesOn?.some(passed => passed === '*' || passed === exported));
		return isPassedOn && all.length === 1 ? all[0] : {};
	}

	private resolve(path: string, file: RawFile): MapSymbol[] {
		const ids = idsOf(path, file);
		const relation = (name: string, self?: string): Relation => {
			const target = this.find(name, path, file, self);
			return { name, ...(target ? { target } : {}) };
		};
		return file.symbols.map((symbol, index): MapSymbol => {
			const { name, kind, startLine, endLine, signature, isDeclaration, isKept } = symbol;
			const bases = [...(symbol.bases ?? []), ...(path.endsWith('.rs') && kind === 'class' ? this.traitsOf(name, path) : [])]
				.map(base => relation(base, ids[index]));
			const has = (symbol.has ?? []).map(({ attribute, name, isInside }) => ({ attribute, ...relation(name), ...(isInside ? { isInside } : {}) }))
				// In Python a call can be to a function; classes of others are told by their capital letter.
				.filter(entry => entry.target || !isPython(path) || /^[A-Z]/.test(lastPart(entry.name)) || this.classes.has(lastPart(entry.name)));
			const outer = outerPart(name);
			const parent = outer ? this.parentOf(outer, path, file, ids) : undefined;
			return {
				id: ids[index], name, kind, startLine, endLine,
				...(signature ? { signature } : {}),
				...(isDeclaration ? { isDeclaration } : {}),
				...(isKept ? { isKept } : {}),
				...(parent ? { parent } : {}),
				...(bases.length ? { bases } : {}),
				...(has.length ? { has } : {}),
			};
		});
	}

	private traitsOf(type: string, path: string): string[] {
		const isOnly = this.classes.get(type)?.length === 1;
		return [...new Set((this.traits.get(type) ?? []).filter(entry => isOnly || entry.path === path).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(entry => entry.trait))];
	}

	/** Methods of C++, Go and Rust can stand in another file than their class. */
	private parentOf(outer: string, path: string, file: RawFile, ids: readonly string[]): string | undefined {
		const index = file.symbols.findIndex(symbol => symbol.kind === 'class' && symbol.name === outer);
		if (index >= 0) {
			return ids[index];
		}
		const others = (this.classes.get(lastPart(outer)) ?? []).filter(entry => (entry.name === outer || lastPart(entry.name) === outer) && isSameLanguage(path, entry.path));
		const folder = path.slice(0, path.lastIndexOf('/') + 1);
		const near = others.filter(entry => entry.path.slice(0, entry.path.lastIndexOf('/') + 1) === folder);
		const found = near.length ? near : this.near(others, path);
		return found.length === 1 ? found[0].id : undefined;
	}
}

export function append<T>(map: Map<string, T[]>, key: string, value: T): void {
	const values = map.get(key);
	if (values) {
		values.push(value);
	} else {
		map.set(key, [value]);
	}
}

/** A path of JavaScript without what an import can leave out. */
export const asModule = (path: string) => path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '').replace(/(?:^|\/)index$/, '');
const scriptEnds = ['', '/index'].flatMap(name => ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.d.ts'].map(end => `${name}${end}`));
export const isScript = (path: string) => /\.[cm]?[jt]sx?$/.test(path);

export const isPython = (path: string) => /\.pyi?$/.test(path);

/** Whether the code of one can use the names of the other. */
export function isSameLanguage(path: string, other: string): boolean {
	const family = (of: string) => languageOf(of)?.replace(/^tsx$|^typescript$/, 'javascript');
	return family(path) === family(other);
}

function usesAny(file: RawFile, names: ReadonlySet<string>): boolean {
	return names.size > 0 && (Object.values(file.imports ?? {}).some(imported => names.has(lastPart(imported.slice(imported.indexOf('#') + 1)))) || file.symbols.some((symbol: RawSymbol) =>
		(symbol.kind === 'class' && names.has(lastPart(symbol.name)))
		|| symbol.bases?.some(base => names.has(lastPart(base)))
		|| symbol.has?.some(entry => names.has(lastPart(entry.name)))
		|| (symbol.name.includes('.') && names.has(lastPart(outerPart(symbol.name))))));
}
