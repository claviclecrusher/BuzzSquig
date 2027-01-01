/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { codeHash, IRuleBlock, IRulePlace, IRuleRecord, matchRecords, parseComparison, parseRules, serializeComparison, withResult } from '../../common/comparison.js';

suite('Comparison view', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const place = (path: string, startLine: number, endLine: number, more: Partial<IRulePlace> = {}): IRulePlace => ({ path, startLine, endLine, firstLine: '', lastLine: '', ...more });
	const block = (title: string, ...places: IRulePlace[]): IRuleBlock => ({ title, verdict: 'kept', places });
	const record = (blocks: IRuleBlock[], excluded: IRulePlace[] = []): IRuleRecord => ({ rule: 'a rule', isChecked: true, blocks, excluded });
	const shown = ({ blocks }: IRuleRecord) => blocks.map(({ title, verdict, places }) => `${title} ${verdict}: ${places.map(({ path, startLine, endLine, isByUser }) => `${path} ${startLine}-${endLine}${isByUser ? ' own' : ''}`).join(', ')}`);

	test('each item of a list and each paragraph is a rule', () => {
		const text = [
			'<!--',
			'- An example, not a rule.',
			'-->',
			'Answer in Korean.',
			'Keep it short.',
			'',
			'## Training',
			'- Fix the seed',
			'  of everything:',
			'  - numpy',
			'',
			'  and torch.',
			'* Clip gradients at 1.0. <!-- why? -->',
			'1. First',
			'---',
			'For the data:',
			'',
			'- Do not change data/.',
			'- Clip gradients at 1.0.',
			'',
			'Use this:',
			'```py',
			'- x = 1',
			'',
			'# no heading',
			'```',
		].join('\n');
		assert.deepStrictEqual(parseRules(text), [
			{ text: 'Answer in Korean.\nKeep it short.', line: 4 },
			{ text: 'Fix the seed\n  of everything:\n  - numpy\n  and torch.', line: 8, section: 'Training' },
			{ text: 'Clip gradients at 1.0.', line: 13, section: 'Training' },
			{ text: 'First', line: 14, section: 'Training' },
			{ text: 'Do not change data/.', line: 18, section: 'For the data' },
			{ text: 'Use this:\n```py\n- x = 1\n\n# no heading\n```', line: 21, section: 'Training' },
		]);
		assert.deepStrictEqual(parseRules('Data:\n  - a\n    - more of a\n  - b\n\n 1. c\n'), [
			{ text: 'a\n    - more of a', line: 2, section: 'Data' },
			{ text: 'b', line: 4, section: 'Data' },
			{ text: 'c', line: 6, section: 'Data' },
		]);
		assert.deepStrictEqual([parseRules(''), parseRules('# Title\r\n- a\r\n')], [[], [{ text: 'a', line: 2, section: 'Title' }]]);
	});

	test('a reworded rule keeps its record, another one does not', () => {
		const rules = parseRules('- gradient clipping은 1.0으로 유지한다\n- 대답은 한국어로 한다\n- seed를 고정한다');
		const records = [{ rule: 'gradient clipping은 0.5로 유지한다' }, { rule: 'checkpoint에 config를 저장한다' }, { rule: 'seed를 고정한다' }];
		assert.deepStrictEqual([...matchRecords(rules, records)].map(([{ text }, { rule }]) => [text, rule]), [
			['seed를 고정한다', 'seed를 고정한다'],
			['gradient clipping은 1.0으로 유지한다', 'gradient clipping은 0.5로 유지한다'],
		]);
	});

	test('the file is read as it was written, without what leads out of the folder', () => {
		const records = [record([block('one', place('a.py', 1, 2, { code: 'x', isByUser: true }))], [place('b.py', 3, 3)])];
		assert.deepStrictEqual(parseComparison(serializeComparison(records)), records);
		assert.deepStrictEqual(parseComparison(JSON.stringify({ rules: [{ rule: 'r', blocks: [{ title: 'x', verdict: 'fine', places: [place('../x.py', 1, 1), place('/x.py', 1, 1), place('a.py', 2, 1), place('a.py', 1, 1)] }, { title: 'none', places: [] }] }, null, { rule: 1 }] })),
			[{ rule: 'r', isChecked: false, blocks: [{ title: 'x', places: [place('a.py', 1, 1)] }], excluded: [] }]);
		assert.throws(() => parseComparison('{}'));
		assert.throws(() => parseComparison('<<<<<<< HEAD'));
	});

	test('indentation and empty lines do not change code', () => {
		assert.strictEqual(codeHash(['if a:', '  b()']), codeHash(['    if a:', '', '        b()  ']));
		assert.notStrictEqual(codeHash(['a = 1']), codeHash(['a = 2']));
		assert.notStrictEqual(codeHash(['a', 'b']), codeHash(['ab']));
	});

	test('what the user linked stays and what they took out stays out', () => {
		const before = record([block('seed', place('a.py', 1, 3)), block('', place('b.py', 10, 12, { isByUser: true })), block('own', place('c.py', 1, 1, { isByUser: true }))], [place('a.py', 20, 24)]);
		const found = [block('new', place('b.py', 9, 13), place('a.py', 21, 24)), block('gone', place('a.py', 20, 22)), block('seed', place('a.py', 2, 4))];
		assert.deepStrictEqual(shown(withResult(before, 'a rule', found, () => undefined)), ['seed kept: a.py 2-4', 'own unclear: c.py 1-1 own', 'new kept: b.py 10-12 own']);
	});

	test('a check of some blocks leaves the others as they are', () => {
		const before = record([block('one', place('a.py', 1, 1)), block('two', place('a.py', 5, 5)), block('three', place('a.py', 9, 9, { isByUser: true }))]);
		const result = withResult(before, 'a rule', [{ ...block('two', place('a.py', 6, 6)), verdict: 'broken' }], () => undefined, ({ title }) => title !== 'two');
		assert.deepStrictEqual(shown(result), ['one kept: a.py 1-1', 'two broken: a.py 6-6', 'three kept: a.py 9-9 own']);
	});
});
