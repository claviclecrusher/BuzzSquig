/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from '../../../../base/common/path.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { getRandomTestPath } from '../../../../base/test/node/testUtils.js';
import { moveFolder } from '../../node/renamedData.js';

suite('moveFolder', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	let root: string;
	setup(() => {
		root = getRandomTestPath(tmpdir(), 'vsctests', 'renamedData');
		mkdirSync(join(root, 'old', 'User'), { recursive: true });
		writeFileSync(join(root, 'old', 'User', 'settings.json'), '{}');
	});
	teardown(() => rmSync(root, { recursive: true, force: true }));

	test('moves the folder once', () => {
		const first = moveFolder(join(root, 'old'), join(root, 'new'));
		const second = moveFolder(join(root, 'old'), join(root, 'new'));
		assert.deepStrictEqual({ first, second, text: readFileSync(join(root, 'new', 'User', 'settings.json'), 'utf8'), left: readdirSync(root) }, { first: true, second: true, text: '{}', left: ['new'] });
	});

	test('leaves both alone when the new one exists', () => {
		mkdirSync(join(root, 'new'));
		assert.deepStrictEqual([moveFolder(join(root, 'old'), join(root, 'new')), readdirSync(join(root, 'new')), existsSync(join(root, 'old', 'User'))], [true, [], true]);
	});

	test('says when it did not work, and changes nothing', () => {
		writeFileSync(join(root, 'file'), '');
		assert.deepStrictEqual([moveFolder(join(root, 'old'), join(root, 'file', 'new')), existsSync(join(root, 'old', 'User', 'settings.json')), readdirSync(root).sort()], [false, true, ['file', 'old']]);
	});
});
