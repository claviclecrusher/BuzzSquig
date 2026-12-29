/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import * as fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? {} : load(request, ...rest);
const { spawnProxyCommand } = require('../out/ssh/proxy.js');

function start(context: TestContext, command: string) {
	const log: string[] = [];
	const add = (...parts: unknown[]) => log.push(parts.map(String).join(' '));
	const child = spawnProxyCommand(command, { '%': '%' }, { trace: () => { }, info: add, error: add });
	context.after(() => child.kill('SIGKILL'));
	return { log, child };
}

test('a ProxyCommand that writes many messages goes on, and the log has them', { timeout: 20_000 }, async context => {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
	try {
		const script = path.join(folder, 'proxy.js');
		// More than fits into a pipe, before it carries anything
		fs.writeFileSync(script, `require('fs').writeSync(2, 'debug '.repeat(50000)); process.stdout.write('carried');`);
		const { log, child } = start(context, `"${process.execPath}" "${script}"`);
		let output = '';
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => output += chunk);
		await new Promise(resolve => child.on('close', resolve));
		assert.deepStrictEqual({ output, isLogged: log.some(line => line.startsWith('ProxyCommand: debug')) }, { output: 'carried', isLogged: true });
	} finally {
		fs.rmSync(folder, { recursive: true });
	}
});

test('the log says that the program of a ProxyCommand is missing', { timeout: 20_000 }, async context => {
	const { log, child } = start(context, 'no-such-proxy-program --stdio');
	await new Promise(resolve => child.on('close', resolve));
	assert.match(log.join('\n'), /no-such-proxy-program/);
});
