/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A mock model server: the Anthropic Messages API and OpenAI chat completions, both streamed. It
// answers from scripts, by the message of the user and how many tool results came after it. The Claude key
// `wrong-key` is rejected, and `connector-key` gets the models of the Connector.

import * as http from 'node:http';

/**
 * @param {{ claude: Record<string, object[][]>, openai?: object[][], inlineEdit?: string, commitMessage?: object[], completion?: string }} scripts
 * What the "model" does in each round: parts that are `{ text }`, `{ progress }`, `{ tool, input }` or
 * `{ wait }` (milliseconds). For Claude there is one script for each message, found by a piece of its text.
 * `inlineEdit` and `commitMessage` answer streamed requests without tools, `completion` those that are not streamed.
 * @returns {Promise<{ url: string, close(): void }>}
 */
export async function startMockServer({ claude: claudeScript, openai: openaiScript = [], inlineEdit = '', commitMessage = [], completion = '' }) {
	const logs = { claude: [], openai: [] };

	function readBody(request) {
		return new Promise(resolve => {
			const chunks = [];
			request.on('data', chunk => chunks.push(chunk));
			request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		});
	}

	async function claudeStream(response, body) {
		const isResult = m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result');
		const asked = body.messages.findLastIndex(m => m.role === 'user' && !isResult(m));
		const seen = body.messages.slice(asked).filter(isResult).length;
		const question = JSON.stringify(body.messages[asked].content);
		const script = Object.entries(claudeScript).find(([text]) => question.includes(text))?.[1] ?? [[{ text: 'No script.' }]];
		// A request without tools is the inline edit or, by its last line, the commit message.
		const step = body.tools ? script[Math.min(seen, script.length - 1)] : question.includes('Write the commit message.') ? commitMessage : [{ text: inlineEdit }];
		const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		send('message_start', { message: { id: `msg_${seen}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
		for (const [index, part] of step.filter(part => !part.wait).entries()) {
			if (part.progress !== undefined) {
				send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
				send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: part.progress } });
				send('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'signed' } });
			} else if (part.text !== undefined) {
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
		}
		const wait = step.find(part => part.wait)?.wait;
		if (wait) {
			await new Promise(resolve => setTimeout(resolve, wait));
		}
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
		const apiKey = request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, '');
		if (request.method === 'GET' && url.pathname.startsWith('/log/')) {
			response.writeHead(200, { 'content-type': 'application/json' });
			response.end(JSON.stringify(logs[url.pathname.slice(5)] ?? []));
		} else if (request.method === 'GET' && url.pathname === '/v1/models' && apiKey === 'wrong-key') {
			response.writeHead(401, { 'content-type': 'application/json' });
			response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
		} else if (request.method === 'GET' && url.pathname === '/v1/models') {
			response.writeHead(200, { 'content-type': 'application/json' });
			// The Connector did not find out what its Haiku model stands for.
			const models = apiKey === 'connector-key' ? { 'connector-fable': 'claude-fable-5-2', 'connector-opus': 'claude-opus-5-6', 'connector-haiku': undefined } : { 'mock-local': undefined };
			response.end(JSON.stringify({ object: 'list', data: Object.entries(models).map(([id, resolved_model]) => ({ id, object: 'model', created: 0, owned_by: 'mock', resolved_model })) }));
		} else if (request.method === 'POST' && url.pathname === '/v1/messages') {
			const body = JSON.parse(await readBody(request));
			logs.claude.push({ ...body, beta: request.headers['anthropic-beta'], apiKey });
			if (logs.claude.at(-1).apiKey === 'wrong-key') {
				response.writeHead(401, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
				return;
			}
			if (!body.stream) {
				response.writeHead(200, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: completion }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 50, output_tokens: 5 } }));
				return;
			}
			claudeStream(response, body);
		} else if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
			const body = JSON.parse(await readBody(request));
			logs.openai.push({ ...body, apiKey, allowTabs: request.headers['x-connector-allow-tabs'] });
			if (!body.stream) {
				// Summaries of code: a line for each part, which says what it was asked about.
				const parts = [...body.messages.at(-1).content.matchAll(/^(\d+)\. \(\w+ (?:\S*#(?=\S+\)$))?(\S+?)#?\)$/gm)];
				response.writeHead(200, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: parts.map(([, number, name]) => `${number}: Summary ${logs.openai.length} of ${name}.`).join('\n') } }] }));
				return;
			}
			openaiStream(response, body);
		} else {
			response.writeHead(404);
			response.end();
		}
	});

	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
