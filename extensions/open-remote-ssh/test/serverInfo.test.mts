/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { readServerInfo } = require('../out/ssh/serverInfo.js');

const read = (target: { hostname: string; port: number; user: string }, ...lines: string[]) => readServerInfo({ exec: async () => ({ stdout: lines.join('\n'), stderr: '' }) }, target);

test('what the server says about itself, without what login files print', async () => {
	assert.deepStrictEqual(await read({ hostname: 'gpu.lab', port: 22, user: 'kim' },
		'Welcome', 'nazar==name==nims', 'nazar==connection==10.0.0.9 50000 10.10.10.1 22', 'nazar==os==Ubuntu 22.04.5 LTS', 'nazar==cpus==64', 'nazar==memory==263856412',
		'nazar==gpu==NVIDIA RTX A6000', 'nazar==gpu==NVIDIA RTX A6000', 'nazar==gpu==Tesla T4',
	), {
		name: 'nims', address: 'kim@10.10.10.1', os: 'Ubuntu 22.04.5 LTS', cpus: 64, memory: 252,
		gpus: [{ model: 'RTX A6000', count: 2 }, { model: 'Tesla T4', count: 1 }],
	});
});

test('the address that was connected to, when it is one, and a server that says nothing', async () => {
	assert.deepStrictEqual([
		(await read({ hostname: '203.0.113.5', port: 2222, user: 'kim' }, 'nazar==connection==10.0.0.9 50000 172.17.0.2 22')).address,
		await read({ hostname: 'win.lab', port: 22, user: 'kim' }, '\'bash\' is not recognized'),
	], [
		'kim@203.0.113.5:2222',
		{ name: 'win.lab', address: 'kim@win.lab', os: undefined, cpus: undefined, memory: undefined, gpus: [] },
	]);
});
