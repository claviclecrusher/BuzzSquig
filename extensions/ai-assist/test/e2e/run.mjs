/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of AI Assist: starts a mock model server (Anthropic Messages API and OpenAI
// chat completions, both streamed), then the editor from this repository on a scratch workspace
// with index.js as its extension test. No real model is called and no key is needed.
//
//   node extensions/ai-assist/test/e2e/run.mjs [--show]     (after `pnpm run compile`)
//
// Without --show the editor runs without a window.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

const here = import.meta.dirname;
const root = path.resolve(here, '../../../..');

// What the "model" does, by how many tool results it has seen so far.
const claudeScript = [
	[{ tool: 'read_file', input: { path: 'src/app.js' } }],
	[
		{ text: 'Renaming.' },
		{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'function greet(nam) {', replace: 'x' } },
		{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'function greet(name) {', replace: 'function hello(name) {' } },
	],
	[
		{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'module.exports = { greet };', replace: 'module.exports = { hello };' } },
		{ tool: 'create_file', input: { path: 'NOTES.md', content: '# Notes\n' } },
	],
	[{ text: 'Renamed `greet` to `hello` in `src/app.js:1` and added NOTES.md.' }],
];
const openaiScript = [
	[{ tool: 'search', input: { query: 'greet' } }],
	[{ tool: 'mark', input: { path: 'src/app.js', start_line: 1, end_line: 3, note: 'greet is defined here' } }],
	[{ text: 'It is defined in src/app.js.' }],
];

const logs = { claude: [], openai: [] };

function readBody(request) {
	return new Promise(resolve => {
		const chunks = [];
		request.on('data', chunk => chunks.push(chunk));
		request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
	});
}

function claudeStream(response, body) {
	const seen = body.messages.filter(m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result')).length;
	// A request without tools is the inline edit.
	const step = body.tools ? claudeScript[Math.min(seen, claudeScript.length - 1)] : [{ text: '```js\n\treturn \'Hi \' + name;\n```' }];
	const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
	response.writeHead(200, { 'content-type': 'text/event-stream' });
	send('message_start', { message: { id: `msg_${seen}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
	step.forEach((part, index) => {
		if (part.text !== undefined) {
			send('content_block_start', { index, content_block: { type: 'text', text: '' } });
			for (const piece of part.text.match(/[\s\S]{1,7}/g)) {
				send('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
			}
		} else {
			send('content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${seen}_${index}`, name: part.tool, input: {} } });
			for (const piece of JSON.stringify(part.input).match(/[\s\S]{1,9}/g)) {
				send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } });
			}
		}
		send('content_block_stop', { index });
	});
	send('message_delta', { delta: { stop_reason: step.some(part => part.tool) ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
	send('message_stop', {});
	response.end();
}

function openaiStream(response, body) {
	const seen = body.messages.filter(m => m.role === 'tool').length;
	const step = openaiScript[Math.min(seen, openaiScript.length - 1)];
	const send = data => response.write(`data: ${JSON.stringify(data)}\n\n`);
	const chunk = (delta, finish = null) => ({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
	response.writeHead(200, { 'content-type': 'text/event-stream' });
	let calls = 0;
	for (const part of step) {
		if (part.text !== undefined) {
			for (const piece of part.text.match(/[\s\S]{1,7}/g)) {
				send(chunk({ content: piece }));
			}
		} else {
			const index = calls++;
			send(chunk({ tool_calls: [{ index, id: `call_${seen}_${index}`, type: 'function', function: { name: part.tool, arguments: '' } }] }));
			for (const piece of JSON.stringify(part.input).match(/[\s\S]{1,9}/g)) {
				send(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }));
			}
		}
	}
	send(chunk({}, calls ? 'tool_calls' : 'stop'));
	send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } });
	response.write('data: [DONE]\n\n');
	response.end();
}

const server = http.createServer(async (request, response) => {
	const url = new URL(request.url, 'http://localhost');
	if (request.method === 'GET' && url.pathname.startsWith('/log/')) {
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end(JSON.stringify(logs[url.pathname.slice(5)] ?? []));
	} else if (request.method === 'GET' && url.pathname === '/v1/models') {
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-local', object: 'model', created: 0, owned_by: 'mock' }] }));
	} else if (request.method === 'POST' && url.pathname === '/v1/messages') {
		const body = JSON.parse(await readBody(request));
		logs.claude.push({ ...body, beta: request.headers['anthropic-beta'] });
		claudeStream(response, body);
	} else if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
		const body = JSON.parse(await readBody(request));
		logs.openai.push(body);
		openaiStream(response, body);
	} else {
		response.writeHead(404);
		response.end();
	}
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const mock = `http://127.0.0.1:${server.address().port}`;

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-e2e-'));
const workspace = path.join(scratch, 'workspace');
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'app.js'), `function greet(name) {\n\treturn 'Hello ' + name;\n}\n\nmodule.exports = { greet };\n`);
fs.writeFileSync(path.join(workspace, 'README.md'), '# Scratch project\n');

const show = process.argv.includes('--show');
const child = spawn(path.join(root, 'scripts', 'code.sh'), [
	workspace,
	`--extensionDevelopmentPath=${here}`,
	`--extensionTestsPath=${path.join(here, 'index.js')}`,
	`--user-data-dir=${path.join(scratch, 'user-data')}`,
	`--extensions-dir=${path.join(scratch, 'extensions')}`,
	'--disable-workspace-trust',
	'--skip-welcome',
	'--skip-release-notes',
	'--disable-updates',
	'--use-inmemory-secretstorage',
	// A development build has no setuid sandbox helper.
	'--no-sandbox',
	...(show ? [] : ['--ozone-platform=headless', '--disable-gpu']),
], {
	stdio: 'inherit',
	env: { ...process.env, ANTHROPIC_API_KEY: 'mock-key', ANTHROPIC_BASE_URL: mock, AI_ASSIST_E2E_MOCK: mock },
});

const code = await new Promise(resolve => child.on('exit', resolve));
server.close();
fs.rmSync(scratch, { recursive: true, force: true });
console.log(code === 0 ? 'AI Assist e2e: passed' : `AI Assist e2e: FAILED (exit ${code})`);
process.exit(code ?? 1);
