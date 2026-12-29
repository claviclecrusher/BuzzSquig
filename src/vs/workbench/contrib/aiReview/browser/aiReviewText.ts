/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { splitLines } from '../../../../base/common/strings.js';
import { StringEdit, StringReplacement } from '../../../../editor/common/core/edits/stringEdit.js';
import { OffsetRange } from '../../../../editor/common/core/ranges/offsetRange.js';
import { PositionOffsetTransformer } from '../../../../editor/common/core/text/positionToOffset.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';

/** A text with changes that wait for review. */
export interface IReviewedText {
	readonly text: string;
	/** The text without the changes. */
	readonly original: string;
	/** Turns the original into the text. */
	readonly edit: StringEdit;
	/** All of the text is new, and its rejection removes it with what holds it. */
	readonly isNew: boolean;
}

/**
 * Applies a change of the user to `original` as well, unless it is inside a waiting change: then it becomes
 * part of that. A waiting change consists of whole lines, so what the user types at the start or the end of
 * one of its lines is inside, and new lines of the user before or after it are not. Lines that a change only
 * removed are not in the text, so nothing next to their place is inside.
 */
export function applyUserEdit({ original, edit }: { original: string; edit: StringEdit }, change: StringReplacement): { original: string; edit: StringEdit; onOriginal: StringEdit } {
	const newRanges = edit.getNewRanges();
	const removal = change.replaceRange.isEmpty ? edit.replacements.findIndex(({ newText }, index) => !newText && newRanges[index].start === change.replaceRange.start) : -1;
	const place = removal < 0 ? undefined : placeNextToRemoval(original, edit.replacements[removal].replaceRange);
	if (place !== undefined) {
		const onOriginal = StringEdit.insert(place, change.newText);
		return {
			original: onOriginal.apply(original),
			edit: new StringEdit(edit.replacements.map(replacement => replacement.replaceRange.start >= place ? replacement.delta(change.newText.length) : replacement)),
			onOriginal,
		};
	}
	const userChange = afterLastLine(edit, newRanges, change);
	const userEdit = StringEdit.single(userChange);
	const { start, endExclusive } = userChange.replaceRange;
	const isAtEdge = edit.replacements.some(({ replaceRange, newText }, index) => newText && (
		endExclusive === newRanges[index].start && !userChange.newText.endsWith('\n') && isLineStart(original, replaceRange.start) && (!/^\r?\n/.test(newText) || newText.endsWith('\n') || !replaceRange.isEmpty)
		|| start === newRanges[index].endExclusive && (!newText.endsWith('\n') || hasNewLastLine(original, replaceRange)) && !/^\r?\n/.test(userChange.newText)));
	const onOriginal = isAtEdge ? undefined : userEdit.tryRebase(edit.inverse(original));
	if (!onOriginal) {
		return { original, edit: edit.compose(userEdit), onOriginal: StringEdit.empty };
	}
	// Next to a waiting change the place in the original does not tell which of the two comes first.
	const delta = userChange.newText.length - userChange.replaceRange.length;
	return {
		original: onOriginal.apply(original),
		edit: new StringEdit(edit.replacements.map((replacement, index) => endExclusive <= newRanges[index].start ? replacement.delta(delta) : replacement)),
		onOriginal,
	};
}

function isLineStart(text: string, offset: number): boolean {
	return offset === 0 || text[offset - 1] === '\n';
}

/** Where text goes in the original that the user inserts at the place of removed lines. Undefined when they are not whole lines. */
function placeNextToRemoval(original: string, { start, endExclusive }: OffsetRange): number | undefined {
	if (isLineStart(original, start) && original[endExclusive - 1] === '\n') {
		// It is at the start of the line below them.
		return endExclusive;
	}
	// At the end of the file the line break before them went with them: it is at the end of the line above them.
	return endExclusive === original.length && /^\r?\n/.test(original.substring(start, start + 2)) ? start : undefined;
}

/** Whether the empty line after a line break at the end of a change belongs to the change: the original ended without one. */
function hasNewLastLine(original: string, { endExclusive }: OffsetRange): boolean {
	return endExclusive === original.length && !isLineStart(original, endExclusive);
}

/** A line break typed at the end of the last line of a waiting change, as the same text one line break later: there it is outside. */
function afterLastLine(edit: StringEdit, newRanges: readonly OffsetRange[], change: StringReplacement): StringReplacement {
	const eol = /^\r?\n/.exec(change.newText)?.[0];
	if (!eol || !change.replaceRange.isEmpty) {
		return change;
	}
	const offset = change.replaceRange.start + eol.length;
	const isAtEnd = edit.replacements.some(({ newText }, index) => newText.length > eol.length && newText.endsWith(eol) && newRanges[index].endExclusive === offset);
	return isAtEnd ? StringReplacement.insert(offset, change.newText.substring(eol.length) + eol) : change;
}

