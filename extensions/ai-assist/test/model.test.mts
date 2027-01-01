/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import * as http from 'node:http';
import Module, { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { env: {}, l10n: { t: (text: string) => text } } : load(request, ...rest);
const { agentLoop } = require('../out/model.js');

const readFile = { name: 'read_file', description: '', input_schema: { type: 'object', properties: { path: { type: 'string', description: '' } }, required: ['path'], additionalProperties: false } };

/** The files that are read when a local server sends these pieces of tool calls. */
async function filesRead(pieces: readonly object[]): Promise<string[]> {
	let requests = 0;
	const server = http.createServer((request, response) => {
		let body = '';
		request.on('data', data => body += data).on('end', () => {
			try {
				// As llama.cpp does with the calls of earlier rounds.
				JSON.parse(body).messages.forEach((message: { tool_calls?: { function: { arguments: string } }[] }) => message.tool_calls?.forEach(call => JSON.parse(call.function.arguments)));
			} catch {
				response.writeHead(400).end();
				return;
			}
			const send = (delta: object, finish: string | null = null) => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			if (requests++) {
				send({ content: 'Done.' }, 'stop');
			} else {
				pieces.forEach(piece => send({ tool_calls: [piece] }));
				send({}, 'tool_calls');
			}
			response.end('data: [DONE]\n\n');
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const files: string[] = [];
	const ignore = () => undefined;
	try {
		await agentLoop({
			pick: { provider: 'local', model: 'mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` },
			system: '', workspace: '', turns: [{ role: 'user', content: 'Read.' }], tools: () => [readFile], maxRounds: 3,
			runTool: async (_name: string, { path }: { path: string }) => {
				files.push(path);
				return { ok: true, text: '' };
			},
			takeMessage: ignore, takeNote: ignore, onText: ignore, onProgress: ignore, onStatus: ignore, onNotice: ignore, onUsage: ignore,
		}, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: ignore }) });
		return files;
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

test('several tool calls of a local server, whatever index it gives them', async () => {
	const call = (id: string, index?: number, text = JSON.stringify({ path: id })) => ({ index, id, type: 'function', function: { name: 'read_file', arguments: text } });
	assert.deepStrictEqual({
		numbered: await filesRead([call('a', 0), call('b', 1)]),
		sameIndex: await filesRead([call('a', 0), call('b', 0)]),
		noIndex: await filesRead([call('a'), call('b')]),
		allInEachPiece: await filesRead([call('a', 0, '{"path":'), call('a', 0, '"a"}')]),
		broken: await filesRead([call('a', 0, '{"path": "a'), call('b', 1, ''), call('c', 2)]),
	}, { numbered: ['a', 'b'], sameIndex: ['a', 'b'], noIndex: ['a', 'b'], allInEachPiece: ['a'], broken: ['c'] });
});
