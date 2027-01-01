/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { editorGlobs, splitGlobs } = require('../out/globs.js') as typeof import('../src/globs.ts');

test('takes globs as models write them', () => {
	assert.deepStrictEqual({
		anywhere: ['*.py', 'src', './src/', '/src/*.ts', 'src\\a.py', 'app/[id]/page.tsx', './'].map(glob => editorGlobs(glob, true)),
		top: ['*.py', 'a.py', '**/*'].map(glob => editorGlobs(glob, false)),
		list: splitGlobs('*.py, src/*.{ts,tsx},'),
	}, {
		anywhere: [
			['*.py', '**/*.py'],
			['src', 'src/**', '**/src', '**/src/**'],
			['src', 'src/**', '**/src', '**/src/**'],
			['src/*.ts'],
			['src/a.py', 'src/a.py/**'],
			['app/[id]/page.tsx', 'app/[id]/page.tsx/**', 'app/[[]id[]]/page.tsx', 'app/[[]id[]]/page.tsx/**'],
			['**'],
		],
		top: [['*.py'], ['a.py', 'a.py/**', '**/a.py', '**/a.py/**'], ['**/*']],
		list: ['*.py', 'src/*.{ts,tsx}'],
	});
});