/** Where `after` is different from `before`, in whole lines. */
function lineChanges(before: string, after: string): StringEdit {
	const offsetsBefore = new PositionOffsetTransformer(before);
	const offsetsAfter = new PositionOffsetTransformer(after);
	const linesBefore = splitLines(before);
	const linesAfter = splitLines(after);
	const { changes } = linesDiffComputers.getDefault().computeDiff(linesBefore, linesAfter, { ignoreTrimWhitespace: false, computeMoves: false, maxComputationTimeMs: 1000 });
	return new StringEdit(changes.map(change => {
		const { originalRange, modifiedRange } = change.toRangeMapping2(linesBefore, linesAfter);
		return new StringReplacement(offsetsBefore.getOffsetRange(originalRange), offsetsAfter.getOffsetRange(modifiedRange).substring(after));
	}));
}

/** A waiting change that is also in another version of the text. */
export interface IFoundChange {
	/** Its place in the text that it was made in. */
	readonly range: OffsetRange;
	/** Takes it out of the other version. */
	readonly back: StringReplacement;
}

/**
 * Which of the waiting changes are in `text`, another version of the file such as the one of another branch. `rest` has
 * the others. `kept` has those of which `text` has at least a part.
 */
export function divide(reviewed: IReviewedText, text: string): { readonly found: readonly IFoundChange[]; readonly rest: IReviewedText | undefined; readonly kept: IReviewedText } {
	const { original, edit } = reviewed;
	const ranges = edit.getNewRanges();
	const isSame = reviewed.text === text;
	if (!isSame && (reviewed.isNew || original === text)) {
		return { found: [], rest: reviewed, kept: reviewed.isNew ? reviewed : { text, original, edit: StringEdit.empty, isNew: false } };
	}
	const fromText = isSame ? [] : lineChanges(reviewed.text, text).replacements;
	const fromOriginal = isSame ? [] : lineChanges(original, text).replacements;
	const candidates = edit.replacements.map((replacement, index): IFoundChange | undefined => {
		const range = ranges[index];
		if (fromText.some(({ replaceRange }) => overlaps(replaceRange, range))) {
			return undefined;
		}
		const delta = fromText.filter(({ replaceRange }) => replaceRange.endExclusive <= range.start).reduce((sum, { replaceRange, newText }) => sum + newText.length - replaceRange.length, 0);
		return { range, back: new StringReplacement(range.delta(delta), replacement.replaceRange.substring(original)) };
	});
	// Of equal lines the diff can take one for another. All changes are there when the text is closer to the one with them
	// than to the one without them, and taking them out leaves only what is different anyway.
	const isAll = isSame || candidates.every(candidate => candidate) && size(fromOriginal) > size(fromText)
		&& size(lineChanges(original, new StringEdit(candidates.map(candidate => candidate!.back)).apply(text)).replacements) <= size(fromText);
	const found = new Map<StringReplacement, IFoundChange>();
	const kept: StringReplacement[] = [];
	edit.replacements.forEach((replacement, index) => {
		const candidate = candidates[index];
		const isDifferent = isAll || fromOriginal.some(({ replaceRange }) => overlaps(replaceRange, replacement.replaceRange));
		if (candidate && isDifferent) {
			found.set(replacement, candidate);
			kept.push(replacement);
		} else if (isDifferent && isPartOf(replacement, original, fromText.filter(({ replaceRange }) => overlaps(replaceRange, ranges[index])))) {
			kept.push(replacement);
		}
	});
	const { e1, e2 } = edit.decomposeSplit(replacement => found.has(replacement));
	return {
		found: [...found.values()],
		rest: e2.isEmpty() ? undefined : { text: reviewed.text, original: e1.apply(original), edit: e2, isNew: false },
		kept: { text: new StringEdit(kept).apply(original), original, edit: new StringEdit(kept), isNew: reviewed.isNew },
	};
}

/** How many characters `changes` take away and add. */
function size(changes: readonly StringReplacement[]): number {
	return changes.reduce((sum, { replaceRange, newText }) => sum + replaceRange.length + newText.length, 0);
}

/** Whether something that is only in the new text of `change` is in what others made of it, as when a program formats the file. */
function isPartOf(change: StringReplacement, original: string, others: readonly StringReplacement[]): boolean {
	const wordsOf = (text: string) => text.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
	const before = new Set(wordsOf(change.replaceRange.substring(original)));
	const after = new Set(others.flatMap(({ newText }) => wordsOf(newText)));
	return wordsOf(change.newText).some(word => !before.has(word) && after.has(word));
}

/** Whether two ranges have something in common. An empty one is a place, also at the edge of the other one. */
export function overlaps(one: OffsetRange, other: OffsetRange): boolean {
	return one.intersects(other) || other.isEmpty && one.intersectsOrTouches(other) || one.isEmpty && other.start < one.start && one.start < other.endExclusive;
}

