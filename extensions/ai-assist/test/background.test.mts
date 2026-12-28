/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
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
const { BackgroundCommands } = require('../out/background.js');

test('a stop that was cut off by closing the window goes on in the next one', { skip: process.platform === 'win32' }, async () => {
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-'));
	const state = new Map<string, unknown>();
	const context = {
		globalStorageUri: { fsPath: storage },
		workspaceState: { get: (key: string, otherwise: unknown) => state.get(key) ?? otherwise, update: async (key: string, value: unknown) => { state.set(key, value); } },
	};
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
