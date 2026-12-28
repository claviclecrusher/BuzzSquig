/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mjs`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { shiftSpan, findUnique, cleanOutput, numberedLines, withEol } = require('../out/textEdits.js');

test('shiftSpan follows changes around and inside a span', () => {
	const span = { start: 10, end: 20 };
	assert.deepStrictEqual({
		before: shiftSpan(span, [{ offset: 2, length: 0, inserted: 5 }]),
		rightBefore: shiftSpan(span, [{ offset: 10, length: 0, inserted: 3 }]),
		after: shiftSpan(span, [{ offset: 20, length: 0, inserted: 3 }]),
		inside: shiftSpan(span, [{ offset: 12, length: 2, inserted: 6 }]),
		acrossStart: shiftSpan(span, [{ offset: 8, length: 4, inserted: 0 }]),
		whole: shiftSpan(span, [{ offset: 10, length: 10, inserted: 0 }]),
		several: shiftSpan(span, [{ offset: 0, length: 1, inserted: 0 }, { offset: 15, length: 0, inserted: 2 }, { offset: 30, length: 5, inserted: 0 }]),
		emptyTypedAt: shiftSpan({ start: 5, end: 5 }, [{ offset: 5, length: 0, inserted: 4 }]),
	}, {
		before: { start: 15, end: 25 },
		rightBefore: { start: 13, end: 23 },
		after: { start: 10, end: 20 },
		inside: { start: 10, end: 24 },
		acrossStart: { start: 8, end: 16 },
		whole: { start: 10, end: 10 },
		several: { start: 9, end: 21 },
		emptyTypedAt: { start: 9, end: 9 },
	});
});

test('findUnique needs exactly one occurrence and tolerates CRLF files', () => {
	assert.deepStrictEqual({
		found: findUnique('a\nb\nc', 'b\nc'),
		missing: findUnique('abc', 'x'),
		empty: findUnique('abc', ''),
		ambiguous: findUnique('ab ab ab', 'ab'),
		crlf: findUnique('a\r\nb\r\nc', 'b\nc'),
	}, {
		found: { kind: 'found', offset: 2 },
		missing: { kind: 'missing' },
		empty: { kind: 'missing' },
		ambiguous: { kind: 'ambiguous', count: 3 },
		crlf: { kind: 'found', offset: 3 },
	});
});

test('text helpers', () => {
	assert.deepStrictEqual({
		fenced: cleanOutput('```ts\nconst a = 1;\n```\n'),
		plain: cleanOutput('\n\n  x = 1\n'),
		innerFence: cleanOutput('a\n```\nb\n```\nc'),
		numbered: numberedLines('a\nb\nc\nd', 2, 9),
		eol: withEol('a\nb\r\nc', '\r\n'),
	}, {
		fenced: 'const a = 1;',
		plain: '  x = 1',
		innerFence: 'a\n```\nb\n```\nc',
		numbered: '2\tb\n3\tc\n4\td',
		eol: 'a\r\nb\r\nc',
	});
});