/** The same waiting changes in a text that somebody else changed to `text`. */
export function withText(reviewed: IReviewedText, text: string): IReviewedText {
	if (reviewed.text === text) {
		return reviewed;
	}
	if (reviewed.isNew) {
		return { text, original: '', edit: StringEdit.single(StringReplacement.insert(0, text)), isNew: true };
	}
	const offsetsBefore = new PositionOffsetTransformer(reviewed.text);
	const offsetsAfter = new PositionOffsetTransformer(text);
	const linesBefore = splitLines(reviewed.text);
	const linesAfter = splitLines(text);
	const { changes } = linesDiffComputers.getDefault().computeDiff(linesBefore, linesAfter, { ignoreTrimWhitespace: false, computeMoves: false, maxComputationTimeMs: 1000 });
	const replacements = changes.flatMap(change => (change.innerChanges ?? [change.toRangeMapping2(linesBefore, linesAfter)]).map(({ originalRange, modifiedRange }) =>
		new StringReplacement(offsetsBefore.getOffsetRange(originalRange), offsetsAfter.getOffsetRange(modifiedRange).substring(text))));
	let result: { original: string; edit: StringEdit } = reviewed;
	// From the last to the first, so that each can be taken on its own.
	for (const replacement of replacements.reverse()) {
		result = applyUserEdit(result, replacement);
	}
	return { text, original: result.original, edit: result.edit, isNew: false };
}

/** The same with `eol` as every line break. */
export function withEol(reviewed: IReviewedText, eol: string): IReviewedText {
	const convert = (text: string) => text.replace(/\r\n|\n/g, eol);
	const original = convert(reviewed.original);
	if (original === reviewed.original && convert(reviewed.text) === reviewed.text) {
		return reviewed;
	}
	let offset = 0;
	let newOffset = 0;
	const to = (end: number) => {
		newOffset += convert(reviewed.original.substring(offset, end)).length;
		offset = end;
		return newOffset;
	};
	const edit = new StringEdit(reviewed.edit.replacements.map(({ replaceRange, newText }) => {
		const start = to(replaceRange.start);
		return new StringReplacement(new OffsetRange(start, to(replaceRange.endExclusive)), convert(newText));
	}));
	return { text: edit.apply(original), original, edit, isNew: reviewed.isNew };
}

/** One text out of several, with `separator` between them. */
export function join(parts: readonly IReviewedText[], separator: string): IReviewedText {
	const isNew = parts.every(part => part.isNew);
	let original = '';
	const replacements: StringReplacement[] = [];
	parts.forEach((part, index) => {
		const isLast = index === parts.length - 1;
		if (part.isNew) {
			// The separator is as new as the text.
			const text = index && !parts.slice(0, index).every(part => part.isNew) ? separator + part.text : isLast ? part.text : part.text + separator;
			replacements.push(StringReplacement.insert(original.length, text));
			return;
		}
		if (original.length || parts.slice(0, index).some(part => !part.isNew)) {
			original += separator;
		}
		const start = original.length;
		replacements.push(...part.edit.replacements.map(({ replaceRange, newText }) => new StringReplacement(replaceRange.delta(start), newText)));
		original += part.original;
	});
	const edit = new StringEdit(replacements).normalize();
	return { text: edit.apply(original), original, edit, isNew };
}

/** What waits in each of `ranges`, which do not overlap. A change across several of them keeps the text it replaced in the first one. */
export function pieces({ text, original, edit, isNew }: IReviewedText, ranges: readonly OffsetRange[]): IReviewedText[] {
	// A cut inside a change stays at its place in the original as well where the text around it is the same.
	const toOriginal = edit.inverse(original).replacements.map(replacement => ranges.some(range => range.containsRange(replacement.replaceRange)) ? replacement : replacement.removeCommonSuffixPrefix(text));
	const replacements = ranges.map((): StringReplacement[] => []);
	for (const { replaceRange, newText } of toOriginal) {
		if (replaceRange.isEmpty) {
			const index = ranges.findLastIndex(range => range.start <= replaceRange.start && replaceRange.start <= range.endExclusive);
			replacements[index]?.push(new StringReplacement(replaceRange.delta(-ranges[index].start), newText));
			continue;
		}
		let isFirst = true;
		ranges.forEach((range, index) => {
			const common = range.intersect(replaceRange);
			if (common && !common.isEmpty) {
				replacements[index].push(new StringReplacement(common.delta(-range.start), isFirst ? newText : ''));
				isFirst = false;
			}
		});
	}
	return ranges.map((range, index) => {
		const piece = range.substring(text);
		const back = new StringEdit(replacements[index]);
		return { text: piece, original: back.apply(piece), edit: back.inverse(piece), isNew };
	});
}

/** The ranges of texts that follow each other with `separator` between them. */
export function rangesOf(texts: readonly string[], separator: string): OffsetRange[] {
	let start = 0;
	return texts.map(text => {
		const range = OffsetRange.ofStartAndLength(start, text.length);
		start = range.endExclusive + separator.length;
		return range;
	});
}

export function normalizeEol(text: string): string {
	return text.replace(/\r\n/g, '\n');
}
