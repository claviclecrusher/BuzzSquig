/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { mentions, ownerOf, pathsIn } = require('../out/projectPaths.js');

test('the name of a project in a message', () => {
	const texts = ['Do it like nanotron', 'nanotron처럼 해줘', '`Nanotron`의 loss', 'nanotron/src/a.py', 'see nanotron-v2', 'my_nanotron', 'nanotrons', 'nano'];
	assert.deepStrictEqual(texts.filter(text => mentions(text, 'nanotron')), texts.slice(0, 4));
	assert.deepStrictEqual(['use c++lib.x', 'use cxxlib.x'].map(text => mentions(text, 'c++lib.x')), [true, false]);
});

test('paths in a message', () => {
	assert.deepStrictEqual(pathsIn('Compare src/a.py:12 and @../other/b.py, /data/x/ or C:\\w\\c.py. See https://x.org/a/b and a.py'), ['src/a.py', '../other/b.py', '/data/x', 'C:\\w\\c.py']);
});

test('the innermost repository of a file', () => {
	const repositories = new Set(['file:///w', 'file:///w/a']);
	assert.deepStrictEqual(['file:///w/x.py', 'file:///w/a/src/x.py', 'file:///w/ab/x.py', 'file:///v/x.py'].map(file => ownerOf(file, repositories)), ['file:///w', 'file:///w/a', 'file:///w', undefined]);
});
