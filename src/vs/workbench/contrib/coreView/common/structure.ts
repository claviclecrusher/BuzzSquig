/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CoreGraph, fileName, ICoreCall, push, StructureChange } from './symbolMap.js';

// The folders and files around the classes and functions of the project, and which of them are open.

/** A folder or a file: a block with other blocks in it. */
export interface IContainer {
	readonly id: string;
	readonly kind: 'folder' | 'file';
	/** A folder with nothing but another folder in it is one with that: `src/models`. */
	readonly name: string;
	/** Its address. */
	readonly uri: string;
	readonly parent: string | undefined;
	/** Containers, or the ids of the classes and functions of a file. */
	readonly children: readonly string[];
	/** What is in it, at any depth. */
	readonly files: number;
	readonly classes: number;
	readonly functions: number;
}

export interface IRootFolder {
	readonly uri: string;
	readonly name: string;
}

/** A line between two blocks that are shown. */
export interface ICallLine {
	readonly from: string;
	readonly to: string;
	readonly count: number;
	readonly change?: StructureChange;
}

const collator = new Intl.Collator(undefined, { numeric: true });

export class Structure {

	readonly containers = new Map<string, IContainer>();
	readonly tops: readonly string[];

	/** `rootOf` tells the folder of the workspace that a file is in. */
	constructor(private readonly _graph: CoreGraph, rootOf: (file: string) => IRootFolder | undefined) {
		interface IFolder { readonly uri: string; readonly name: string; readonly folders: Map<string, IFolder>; readonly files: string[] }
		const roots = new Map<string, IFolder>();
		for (const file of _graph.files) {
			const root = rootOf(file) ?? { uri: file.slice(0, file.lastIndexOf('/')), name: fileName(file.slice(0, file.lastIndexOf('/'))) };
			let folder: IFolder = roots.get(root.uri) ?? { ...root, folders: new Map(), files: [] };
			roots.set(root.uri, folder);
			for (const part of file.slice(root.uri.length).split('/').filter(Boolean).slice(0, -1)) {
				let next: IFolder | undefined = folder.folders.get(part);
				if (!next) {
					folder.folders.set(part, next = { uri: `${folder.uri.replace(/\/$/, '')}/${part}`, name: decodeURIComponent(part), folders: new Map(), files: [] });
				}
				folder = next;
			}
			folder.files.push(file);
		}
		const byName = (a: { readonly name: string }, b: { readonly name: string }) => collator.compare(a.name, b.name);
		const addFolder = (folder: IFolder, parent: string | undefined): IContainer => {
			let name = folder.name;
			while (!folder.files.length && folder.folders.size === 1) {
				[folder] = folder.folders.values();
				name += `/${folder.name}`;
			}
			const id = `folder:${folder.uri}`;
			const inside = childrenOf(folder, id);
			return this._add({
				id, kind: 'folder', name, uri: folder.uri, parent, children: inside.map(child => child.id),
				files: sum(inside, child => child.files), classes: sum(inside, child => child.classes), functions: sum(inside, child => child.functions),
			});
		};
		const addFile = (file: string, parent: string | undefined): IContainer => {
			const nodes = _graph.inFile(file);
			return this._add({
				// The functions first, as a file block shows them right below its name.
				id: containerOf(file), kind: 'file', name: fileName(file), uri: file, parent, children: [...nodes].sort((a, b) => Number(b.kind === 'file') - Number(a.kind === 'file')).map(node => node.id),
				files: 1, classes: nodes.filter(node => node.kind === 'class').length, functions: sum(nodes, node => node.kind === 'file' ? node.members.filter(member => member.name).length : 0),
			});
		};
		const childrenOf = (folder: IFolder, id: string | undefined): IContainer[] => [
			...[...folder.folders.values()].sort(byName).map(child => addFolder(child, id)),
			...folder.files.map(file => addFile(file, id)).sort(byName),
		];
		const all = [...roots.values()];
		this.tops = (all.length === 1 ? childrenOf(all[0], undefined) : all.sort(byName).map(root => addFolder(root, undefined))).map(container => container.id);
	}

