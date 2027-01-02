/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mjs`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { findUnique, cleanOutput, numberedLines, keepEnds, plainOutput, lastLines, duration, fitCompletion, shortenDiff, sameLinesAtStart, pathMatcher, placeOf } = require('../out/textEdits.js');
const { bestMatches } = require('../out/fuzzy.js');

test('findUnique needs exactly one occurrence and tolerates CRLF files', () => {
	assert.deepStrictEqual({
		found: findUnique('a\nb\nc', 'b\nc'),
		missing: findUnique('abc', 'x'),
		empty: findUnique('abc', ''),
		ambiguous: findUnique('ab ab ab', 'ab'),
		crlf: findUnique('a\r\nb\r\nc', 'b\nc'),
		missingInCrlf: [findUnique('a\r\nb', 'x'), findUnique('a\r\nb', 'x\ny')],
	}, {
		found: { kind: 'found', offset: 2 },
		missing: { kind: 'missing' },
		empty: { kind: 'missing' },
		ambiguous: { kind: 'ambiguous', count: 3 },
		crlf: { kind: 'found', offset: 3 },
		missingInCrlf: [{ kind: 'missing' }, { kind: 'missing' }],
	});
});

test('sameLinesAtStart finds the first changed line of an edit', () => {
	assert.deepStrictEqual([
		sameLinesAtStart('a\n', 'a\nb\n'),
		sameLinesAtStart('a', 'a\nb'),
		sameLinesAtStart('a\nb', 'x\nb'),
		sameLinesAtStart('a\nb\nc', 'a\nc'),
	], [1, 1, 0, 1]);
});

test('text helpers', () => {
	assert.deepStrictEqual({
		fenced: cleanOutput('```ts\nconst a = 1;\n```\n'),
		plain: cleanOutput('\n\n  x = 1\n'),
		ownFence: cleanOutput('```py\nb\n```\n', '```py\r\na\r\n```'),
		ownFenceInAnother: cleanOutput('```md\n```py\nb\n```\n```', '```py\na\n```'),
		innerFence: cleanOutput('a\n```\nb\n```\nc'),
		blankLines: cleanOutput('def f():\n    return 2\n', '\n\ndef f():\n    return 1  \n\n'),
		onlyBlankLines: cleanOutput('x = 1\n', '\n  \n'),
		numbered: numberedLines('a\nb\nc\nd', 2, 9),
		numberedWithLimits: numberedLines('aaaaaa\nbb\ncc\ndd', 1, 4, 9, 4),
	}, {
		fenced: 'const a = 1;',
		plain: '  x = 1',
		ownFence: '```py\nb\n```',
		ownFenceInAnother: '```py\nb\n```',
		innerFence: 'a\n```\nb\n```\nc',
		blankLines: '\n\ndef f():\n    return 2\n\n',
		onlyBlankLines: 'x = 1',
		numbered: { text: '2\tb\n3\tc\n4\td', lastLine: 4, cutLines: 0 },
		numberedWithLimits: { text: '1\taaaa…\n2\tbb\n3\tcc', lastLine: 3, cutLines: 1 },
	});
});

test('command output: colours, progress bars and long text', () => {
	assert.deepStrictEqual({
		plain: plainOutput('\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\ndone\x1b]0;title\x07'),
		unfinished: plainOutput('start\n10%\r50%\r'),
		nested: plainOutput('\repoch 0\n\rbatch 1\x1b[A\n\rbatch 2\x1b[A\n\r       \x1b[A\repoch 1\n\rbatch 1\x1b[A\n\x1b[2Kdone\n'),
		short: keepEnds('abc', 10),
		long: keepEnds('a'.repeat(10) + 'b'.repeat(30), 20),
	}, {
		plain: 'red\n100%\ndone',
		unfinished: 'start\n50%',
		nested: 'epoch 1\ndone\n',
		short: 'abc',
		long: `aaaaa\n[… 20 characters left out …]\n${'b'.repeat(15)}`,
	});
});

test('a long diff keeps the small files and the start of the big ones', () => {
	const small = 'diff --git a/a b/a\n+one\n';
	const big = `diff --git a/b b/b\n${'+line\n'.repeat(100)}`;
	assert.deepStrictEqual({
		short: shortenDiff(small + big, 10_000) === small + big,
		cut: shortenDiff(big + small, 60),
		nothingLeft: shortenDiff(big + small, 0),
		longLine: shortenDiff('diff --git a/c b/c\n+aaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', 100, 20),
	}, {
		short: true,
		cut: `diff --git a/b b/b\n+line\n+line\n+line\n[… 97 more lines of this file left out …]\n${small}`,
		nothingLeft: 'diff --git a/b b/b\n[… 100 more lines of this file left out …]\ndiff --git a/a b/a\n[… 1 more lines of this file left out …]\n',
		longLine: 'diff --git a/c b/c\n+aaaaaaaaaaaaaaaaaaa…\n',
	});
});

test('the end of an output, and times', () => {
	assert.deepStrictEqual({
		last: lastLines('a\nb\nc\n', 2),
		cut: lastLines('rest of a line\nb\nc', 5, true),
		progress: lastLines('start\n10%\r50%\r', 5),
		times: [0, 45_000, 725_000, 3_600_000, 90_000_000].map(duration),
	}, {
		last: 'b\nc',
		cut: 'b\nc',
		progress: 'start\n50%',
		times: ['0s', '45s', '12m 5s', '1h', '1d 1h'],
	});
});

test('fitCompletion inserts only what is missing at the cursor', () => {
	assert.deepStrictEqual({
		plain: fitCompletion('a + b;', '\treturn ', '', '}', false),
		fenced: fitCompletion('```js\na + b;\n```', '\treturn ', '', '}', false),
		repeatedPrefix: fitCompletion('return a + b;', '\treturn ', '', '}', false),
		indented: fitCompletion('\tif (x) {\n\t\treturn;\n\t}', '', '', '', false),
		repeatedNext: fitCompletion('a + b;\nreturn done;\nmore', 'x = ', '', '  return done;', false),
		ownEnd: fitCompletion('t(() => {\n\t\ta();\n\t});\n});', '\t', '', '});', false),
		repeatedBracket: fitCompletion('a();\n\t}\n\n\tb() {', '\t\t', '', '\t}', false),
		repeatedIndent: fitCompletion('    a = 1\n    b = 2', '    ', '', '', false),
		repeatedSuffix: fitCompletion('a, b)', 'add(', ')', '', false),
		ownBracket: [fitCompletion('f(a)', 'add(', ')', '', false), fitCompletion('f(a))', 'add(', ')', '', false)],
		cutOff: fitCompletion('one\ntwo\nthr', '', '', '', true),
		nothing: fitCompletion(' \n', 'x', '', '', false),
	}, {
		plain: 'a + b;',
		fenced: 'a + b;',
		repeatedPrefix: 'a + b;',
		indented: '\tif (x) {\n\t\treturn;\n\t}',
		repeatedNext: 'a + b;',
		ownEnd: 't(() => {\n\t\ta();\n\t});',
		repeatedBracket: 'a();',
		repeatedIndent: 'a = 1\n    b = 2',
		repeatedSuffix: 'a, b',
		ownBracket: ['f(a)', 'f(a)'],
		cutOff: 'one\ntwo',
		nothing: '',
	});
});

test('bestMatches prefers the file name', () => {
	assert.deepStrictEqual(bestMatches(['src/model/', 'src/model/train.py', 'src/model.py', 'docs/models.md', 'README.md'], 'model', 3), ['src/model/', 'src/model.py', 'docs/models.md']);
	assert.deepStrictEqual(bestMatches(['src/model/train.py', 'README.md'], 'smtr', 3), ['src/model/train.py']);
});

test('pathMatcher fits patterns without a folder in every folder', () => {
	const paths = ['a.py', 'src/b.py', 'src/c/d.ts', 'src/b+.py'];
	const found = pattern => paths.filter(pathMatcher(pattern));
	assert.deepStrictEqual(['**', '*.py', 'src/*.py', 'src/**', '**/*.{ts,js}', 'b?.py', './a.py'].map(found), [paths, ['a.py', 'src/b.py', 'src/b+.py'], ['src/b.py', 'src/b+.py'], ['src/b.py', 'src/c/d.ts', 'src/b+.py'], ['src/c/d.ts'], ['src/b+.py'], ['a.py']]);
});

test('placeOf finds text outside of conflicts', () => {
	const text = 'a\n<<<<<<< mine\nb\n=======\nc\n>>>>>>> remote\nd\na()\n';
	assert.deepStrictEqual(placeOf(text, 'a()'), { find: 'a()', line: 8 });
	assert.deepStrictEqual(placeOf(text.replace(/\n/g, '\r\n'), 'd\na()'), { find: 'd\r\na()', line: 7 });
	assert.ok(['b', 'c', 'x', 'a', '=======\nc'].every(find => typeof placeOf(text, find) === 'string'));
});
