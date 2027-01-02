/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The code the user marked as important, and which uncommitted lines are the user's own.

/** What the views keep about a workspace folder, relative to it: one file or folder for each view. */
export const viewFolder = '.nazar/view';
/** The marks, with their order in the algorithm view. */
export const coreMarksPath = `${viewFolder}/algorithm.json`;
/** The AI changes that were accepted, which the structure view does not show as changes of the user. Not for git. */
export const acceptedChangesPath = `${viewFolder}/structure.json`;

/** Lines from 1, inclusive. */
export interface ILines {
	readonly startLine: number;
	readonly endLine: number;
}

export interface ILineAnchors extends ILines {
	/** The first and the last line, to find the code again when the file was changed elsewhere. */
	readonly firstLine: string;
	readonly lastLine: string;
}

export interface ICoreMark extends ILineAnchors {
	readonly id: string;
	/** Relative to the folder, with '/'. */
	readonly path: string;
	readonly note?: string;
	/** Its place in the algorithm view, once the user moved something there. */
	readonly order?: number;
}

interface ICoreMarksFile {
	readonly version: 1;
	readonly marks: readonly Omit<ICoreMark, 'id'>[];
}

const maxAnchorLength = 200;

/** A line as it is kept in a mark. */
export function anchorOf(line: string): string {
	return line.trim().slice(0, maxAnchorLength);
}

/** Reads the file of the marks. Throws when it is not one. */
export function parseMarks(text: string, newId: () => string): ICoreMark[] {
	const content: Partial<ICoreMarksFile> | undefined = JSON.parse(text);
	if (!content || !Array.isArray(content.marks)) {
		throw new Error('No marks');
	}
	const marks: ICoreMark[] = [];
	for (const mark of content.marks as Partial<ICoreMark>[]) {
		const { path, startLine, endLine } = mark ?? {};
		if (typeof path !== 'string' || !isInside(path) || !Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine! < 1 || endLine! < startLine!) {
			continue;
		}
		marks.push({
			id: newId(),
			path,
			startLine: startLine!,
			endLine: endLine!,
			firstLine: typeof mark.firstLine === 'string' ? mark.firstLine : '',
			lastLine: typeof mark.lastLine === 'string' ? mark.lastLine : '',
			...(typeof mark.note === 'string' && mark.note ? { note: mark.note } : {}),
			...(Number.isInteger(mark.order) ? { order: mark.order } : {}),
		});
	}
	return marks;
}

/** The file comes with the project: it must not lead out of its folder. */
export function isInside(path: string): boolean {
	return !!path && !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..');
}

export function serializeMarks(marks: readonly ICoreMark[]): string {
	const sorted = [...marks].sort((a, b) => a.path === b.path ? a.startLine - b.startLine : a.path < b.path ? -1 : 1);
	const content: ICoreMarksFile = {
		version: 1,
		marks: sorted.map(({ path, startLine, endLine, firstLine, lastLine, note, order }) => ({ path, startLine, endLine, firstLine, lastLine, ...(note ? { note } : {}), ...(order !== undefined ? { order } : {}) })),
	};
	return JSON.stringify(content, undefined, '\t') + '\n';
}

/**
 * Where the code of `mark` is in `lines` now. The first and the last line are looked for near the old place;
 * undefined when they are not there any more.
 */
export function findMark(mark: ILineAnchors, lines: readonly string[]): { startLine: number; endLine: number } | undefined {
	const is = (line: number, anchor: string) => line >= 1 && line <= lines.length && anchorOf(lines[line - 1]) === anchor;
	if (is(mark.startLine, mark.firstLine) && is(mark.endLine, mark.lastLine)) {
		return { startLine: mark.startLine, endLine: mark.endLine };
	}
	const starts: number[] = [];
	for (let line = 1; line <= lines.length; line++) {
		if (is(line, mark.firstLine)) {
			starts.push(line);
		}
	}
	const length = mark.endLine - mark.startLine;
	let best: { startLine: number; endLine: number; cost: number } | undefined;
	for (const startLine of starts) {
		// The length counts more than the place: code moves more often than it grows.
		for (let endLine = startLine; endLine <= Math.min(lines.length, startLine + 2 * length + 20); endLine++) {
			if (is(endLine, mark.lastLine)) {
				const cost = 4 * Math.abs(endLine - startLine - length) + Math.abs(startLine - mark.startLine);
				if (!best || cost < best.cost) {
					best = { startLine, endLine, cost };
				}
			}
		}
	}
	return best && { startLine: best.startLine, endLine: best.endLine };
}

