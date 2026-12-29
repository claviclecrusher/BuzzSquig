/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? {} : load(request, ...rest);
const { default: SSHConfiguration } = require('../out/ssh/sshConfig.js');
const { default: SSHConfig } = require('ssh-config');

test('the servers for the Welcome page', () => {
	const config = SSHConfig.parse([
		'Host lab gpu-1',
		'  HostName %h.example.com',
		'  User song',
		'  Port 2222',
		'Host plain',
		'Host 10.0.0.5',
		'  Port 22',
		'Host github.com',
		'  User git',
		'Host gpu-* !gpu-2',
		'  User other',
		'Match host plain exec "exit 0"',
		'  User from-a-command',
	].join('\n'));
	assert.deepStrictEqual(new SSHConfiguration(config).getServers(), [
		{ name: 'lab', address: 'song@lab.example.com:2222' },
		{ name: 'gpu-1', address: 'song@gpu-1.example.com:2222' },
		{ name: 'plain', address: 'plain' },
		{ name: '10.0.0.5', address: '10.0.0.5' },
	]);
});
