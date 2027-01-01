/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const configured: Record<string, unknown> = { 'claude.models': ['claude-opus-5-6'], 'summary.model': 'local:small' };
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { workspace: { getConfiguration: () => ({ get: (key: string, otherwise: unknown) => configured[key] ?? otherwise }) } } : load(request, ...rest);
const { Settings } = require('../out/settings.js');

test('the code does not go to another connection when the chosen model is gone', async () => {
	const chosen = async (remembered: string | undefined, listModels: () => Promise<{ id: string }[]>) => {
		const context = {
			globalState: { get: (key: string, otherwise: unknown) => key === 'aiAssist.model.chat' ? remembered ?? otherwise : otherwise, update: async () => { } },
			secrets: { get: async (key: string) => key === 'aiAssist.key.connector' ? 'key' : undefined },
		};
		const settings = new Settings(context, (address: string) => address.includes('8787') ? Promise.resolve([{ id: 'connector-opus' }]) : listModels(), async () => false);
		return [await settings.current('chat'), (await settings.resolveSummaryModel().catch(() => undefined))?.id];
	};
	const isDown = () => Promise.reject(new Error('down'));
	assert.deepStrictEqual({
		there: await chosen('local:qwen', async () => [{ id: 'other' }, { id: 'qwen' }, { id: 'small' }]),
		gone: await chosen('local:qwen', async () => [{ id: 'other' }]),
		noModels: await chosen('local:qwen', async () => []),
		down: await chosen('local:qwen', isDown),
		connector: await chosen('connector:connector-sonnet', isDown),
		nothingChosen: await chosen(undefined, isDown),
	}, {
		there: ['local:qwen', 'local:small'],
		gone: ['local:other', undefined],
		noModels: ['local:qwen', 'local:small'],
		down: ['local:qwen', 'local:small'],
		connector: ['connector:connector-opus', 'local:small'],
		nothingChosen: ['claude:claude-opus-5-6', 'local:small'],
	});
});