	private _add(container: IContainer): IContainer {
		this.containers.set(container.id, container);
		return container;
	}

	/** The containers around a file and the one of the file itself, from the outside. */
	pathTo(file: string): string[] {
		const path: string[] = [];
		for (let id: string | undefined = containerOf(file); id !== undefined && this.containers.has(id); id = this.containers.get(id)!.parent) {
			path.push(id);
		}
		return path.reverse();
	}

	/** The block that stands for a class or for the functions of a file: itself, or the outermost closed container around it. */
	shownFor(node: string, open: ReadonlySet<string>): string {
		return this.pathTo(this._graph.nodes.get(node)!.file).find(id => !open.has(id)) ?? node;
	}

	/**
	 * The two blocks next to each other that a line between two blocks connects: these, or the folders and files around
	 * them in the innermost block that has both. Lines from block to block at any depth would cross everything between.
	 */
	joined(from: string, to: string): [string, string] {
		const pathOf = (id: string) => {
			const node = this._graph.nodes.get(id);
			const path = node ? [id] : [];
			for (let around: string | undefined = node ? containerOf(node.file) : id; around !== undefined; around = this.containers.get(around)?.parent) {
				path.push(around);
			}
			return path.reverse();
		};
		const [a, b] = [pathOf(from), pathOf(to)];
		const split = a.findIndex((id, index) => id !== b[index]);
		return [a[split] ?? from, b[split] ?? to];
	}

	/** How many blocks are around a folder or file, or around a class or the functions of a file. */
	depthOf(id: string): number {
		const node = this._graph.nodes.get(id);
		let depth = node ? 1 : 0;
		for (let around = this.containers.get(node ? containerOf(node.file) : id)?.parent; around !== undefined; around = this.containers.get(around)?.parent) {
			depth++;
		}
		return depth;
	}

	/** Everything that is shown, from the outside. */
	shown(open: ReadonlySet<string>): string[] {
		const found: string[] = [];
		const add = (ids: readonly string[]) => ids.forEach(id => {
			found.push(id);
			if (open.has(id)) {
				add(this.containers.get(id)?.children ?? []);
			}
		});
		add(this.tops);
		return found;
	}
}

/** The id of the block of a file with everything in it. The address alone is the id of its functions. */
export function containerOf(file: string): string {
	return `file:${file}`;
}

/** Joins the calls between the same two blocks, those that are added or removed apart from the others. Calls within one block are left out. */
export function callLines(calls: Iterable<ICoreCall>, structure: Structure, shownFor: (node: string) => string): ICallLine[] {
	const between = new Map<string, { from: string; to: string; count: number; change?: StructureChange }>();
	const add = (lines: typeof between, [from, to]: [string, string], count: number, change: StructureChange | undefined) => {
		const key = `${from}\n${to}\n${change ?? ''}`;
		const line = lines.get(key);
		if (line) {
			line.count += count;
		} else {
			lines.set(key, { from, to, count, ...(change ? { change } : {}) });
		}
	};
	for (const call of calls) {
		const from = shownFor(call.from);
		const to = shownFor(call.to);
		if (from !== to) {
			add(between, [from, to], call.count, call.change);
		}
	}
	const lines: typeof between = new Map();
	for (const { from, to, count, change } of between.values()) {
		add(lines, structure.joined(from, to), count, change);
	}
	return [...lines.values()];
}

/** Sorts things by the block that they are shown in. */
export function groupByShown<T>(things: Iterable<T>, shownFor: (thing: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const thing of things) {
		push(groups, shownFor(thing), thing);
	}
	return groups;
}

function sum<T>(things: readonly T[], value: (thing: T) => number): number {
	return things.reduce((total, thing) => total + value(thing), 0);
}
