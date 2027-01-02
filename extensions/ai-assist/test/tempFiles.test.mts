/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? {} : load(request, ...rest);
const { moveOver } = require('../out/tempFiles.js');

test('a file that another program has open for a moment is replaced once it is free', async () => {
	const fails = async (codes: string[]) => {
		let calls = 0;
		const error = await moveOver('a', 'b', async () => {
			const code = codes[calls++];
			if (code) {
				throw Object.assign(new Error(code), { code });
			}
		}).catch((error: Error) => error.message);
		return [calls, error];
	};
	assert.deepStrictEqual([await fails([]), await fails(['EPERM', 'EBUSY']), await fails(['ENOSPC', 'EPERM']), await fails(Array(20).fill('EACCES'))], [[1, undefined], [3, undefined], [1, 'ENOSPC'], [10, 'EACCES']]);
});
