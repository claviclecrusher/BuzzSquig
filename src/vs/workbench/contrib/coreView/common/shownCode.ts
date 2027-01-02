/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';

/** What an editor shows of `model` that hides its start and its end, or undefined when it shows all of it or nothing. */
export function shownRange(model: ITextModel, hidden: readonly Range[]): Range | undefined {
	const last = model.getLineCount();
	const start = (hidden.find(({ startLineNumber }) => startLineNumber === 1)?.endLineNumber ?? 0) + 1;
	const end = (hidden.find(({ endLineNumber }) => endLineNumber >= last)?.startLineNumber ?? last + 1) - 1;
	return (start > 1 || end < last) && start <= end ? new Range(start, 1, end, model.getLineMaxColumn(end)) : undefined;
}

/** `selections` without the code that is not shown, where a key would change what the user cannot see. */
export function shownSelections(shown: Range, selections: readonly Selection[]): Selection[] {
	const touching = selections.filter(selection => Range.areIntersectingOrTouching(shown, selection));
	if (!touching.length) {
		const isBefore = selections[0].getPosition().isBefore(shown.getStartPosition());
		return [Selection.fromPositions(isBefore ? shown.getStartPosition() : shown.getEndPosition())];
	}
	const within = (position: Position) => position.isBefore(shown.getStartPosition()) ? shown.getStartPosition() : shown.getEndPosition().isBefore(position) ? shown.getEndPosition() : position;
	return touching.map(selection => Selection.fromPositions(within(selection.getSelectionStart()), within(selection.getPosition())));
}

/** The first line of `model` outside of `shown` that `changes` changed, where the user cannot see it. Both are as they are after the changes. */
export function firstHiddenChange(model: ITextModel, shown: Range, changes: IModelContentChangedEvent['changes']): number | undefined {
	// A line break next to what is shown belongs to it: it goes away together with the first or the last line.
	const before = shown.startLineNumber > 1 ? new Position(shown.startLineNumber - 1, model.getLineMaxColumn(shown.startLineNumber - 1)) : shown.getStartPosition();
	const after = shown.endLineNumber < model.getLineCount() ? new Position(shown.endLineNumber + 1, 1) : shown.getEndPosition();
	let moved = 0;
	// From the first to the last, so that what the ones before added is known.
	for (const { rangeOffset, rangeLength, text } of [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset)) {
		const start = model.getPositionAt(rangeOffset + moved);
		const end = model.getPositionAt(rangeOffset + moved + text.length);
		moved += text.length - rangeLength;
		if (start.isBefore(before)) {
			return start.lineNumber;
		}
		if (after.isBefore(end)) {
			return after.isBefore(start) ? start.lineNumber : after.lineNumber;
		}
	}
	return undefined;
}