/** What is left of `lines` without `excluded`: none, one or two pieces. */
export function withoutLines(lines: ILines, excluded: ILines): ILines[] {
	return [
		{ startLine: lines.startLine, endLine: Math.min(lines.endLine, excluded.startLine - 1) },
		{ startLine: Math.max(lines.startLine, excluded.endLine + 1), endLine: lines.endLine },
	].filter(({ startLine, endLine }) => startLine <= endLine);
}

/** The order in which marks are shown and gone through: by file, then by line. */
export function compareMarks(a: { readonly file: string; readonly startLine: number }, b: { readonly file: string; readonly startLine: number }): number {
	return a.file === b.file ? a.startLine - b.startLine : a.file < b.file ? -1 : 1;
}

/** The mark after or before a line of a file, on through the other files and around at the end. `marks` are in order. */
export function neighbourMark<T extends ILines & { readonly file: string }>(marks: readonly T[], file: string | undefined, line: number, direction: 'next' | 'previous'): T | undefined {
	if (direction === 'next') {
		return (file === undefined ? undefined : marks.find(mark => mark.file === file ? mark.startLine > line : mark.file > file)) ?? marks[0];
	}
	return (file === undefined ? undefined : marks.findLast(mark => mark.file === file ? mark.endLine < line : mark.file < file)) ?? marks[marks.length - 1];
}

// --- uncommitted changes

/** A change against the last commit. Line numbers from 1; the end is exclusive. */
export interface ILineChange {
	readonly originalStart: number;
	readonly originalEnd: number;
	readonly modifiedStart: number;
	readonly modifiedEnd: number;
}

/** The text of an AI change that the user accepted. */
export interface IAcceptedChange {
	readonly added: readonly string[];
	readonly removed: readonly string[];
}

/**
 * The part of the uncommitted changes that the user made: what they accepted from the AI is reviewed
 * and does not show up again. Lines are compared by their text, because the two comparisons can cut a
 * change differently.
 */
export function ownChanges(changes: readonly ILineChange[], original: readonly string[], modified: readonly string[], accepted: readonly IAcceptedChange[]): ILineChange[] {
	if (!accepted.length) {
		return [...changes];
	}
	const added = countLines(accepted.flatMap(change => change.added));
	const removed = countLines(accepted.flatMap(change => change.removed));
	const result: ILineChange[] = [];
	for (const change of changes) {
		const isPureRemoval = change.modifiedStart === change.modifiedEnd;
		const ownAdded = rest(modified, change.modifiedStart, change.modifiedEnd, added);
		const ownRemoved = rest(original, change.originalStart, change.originalEnd, removed);
		if (isPureRemoval) {
			if (ownRemoved) {
				result.push(change);
			}
		} else if (ownAdded) {
			result.push(ownAdded.start === change.modifiedStart && ownAdded.end === change.modifiedEnd ? change : {
				modifiedStart: ownAdded.start,
				modifiedEnd: ownAdded.end,
				originalStart: ownRemoved?.start ?? change.originalStart,
				originalEnd: ownRemoved?.end ?? change.originalStart,
			});
		} else if (ownRemoved) {
			// Next to lines from the AI, above or below them.
			const at = ownRemoved.start > change.originalStart && ownRemoved.end === change.originalEnd ? change.modifiedEnd : change.modifiedStart;
			result.push({ modifiedStart: at, modifiedEnd: at, originalStart: ownRemoved.start, originalEnd: ownRemoved.end });
		}
	}
	return result;
}

/** Whether any line of `change` is still among the uncommitted ones. If not it can be forgotten. */
export function isStillUncommitted(change: IAcceptedChange, changes: readonly ILineChange[], original: readonly string[], modified: readonly string[]): boolean {
	const added = new Set(change.added.filter(line => line.trim()));
	const removed = new Set(change.removed.filter(line => line.trim()));
	return changes.some(({ originalStart, originalEnd, modifiedStart, modifiedEnd }) =>
		modified.slice(modifiedStart - 1, modifiedEnd - 1).some(line => added.has(line))
		|| original.slice(originalStart - 1, originalEnd - 1).some(line => removed.has(line)));
}

function countLines(lines: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of lines) {
		counts.set(line, (counts.get(line) ?? 0) + 1);
	}
	return counts;
}

/** From the first to the last line that is not in `known`, taking off `known` what is. Undefined when all are. Empty lines do not count. */
function rest(lines: readonly string[], start: number, end: number, known: Map<string, number>): { start: number; end: number } | undefined {
	let first: number | undefined;
	let last = 0;
	for (let line = start; line < end; line++) {
		const text = lines[line - 1] ?? '';
		const count = known.get(text) ?? 0;
		if (count) {
			known.set(text, count - 1);
		} else if (text.trim()) {
			first ??= line;
			last = line;
		}
	}
	return first === undefined ? undefined : { start: first, end: last + 1 };
}
