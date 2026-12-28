/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mjs`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { findUnique, cleanOutput, numberedLines } = require('../out/textEdits.js');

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
	}, {
		fenced: 'const a = 1;',
		plain: '  x = 1',
		innerFence: 'a\n```\nb\n```\nc',
		numbered: '2\tb\n3\tc\n4\td',
	});
});
