/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { compareMarks } from './coreMarks.js';

// Orders the pieces of code of the algorithm view and places them in columns.

/** Something that the algorithm view shows. */
export interface IShownPiece {
	readonly file: string;
	readonly startLine: number;
	/** The place the user gave it. */
	readonly order?: number;
}

/**
 * The order in which pieces are shown: as the user arranged them, else by file and line. A piece without a place
 * goes next to the code that is around it in its file, or to the end when there is none.
 */
export function inShownOrder<T extends IShownPiece>(pieces: readonly T[]): T[] {
	const sorted = [...pieces].sort(compareMarks);
	const result = sorted.filter(({ order }) => order !== undefined).sort((a, b) => a.order! - b.order!);
	if (!result.length) {
		return sorted;
	}
	sorted.forEach((piece, index) => {
		if (piece.order !== undefined) {
			return;
		}
		if (index && sorted[index - 1].file === piece.file) {
			result.splice(result.indexOf(sorted[index - 1]) + 1, 0, piece);
			return;
		}
		const next = sorted.find(({ file, order }) => file === piece.file && order !== undefined);
		result.splice(next ? result.indexOf(next) : result.length, 0, piece);
	});
	return result;
}

/** The ids of all `pieces` in the order in which they are shown once those in `moved` are right before those in `target`. */
export function placeBefore(pieces: readonly (IShownPiece & { readonly id: string })[], moved: readonly string[], target: readonly string[]): string[] {
	const ids = inShownOrder(pieces).map(({ id }) => id);
	const rest = ids.filter(id => !moved.includes(id));
	const index = rest.findIndex(id => target.includes(id));
	return index < 0 ? ids : [...rest.slice(0, index), ...ids.filter(id => moved.includes(id)), ...rest.slice(index)];
}

/**
 * The next or previous of `changes`, which are in the order of `pieces`, seen from a line of a file. That line may be
 * in none of the pieces any more. Around the end it goes on at the other one.
 */
export function neighbourChange<T extends { readonly piece: number; readonly startLine: number }>(pieces: readonly (IShownPiece & { readonly endLine: number })[], changes: readonly T[], from: { readonly file: string; readonly line: number } | undefined, direction: 'next' | 'previous'): T | undefined {
	let at = -1;
	if (from) {
		at = pieces.findIndex(({ file, startLine, endLine }) => file === from.file && startLine <= from.line && from.line <= endLine);
		if (at < 0) {
			const here: IShownPiece = { file: from.file, startLine: from.line };
			// Between two pieces.
			at = inShownOrder<IShownPiece>([...pieces, here]).indexOf(here) - 0.5;
		}
	}
	const distance = ({ piece, startLine }: T) => piece - at || startLine - (from?.line ?? 0);
	return direction === 'next'
		? changes.find(change => distance(change) > 0) ?? changes[0]
		: changes.findLast(change => distance(change) < 0) ?? changes.at(-1);
}

/** The least width of a column when there are several. */
const minColumnWidth = 480;
/** Columns stay as they are until the longest one is this many times as long as it has to be. */
const tolerance = 1.5;

export function columnCount(width: number, gap: number, pieces: number): number {
	return Math.max(1, Math.min(pieces, Math.floor((width + gap) / (minColumnWidth + gap))));
}

/**
 * Puts pieces of the given heights into columns, to be read down one column and then down the next, so that
 * the longest column is as short as possible. Returns the column of each piece.
 */
export function fillColumns(heights: readonly number[], columns: number): number[] {
	const fill = (limit: number): number[] => {
		let column = 0;
		let used = 0;
		return heights.map((height, index) => {
			if (index && used + height > limit) {
				column++;
				used = 0;
			}
			used += height;
			return column;
		});
	};
	let low = Math.max(0, ...heights);
	let high = heights.reduce((sum, height) => sum + height, 0);
	while (high - low > 1) {
		const middle = (low + high) / 2;
		if ((fill(middle).at(-1) ?? 0) < columns) {
			high = middle;
		} else {
			low = middle;
		}
	}
	return fill(high);
}

/**
 * The columns when some pieces are gone or have another height. Pieces keep their column as long as that is not
 * much longer than needed: code should not jump to another place while the user works with it.
 */
export function refillColumns(heights: readonly number[], columns: number, before: readonly (number | undefined)[]): number[] {
	const best = fillColumns(heights, columns);
	const isKnown = (columnsBefore: readonly (number | undefined)[]): columnsBefore is readonly number[] => columnsBefore.every((column, index) => column !== undefined && column < columns && (!index || column >= columnsBefore[index - 1]!));
	return isKnown(before) && longest(heights, before) <= tolerance * longest(heights, best) ? [...before] : best;
}

function longest(heights: readonly number[], columns: readonly number[]): number {
	const sums: number[] = [];
	heights.forEach((height, index) => sums[columns[index]] = (sums[columns[index]] ?? 0) + height);
	return sums.reduce((max, sum) => Math.max(max, sum ?? 0), 0);
}
