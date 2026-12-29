/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ISymbolCall, ISymbolEntry, StructureChange } from './symbolMap.js';

// What changes of the AI that wait for review add to the structure of the project and take from it.

/** The symbols and calls of a file without the changes that wait. Without `symbols` the file would not exist. */
export interface IFileBefore {
	readonly symbols?: readonly ISymbolEntry[];
	readonly calls?: readonly ISymbolCall[];
}

export interface IChangedStructure {
	/** With what is removed, at its old place. */
	readonly files: ReadonlyMap<string, readonly ISymbolEntry[]>;
	/** With the calls that are removed. A call with more places than before is there twice: as it was, and what is added. */
	readonly calls: ReadonlyMap<string, readonly ISymbolCall[]>;
	/** By the id of the class or function, or by the address of a file that is new. */
	readonly changes: ReadonlyMap<string, StructureChange>;
}

/** Compares the map with `before`, which has the files that would be different without the changes. */
export function withChanges(files: ReadonlyMap<string, readonly ISymbolEntry[]>, calls: ReadonlyMap<string, readonly ISymbolCall[]>, before: ReadonlyMap<string, IFileBefore>): IChangedStructure {
	const changes = new Map<string, StructureChange>();
	if (!before.size) {
		return { files, calls, changes };
	}
	const allFiles = new Map(files);
	const allCalls = new Map(calls);
	for (const [file, old] of before) {
		const symbols = [...files.get(file) ?? []];
		const oldSymbols = old.symbols ?? [];
		if (!old.symbols) {
			changes.set(file, 'added');
		}
		const oldIds = new Set(oldSymbols.map(({ id }) => id));
		for (const { id } of symbols) {
			if (!oldIds.has(id)) {
				changes.set(id, 'added');
			}
		}
		let place = 0;
		for (const symbol of oldSymbols) {
			const index = symbols.findIndex(({ id }) => id === symbol.id);
			if (index < 0) {
				changes.set(symbol.id, 'removed');
				symbols.splice(place++, 0, symbol);
			} else {
				place = index + 1;
			}
		}
		allFiles.set(file, symbols);
		allCalls.set(file, compareCalls(calls.get(file) ?? [], old.calls ?? []));
	}
	return { files: allFiles, calls: allCalls, changes };
}

function compareCalls(now: readonly ISymbolCall[], old: readonly ISymbolCall[]): ISymbolCall[] {
	const keyOf = ({ from, to }: ISymbolCall) => `${from ?? ''}\n${to}`;
	const oldCounts = new Map(old.map(call => [keyOf(call), call.count]));
	const found: ISymbolCall[] = [];
	for (const call of now) {
		const count = oldCounts.get(keyOf(call)) ?? 0;
		oldCounts.delete(keyOf(call));
		if (count) {
			found.push({ ...call, count: Math.min(count, call.count) });
		}
		if (count !== call.count) {
			found.push({ ...call, count: Math.abs(call.count - count), change: call.count > count ? 'added' : 'removed' });
		}
	}
	for (const call of old) {
		if (oldCounts.has(keyOf(call))) {
			found.push({ ...call, change: 'removed' });
		}
	}
	return found;
}
