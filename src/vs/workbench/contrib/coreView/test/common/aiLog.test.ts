/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { connected, findInText, hasText, parseAiLog } from '../../common/aiLog.js';

suite('AI log', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const time = '2026-12-30T08:00:00.000Z';
	const log = (...entries: object[]) => parseAiLog(entries.map(entry => JSON.stringify({ time, ...entry })).join('\n'));

	test('decisions with reasons and actions, the newest request first', () => {
		const requests = log(
			{ kind: 'request', id: 'a', mode: 'auto', text: 'Fix it' },
			{ kind: 'decisions', request: 'a', reasons: [{ id: 'r1', text: 'A' }, { id: 'r2', text: 'B', source: 'a.py:3', path: 'a.py', line: 3 }], decisions: [{ id: 'd1', text: 'X', reasons: ['r1', 'r2'] }] },
			{ kind: 'decisions', request: 'a', reasons: [], decisions: [{ id: 'd2', text: 'Y', reasons: ['r2'] }] },
			{ kind: 'action', request: 'a', decision: 'd2', path: 'a.py', line: 3 },
			{ kind: 'action', request: 'a', decision: 'd2', path: 'a.py', line: 3 },
			{ kind: 'action', request: 'a', decision: 'd2', command: 'pytest' },
			{ kind: 'request', id: 'b', mode: 'ask', text: 'Why' },
		);
		const at = Date.parse(time);
		assert.deepStrictEqual(requests, [
			{ id: 'b', time: at, mode: 'ask', text: 'Why', decisions: [], reasons: [] },
			{
				id: 'a', time: at, mode: 'auto', text: 'Fix it',
				decisions: [
					{ id: 'd1', text: 'X', time: at, reasons: ['r1', 'r2'], actions: [] },
					{ id: 'd2', text: 'Y', time: at, reasons: ['r2'], actions: [{ place: { path: 'a.py', line: 3 } }, { command: 'pytest' }] },
				],
				reasons: [{ id: 'r1', text: 'A' }, { id: 'r2', text: 'B', source: 'a.py:3', place: { path: 'a.py', line: 3 } }],
			},
		]);
		assert.deepStrictEqual([connected(requests[1], 'reason', 'r2'), connected(requests[1], 'decision', 'd1')], [
			{ reasons: new Set(['r2']), decisions: new Set(['d1', 'd2']) },
			{ reasons: new Set(['r1', 'r2']), decisions: new Set(['d1']) },
		]);
	});

	test('keeps the decisions for a message that is only a picture', () => {
		const requests = log(
			{ kind: 'request', id: 'a', mode: 'auto', text: '' },
			{ kind: 'decisions', request: 'a', reasons: [{ id: 'r1', text: 'A' }], decisions: [{ id: 'd1', text: 'X', reasons: ['r1'] }] },
		);
		assert.deepStrictEqual(requests.map(({ text, decisions }) => [text, decisions.map(({ id }) => id)]), [['', ['d1']]]);
	});

	test('finds a text in all that is shown of a request', () => {
		const [request] = log(
			{ kind: 'request', id: 'a', mode: 'auto', text: '학습을\n고쳐 줘' },
			{ kind: 'decisions', request: 'a', reasons: [{ id: 'r1', text: 'Warmup is long', source: 'a.py:3', path: 'a.py', line: 3 }], decisions: [{ id: 'd1', text: 'Use lr(step)', reasons: ['r1'] }] },
			{ kind: 'action', request: 'a', decision: 'd1', path: 'b.py', line: 7 },
			{ kind: 'action', request: 'a', decision: 'd1', command: 'pytest -q' },
		);
		const queries = ['학습을 고쳐', 'WARMUP', 'a.py:3', 'lr(', 'b.py:7', '$ pytest', 'auto', 'a?py'];
		assert.deepStrictEqual({ found: queries.filter(query => hasText(request, query)), places: findInText('Lr or lr', 'LR') }, {
			found: queries.slice(0, 6),
			places: [{ start: 0, end: 2 }, { start: 6, end: 8 }],
		});
	});

	test('leaves out what is damaged or leads out of the project', () => {
		const [request, ...others] = [
			...log(
				{ kind: 'decisions', request: 'x', reasons: [], decisions: [] },
				{ kind: 'request', id: 'a', text: 'Fix it' },
				{ kind: 'decisions', request: 'a', reasons: [null, { id: 'r1' }, { id: 'r2', text: 'B', path: '../secret', line: 1 }], decisions: [{ id: 'd1', text: 'X' }] },
				{ kind: 'action', request: 'a', decision: 'd1', path: '/etc/passwd' },
			),
			...parseAiLog(`null\n{"kind":"request","id":"b"\n[]\n${JSON.stringify({ kind: 'request', id: 'c', text: 'x', time: 'never' })}`),
		];
		assert.deepStrictEqual({ others, reasons: request.reasons, decisions: request.decisions.map(({ reasons, actions }) => ({ reasons, actions })) }, { others: [], reasons: [{ id: 'r2', text: 'B' }], decisions: [{ reasons: [], actions: [] }] });
	});
});
