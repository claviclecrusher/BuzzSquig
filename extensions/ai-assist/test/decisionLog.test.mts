/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { DecisionLog, placeIn } = require('../out/decisionLog.js');

function setup() {
	const written: [string, object][] = [];
	const log = new DecisionLog(
		async (file: string, text: string) => { written.push(...text.trim().split('\n').map((line): [string, object] => [file, JSON.parse(line)])); },
		async (path: string) => path === 'train.py',
		() => new Date(2026, 11, 30, 8, 0),
	);
	const time = new Date(2026, 11, 30, 8, 0).toISOString();
	/** What was written, with the random name of a request replaced by its text. */
	const entries = () => {
		const names = new Map(written.flatMap(([, entry]) => 'text' in entry && 'id' in entry ? [[entry.id, entry.text]] : []));
		return written.map(([file, entry]) => {
			const { time: at, id, request, ...rest } = entry as Record<string, unknown>;
			assert.deepStrictEqual([file, at], ['2026-12-30.jsonl', time]);
			return { ...rest, of: names.get(request ?? id) };
		});
	};
	return { log, entries };
}

const request = (text: string) => ({ id: text, chat: 'chat', mode: 'auto', text });

test('decisions with their reasons and what was done', async () => {
	const { log, entries } = setup();
	const [first, second] = [request('Fix it'), request('And test')];
	const problems = [
		await log.record(first, [{ id: 'r1', text: 'No decay', source: 'train.py:41-46' }, { id: 'r2', text: 'The norm grows', source: 'python train.py' }], [{ id: 'd1', text: 'It is the rate', reasons: 'r1, r2' }]),
		await log.record(first, [], [{ id: 'd2', text: 'Turn on decay', reasons: 'r1' }]),
		await log.act(first, 'd2', { path: 'train.py', line: 41 }),
		await log.act(first, 'd9', { command: 'ls' }),
		await log.record(second, [], [{ id: 'd1', text: 'Run it again', reasons: 'r2' }]),
	];
	const r2 = { id: 'r2', text: 'The norm grows', source: 'python train.py' };
	assert.deepStrictEqual({ problems, entries: entries() }, {
		problems: [undefined, undefined, undefined, undefined, undefined],
		entries: [
			{ kind: 'request', mode: 'auto', text: 'Fix it', of: 'Fix it' },
			{ kind: 'decisions', reasons: [{ id: 'r1', text: 'No decay', source: 'train.py:41-46', path: 'train.py', line: 41 }, r2], decisions: [{ id: 'd1', text: 'It is the rate', reasons: ['r1', 'r2'] }], of: 'Fix it' },
			{ kind: 'decisions', reasons: [], decisions: [{ id: 'd2', text: 'Turn on decay', reasons: ['r1'] }], of: 'Fix it' },
			{ kind: 'action', decision: 'd2', path: 'train.py', line: 41, of: 'Fix it' },
			{ kind: 'request', mode: 'auto', text: 'And test', of: 'And test' },
			{ kind: 'decisions', reasons: [r2], decisions: [{ id: 'd1', text: 'Run it again', reasons: ['r2'] }], of: 'And test' },
		],
	});
});

test('nothing is written when something is missing', async () => {
	const { log, entries } = setup();
	const r1 = { id: 'r1', text: 'A' };
	await log.record(request('a'), [r1], [{ id: 'd1', text: 'X', reasons: 'r1' }]);
	const before = entries().length;
	assert.deepStrictEqual([
		await log.record(request('a'), [], []),
		await log.record(request('a'), [], [{ id: 'd2', text: 'X', reasons: '' }]),
		await log.record(request('a'), [], [{ id: 'd2', text: 'X', reasons: 'r1,r7' }]),
		await log.record(request('a'), [], [{ id: 'd1', text: 'Y', reasons: 'r1' }]),
		await log.record(request('a'), [{ id: 'r1', text: 'B' }], [{ id: 'd2', text: 'Y', reasons: 'r1' }]),
		entries().length - before,
	], [
		'Give at least one decision.',
		'The decision d2 names no reason.',
		'The decision d2 names reasons that do not exist: r7.',
		'There is a decision d1 already. Give the new one another id.',
		'The reason r1 exists with another text: A. Give the new one another id.',
		0,
	]);
});

test('places', () => {
	assert.deepStrictEqual(['a/b.py:3', 'a b.py:3-9', 'rules.md', 'error: no', 'C:/a.py'].map(placeIn), [{ path: 'a/b.py', line: 3 }, { path: 'a b.py', line: 3 }, { path: 'rules.md' }, undefined, undefined]);
});
