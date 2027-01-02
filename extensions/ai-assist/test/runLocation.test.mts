/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { env: {} } : load(request, ...rest);
const { nodeCommand } = require('../out/runLocation.js');

const isOther = process.platform !== 'linux';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node command '));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);
// Like the real one it hands one line to the login shell of the other machine, which gets the input
fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/bash\nwhile [ "$1" != -- ]; do shift; done\nshift 2\ncd /\nsetsid --wait bash -c "$*" < <(cat 2>/dev/null)\n', { mode: 0o755 });
// Login files that print something, and that are in the way of the output
fs.writeFileSync(path.join(root, '.bash_profile'), 'echo Welcome\n');

/** What a command on the node prints, and its exit code. */
async function run(command: string, { folder = root, variables = {}, stopAfter }: { folder?: string; variables?: Record<string, string>; stopAfter?: string } = {}): Promise<{ output: string; code: number | null }> {
	const child = spawn('/bin/bash', nodeCommand({ name: 'node01', address: '10.0.0.1' }, command, variables), {
		cwd: folder, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` },
	});
	let output = '';
	for (const stream of [child.stdout, child.stderr]) {
		stream.on('data', data => {
			output += data;
			if (stopAfter && output.includes(stopAfter)) {
				process.kill(-child.pid!, 'SIGTERM');
			}
		});
	}
	const code = await new Promise<number | null>(resolve => child.on('close', resolve));
	return { output, code };
}

test('a command on a node: folder, variables, quotes, output and exit code', { skip: isOther }, async () => {
	assert.deepStrictEqual([
		await run('pwd; echo "$NOTE"; echo \'a "b" $HOME\'; echo error >&2; exit 3', { variables: { NOTE: 'it\'s $5' } }),
		await run('read line; echo "input: $line"'),
	], [
		{ output: `${fs.realpathSync(root)}\nit's $5\na "b" $HOME\nerror\n`, code: 3 },
		{ output: 'input: \n', code: 0 },
	]);
});

test('a folder that the node does not have', { skip: isOther }, async () => {
	const folder = path.join(root, 'only on the host');
	fs.mkdirSync(folder);
	const [, script, address, start] = nodeCommand({ name: 'node01', address: '10.0.0.1' }, 'echo ran', {});
	assert.strictEqual(address, '10.0.0.1');
	const child = spawn('/bin/bash', ['-c', script.replace('"$PWD"', '/not/here'), address, start], { cwd: folder, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` } });
	let output = '';
	child.stdout.on('data', data => output += data);
	const code = await new Promise(resolve => child.on('close', resolve));
	assert.deepStrictEqual({ output, code }, { output: 'The folder /not/here is not on this node. Run the command on the host, or use a folder that both have.\n', code: 1 });
});

test('stopping ends the command on the node, too', { skip: isOther }, async () => {
	const mark = path.join(root, 'interrupted');
	await run(`trap 'echo yes > "${mark}"; exit' INT; echo started; while true; do sleep 0.1; done`, { stopAfter: 'started' });
	for (let i = 0; i < 50 && !fs.existsSync(mark); i++) {
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(fs.existsSync(mark));
});

test('a node that connects but does not start the command', { skip: isOther }, async () => {
	const profile = path.join(root, '.bash_profile');
	const before = fs.readFileSync(profile);
	fs.writeFileSync(profile, 'sleep 11\n');
	try {
		assert.deepStrictEqual(await run('echo "ran$nazar_waiting"'), { output: '[node01 has not started the command after 10 seconds: its folder or its login files do not answer]\nran\n', code: 0 });
	} finally {
		fs.writeFileSync(profile, before);
	}
});
