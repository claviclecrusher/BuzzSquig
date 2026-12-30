/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { splitMath } from '../../common/mathParts.js';

suite('Formulas in the rules', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	/** Formulas in brackets, displayed ones in two. */
	const shown = (text: string) => splitMath(text).map(({ text, formula, isDisplayed }) => formula === undefined ? text : isDisplayed ? `[[${formula}]]` : `[${formula}]`);

	test('all delimiters of LaTeX, but no dollars of code and prices', () => {
		assert.deepStrictEqual([
			'Scale by $\\sqrt{d_k}$, not $d_k$.',
			'\\(x\\) and \\[ y\n+ 1 \\]',
			'The loss is\n$$\nL = -\\log p\n$$\nfor each token',
			'Costs $5 or $10',
			'Set $HOME and $PATH',
			'Keep `$a$` but $b$',
			'A \\$ stays, $a \\$ b$ too',
			'No formula',
			'',
		].map(shown), [
			['Scale by ', '[\\sqrt{d_k}]', ', not ', '[d_k]', '.'],
			['[x]', ' and ', '[[y\n+ 1]]'],
			['The loss is\n', '[[L = -\\log p]]', '\nfor each token'],
			['Costs $5 or $10'],
			['Set $HOME and $PATH'],
			['Keep `$a$` but ', '[b]'],
			['A \\$ stays, ', '[a \\$ b]', ' too'],
			['No formula'],
			[],
		]);
	});
});
