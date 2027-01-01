/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CoreProject } from '../../common/coreProject.js';

suite('CoreProject', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('a repository ends where another begins, and a folder that is none has everything in it', () => {
		const repositories = new Set(['file:///w/a', 'file:///w/a/sub', 'file:///w/b']);
		const files = ['file:///w/x.py', 'file:///w/a/x.py', 'file:///w/a/src/x.py', 'file:///w/a/sub/x.py', 'file:///w/a-2/x.py', 'file:///w/b/x.py'];
		const of = (uri: string | undefined) => files.filter(file => new CoreProject(uri, '', repositories).contains(file)).map(file => file.slice('file:///w/'.length));
		assert.deepStrictEqual({ all: of(undefined), folder: of('file:///w'), repository: of('file:///w/a'), nested: of('file:///w/a/sub'), plain: of('file:///w/a/src') }, {
			all: ['x.py', 'a/x.py', 'a/src/x.py', 'a/sub/x.py', 'a-2/x.py', 'b/x.py'],
			folder: ['x.py', 'a/x.py', 'a/src/x.py', 'a/sub/x.py', 'a-2/x.py', 'b/x.py'],
			repository: ['a/x.py', 'a/src/x.py'],
			nested: ['a/sub/x.py'],
			plain: ['a/src/x.py'],
		});
	});
});
