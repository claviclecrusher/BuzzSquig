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
import * as os from 'node:os';
import * as path from 'node:path';
import { startMockServer } from './mock.mjs';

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

const server = await startMockServer({ claude: claudeScript, openai: openaiScript, inlineEdit: '```js\n\treturn \'Hi \' + name;\n```' });
const mock = server.url;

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
