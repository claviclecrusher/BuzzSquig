/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { Selection } from '../../../../../editor/common/core/selection.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { firstHiddenChange, shownRange, shownSelections } from '../../common/shownCode.js';

suite('Shown code', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('selections stay within what is shown', () => {
		const model = createTextModel('one\ntwo\nthree\nfour\nfive');
		const shown = shownRange(model, [new Range(1, 1, 1, 1), new Range(4, 1, 5, 1)])!;
		const select = (...selections: [number, number, number, number][]) => shownSelections(shown, selections.map(selection => new Selection(...selection))).map(String);
		assert.deepStrictEqual({
			shown: String(shown),
			whole: shownRange(model, []),
			nothing: shownRange(model, [new Range(1, 1, 5, 1)]),
			all: select([1, 1, 5, 5]),
			backwards: select([3, 2, 1, 1]),
			before: select([1, 2, 1, 2]),
			after: select([5, 1, 5, 3]),
			inside: select([2, 2, 3, 1]),
			several: select([1, 1, 1, 2], [2, 1, 2, 2], [5, 1, 5, 2]),
		}, {
			shown: '[2,1 -> 3,6]',
			whole: undefined,
			nothing: undefined,
			all: ['[2,1 -> 3,6]'],
			backwards: ['[3,2 -> 2,1]'],
			before: ['[2,1 -> 2,1]'],
			after: ['[3,6 -> 3,6]'],
			inside: ['[2,2 -> 3,1]'],
			several: ['[2,1 -> 2,2]'],
		});
		model.dispose();
	});

	test('finds the changes in code that is not shown', () => {
		const changed = (...edits: [Range, string][]) => {
			const model = createTextModel('one\ntwo\nthree\nfour\nfive');
			const hidden = model.deltaDecorations([], [{ range: new Range(1, 1, 1, 1), options: { description: 'test' } }, { range: new Range(4, 1, 5, 1), options: { description: 'test' } }]);
			let line: number | undefined;
			const listener = model.onDidChangeContent(({ changes }) => line = firstHiddenChange(model, shownRange(model, hidden.map(id => model.getDecorationRange(id)!))!, changes));
			model.applyEdits(edits.map(([range, text]) => ({ range, text })));
			listener.dispose();
			model.dispose();
			return line;
		};
		assert.deepStrictEqual({
			typed: changed([new Range(2, 1, 2, 1), 'x'], [new Range(3, 6, 3, 6), '\nx']),
			lastLineDeleted: changed([new Range(2, 4, 3, 6), '']),
			above: changed([new Range(1, 2, 1, 2), 'x']),
			below: changed([new Range(5, 1, 5, 3), '']),
			onlyBelow: changed([new Range(2, 1, 2, 4), '2\n2'], [new Range(4, 1, 4, 5), '4']),
			inOne: changed([new Range(1, 2, 5, 2), 'x\ny\nz']),
			everywhere: changed([new Range(1, 1, 1, 4), '1'], [new Range(2, 1, 2, 4), '2\n2'], [new Range(4, 1, 4, 5), '4'], [new Range(5, 1, 5, 5), '5']),
		}, { typed: undefined, lastLineDeleted: undefined, above: 1, below: 5, onlyBelow: 5, inOne: 1, everywhere: 1 });
	});
});
