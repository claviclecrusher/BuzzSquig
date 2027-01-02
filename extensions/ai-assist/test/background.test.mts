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
import { test } from 'node:test';

const require = createRequire(import.meta.url);

/** The part of the API that the background commands use. */
const vscode = {
	EventEmitter: class {
		event = () => ({ dispose() { } });
		fire() { }
		dispose() { }
	},
	workspace: { workspaceFile: undefined, workspaceFolders: [{ uri: { path: '/project' } }] },
	window: { showInformationMessage: async () => undefined, showWarningMessage: async () => undefined },
	env: { shell: '/bin/bash' },
	l10n: { t: (text: string) => text },
};
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? vscode : load(request, ...rest);
const { BackgroundCommands, limitOutput } = require('../out/background.js');

/** What an extension has on one computer that is connected to the server with `storage`. */
function createContext(storage: string) {
	const state = new Map<string, unknown>();
	return {
		globalStorageUri: { fsPath: storage },
		workspaceState: { get: (key: string, otherwise: unknown) => state.get(key) ?? otherwise, update: async (key: string, value: unknown) => { state.set(key, value); } },
	};
}

test('commands that two computers start in the same folder have different numbers', { skip: process.platform === 'win32' }, async () => {
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-'));
	const windows = [createContext(storage), createContext(storage)].map(context => new BackgroundCommands(context));
	await Promise.all(windows.map(window => window.ready));
	const ids: number[] = [];
	for (const window of windows) {
		const { id } = await window.start('true', { fsPath: storage }, '');
		ids.push(id);
	}
	windows.forEach(window => window.dispose());
	fs.rmSync(storage, { recursive: true, force: true });
	assert.deepStrictEqual(ids, [1, 2]);
});

test('a window learns what another one started, and what ended or was taken off the list there', { skip: process.platform === 'win32' }, async () => {
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-'));
	const [here, there] = [createContext(storage), createContext(storage)].map(context => new BackgroundCommands(context));
	const states = async () => {
		await here.refresh();
		return here.list().map(({ command, state }: { command: string; state: string }) => `${command}: ${state}`);
	};
	const seen = [];
	try {
		await Promise.all([here.ready, there.ready]);
		const { id } = await there.start('sleep 30', { fsPath: storage }, '');
		seen.push(await states());
		await there.stop(id);
		for (const end = Date.now() + 10_000; Date.now() < end && there.get(id).state !== 'stopped';) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		seen.push(await states());
		await there.remove(id);
		seen.push(await states());
		assert.deepStrictEqual(seen, [['sleep 30: running'], ['sleep 30: stopped'], []]);
	} finally {
		here.dispose();
		there.dispose();
		fs.rmSync(storage, { recursive: true, force: true });
	}
});

test('a stop that was cut off by closing the window goes on in the next one', { skip: process.platform === 'win32' }, async () => {
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-'));
	const context = createContext(storage);
	const first = new BackgroundCommands(context);
	const { id } = await first.start('trap "" INT TERM; while true; do sleep 0.1; done', { fsPath: storage }, '');
	// What the first window leaves behind when it closes right after the click on Stop.
	const [folder] = fs.readdirSync(path.join(storage, 'background'));
	const file = path.join(storage, 'background', folder, 'command.json');
	const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
	first.dispose();
	fs.writeFileSync(file, JSON.stringify({ ...stored, stopRequested: true }));

	const second = new BackgroundCommands(context);
	try {
		await second.ready;
		const atFirst = second.get(id).state;
		for (const end = Date.now() + 20_000; Date.now() < end && second.get(id).state === 'stopping';) {
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		assert.deepStrictEqual({ atFirst, later: second.get(id).state }, { atFirst: 'stopping', later: 'stopped' });
	} finally {
		second.dispose();
		try {
			process.kill(-stored.pid, 'SIGKILL');
		} catch {
			// It is gone, as it should be.
		}
		fs.rmSync(storage, { recursive: true, force: true });
	}
});

test('only the end of a long output is kept, and the command goes on writing to it', { skip: process.platform === 'win32' }, async () => {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-'));
	const log = path.join(folder, 'output.log');
	const output = fs.openSync(log, 'a');
	const child = spawn('/bin/sh', ['-c', 'i=0; while [ $i -lt 60 ]; do i=$((i+1)); printf "line %04d %01000d\\n" $i 0; sleep 0.05; done'], { stdio: ['ignore', output, 'inherit'] });
	const ended = new Promise(resolve => child.on('exit', resolve));
	try {
		limitOutput(log, child.pid!, { max: 20_000, keep: 5_000, seconds: 0.2 });
		let longest = 0;
		const timer = setInterval(() => longest = Math.max(longest, fs.statSync(log).size), 20);
		await ended;
		clearInterval(timer);
		const text = fs.readFileSync(log, 'utf8');
		assert.deepStrictEqual({ note: text.startsWith('[… the output got too long'), last: text.includes('line 0060'), holes: text.includes('\0'), short: longest < 35_000 }, { note: true, last: true, holes: false, short: true });
	} finally {
		fs.closeSync(output);
		fs.rmSync(folder, { recursive: true, force: true });
	}
});
