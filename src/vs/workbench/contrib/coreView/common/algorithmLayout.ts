/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Places the pieces of code of the algorithm view in columns.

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
