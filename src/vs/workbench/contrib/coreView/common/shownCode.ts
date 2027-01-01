/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { ITextModel } from '../../../../editor/common/model.js';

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
