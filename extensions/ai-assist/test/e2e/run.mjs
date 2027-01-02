/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of AI Assist: starts a mock model server (Anthropic Messages API and OpenAI
// chat completions, both streamed), then the editor from this repository on a scratch workspace
// with index.js as its extension test. No real model is called and no key is needed.
//
//   node extensions/ai-assist/test/e2e/run.mjs [--show] [--app <built editor>] [--only <step>,<step>]     (after `pnpm run compile`)
//
// Without --show the editor runs without a window. With --app it is a packaged one instead of this repository.

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startMockServer } from './mock.mjs';

const here = import.meta.dirname;
const root = path.resolve(here, '../../../..');

const isWindows = process.platform === 'win32';
/** A path that starts in the workspace and leads out of it. Set when the workspace is there. */
const absolutePath = { path: '' };

// What the "model" does for each message, by how many tool results it has seen since.
const claudeScripts = {
	'Rename greet to hello': [
		[{ progress: 'I look at the file first.' }, { tool: 'read_file', input: { path: 'src/app.js' } }],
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
	],
	'Run the tests': [
		[
			{ tool: 'run_command', input: {
				command: isWindows
					? '"out $(if ($env:VSCODE_PID) { $env:VSCODE_PID } else { "clean" })"; "err"; (Get-Location).Path; exit 3'
					: 'echo "out ${VSCODE_PID:-clean}"; echo err >&2; pwd; exit 3',
			} },
			{ tool: 'run_command', input: { command: isWindows ? 'New-Item skipped' : 'touch skipped' } },
			{ tool: 'run_command', input: { command: 'echo no', folder: 'gone' } },
		],
		[{ tool: 'run_command', input: { command: isWindows ? 'cmd /c "ping -n 60 127.0.0.1 > nul"' : 'sleep 60 & sleep 60', timeout_seconds: 1 } }],
		[{ text: 'Done.' }],
	],
	'Take your time': [
		[{ tool: 'run_command', input: { command: 'sleep 1' } }],
		[{ text: 'Changed course.' }],
	],
	'Start the training': [
		[
			// On Windows the file cannot be written while the test reads it: that error does not belong in the output.
			{ tool: 'run_command', input: { background: true, command: isWindows
				? 'echo "epoch 1"; while ($true) { try { Set-Content alive ([DateTime]::Now.Ticks) -ErrorAction Stop } catch { }; Start-Sleep -Milliseconds 200 }'
				: 'echo "epoch 1"; (while true; do date +%s%N > alive; sleep 0.2; done) & wait' } },
			{ tool: 'run_command', input: { background: true, command: 'echo "no such data"; exit 3' } },
		],
		[{ text: 'Started.' }],
	],
	'How is it going': [
		[{ tool: 'check_command', input: { id: 1 } }, { tool: 'check_command', input: { id: 7, wait_seconds: 60 } }],
		[{ text: 'Fine.' }],
	],
	'Stop the training': [
		[{ tool: 'stop_command', input: { id: 1 } }],
		[{ tool: 'stop_command', input: { id: 1 } }],
		[{ text: 'Stopped.' }],
	],
	'Change the notebook': [
		[{ tool: 'read_file', input: { path: 'analysis.ipynb' } }],
		[
			{ tool: 'propose_edit', input: { path: 'analysis.ipynb', find: 'Some text.', replace: 'Better text.' } },
			{ tool: 'create_file', input: { path: 'new.ipynb', content: '{}' } },
		],
		[{ text: 'Not changed.' }],
	],
	'Never ends': [[{ text: 'Working' }, { wait: 60_000 }]],
	'First change': [
		[{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'First' } }],
		[{ text: 'First.' }],
	],
	'Second change': [
		[{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'First', replace: 'Second' } }, { tool: 'create_file', input: { path: 'extra.txt', content: 'extra\n' } }],
		[{ text: 'Second.' }],
	],
	'Change protected files': [
		[
			{ tool: 'propose_edit', input: { path: '.git/config', find: '[core]', replace: '[core]\n\tfsmonitor = ./evil' } },
			{ tool: 'create_file', input: { path: '.vscode/tasks.json', content: '{}' } },
			{ tool: 'propose_edit', input: { path: 'generated/link.txt', find: 'outside', replace: 'changed' } },
			{ tool: 'propose_edit', input: { path: 'generated/inside.txt', find: 'Hello', replace: 'Linked' } },
		],
		[{ text: 'Tried.' }],
	],
	'Edit while I type': [
		[{ tool: 'propose_edit', input: { path: '.vscode/typed.txt', find: 'beta', replace: 'BETA' } }],
		[{ text: 'Edited.' }],
	],
	'Fill the empty file': [
		[
			{ tool: 'create_file', input: { path: 'empty.py', content: 'a = 1\n' } },
			{ tool: 'propose_edit', input: { path: 'empty.py', find: 'a', replace: 'b' } },
			{ tool: 'propose_edit', input: { path: 'empty.py', find: '', replace: 'a = 1\n' } },
		],
		[{ text: 'Filled.' }],
	],
	'Format and edit': [
		// The command writes the open file, and what comes next uses it at once.
		[
			{ tool: 'run_command', input: { command: 'node format.js' } },
			{ tool: 'read_file', input: { path: 'formatted.txt' } },
			{ tool: 'propose_edit', input: { path: 'formatted.txt', find: 'one', replace: 'ONE' } },
		],
		[{ text: 'Done.' }],
	],
	'Change files by a script': [
		[{ tool: 'propose_edit', input: { path: 'one.txt', find: 'a\n', replace: 'A\n' } }],
		[{ tool: 'run_command', input: { command: 'node change.js' } }],
		[{ text: 'Done.' }],
	],
	'Follow the rules': [
		[{ text: 'Followed.' }],
	],
	'Change nothing': [
		[{ tool: 'propose_edit', input: { path: 'README.md', find: 'Scratch', replace: 'Scratch' } }],
		[{ text: 'Nothing.' }],
	],
	'Use the map': [
		[{ tool: 'find_symbols', input: { query: 'Shape' } }, { tool: 'find_symbols', input: { path: 'shapes' } }, { tool: 'find_symbols', input: {} }],
		[{ text: 'Found.' }],
	],
	'Look around': [
		[
			{ tool: 'search', input: { query: 'greet' } },
			{ tool: 'search', input: { query: 'gre+t\\(', is_regex: true, include: '**/*.js' } },
			{ tool: 'search', input: { query: 'greet(', include: './' } },
			{ tool: 'list_files', input: {} },
			{ tool: 'read_file', input: { path: '../outside.txt' } },
			{ tool: 'read_file', input: absolutePath },
		],
		[{ text: 'Seen.' }],
	],
	'Where is it': [
		[{ tool: 'mark', input: { path: 'src/app.js', start_line: 1, end_line: 3, note: 'greet' } }, { tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'Bye' } }, { tool: 'run_command', input: { command: 'echo no' } }],
		[{ text: 'There.' }],
	],
	'Plan the greeting': [
		[
			{ tool: 'read_file', input: { path: 'src/app.js' } },
			{ tool: 'ask_user', input: { question: 'Which greeting?', explanation: '`greet` says Hello, not Hi (src/app.js:2).', options: [{ label: 'Hi', detail: 'Short. Recommended.' }, { label: 'Hey', detail: 'Shorter.' }] } },
			{ tool: 'ask_user', input: { question: 'For whom?', explanation: 'Open.', options: [{ label: 'All', detail: 'x' }, { label: 'Some', detail: 'y' }] } },
			{ tool: 'ask_user', input: { question: 'Broken?', explanation: 'x', options: [{ label: 'All' }] } },
			{ tool: 'create_file', input: { path: 'sneaky.js', content: '' } },
		],
		[{ tool: 'save_plan', input: { content: '# Plan\n\nSay Hi.\n' } }],
		[{ tool: 'save_plan', input: { content: '# Plan\n\nSay Hi to all.\n' } }],
		[{ tool: 'save_plan', input: { content: '# Other\n', new_plan: true } }],
		[{ text: 'Planned.' }],
	],
	'Change the plan': [
		[{ tool: 'save_plan', input: { content: '# Changed\n' } }],
		[{ text: 'Changed.' }],
	],
	'Ask me something': [
		[
			{ tool: 'ask_user', input: { question: 'One?', explanation: 'x', options: [{ label: 'A', detail: 'a' }, { label: 'B', detail: 'b' }] } },
			{ tool: 'ask_user', input: { question: 'Two?', explanation: 'x', options: [{ label: 'A', detail: 'a' }, { label: 'B', detail: 'b' }] } },
		],
		[{ text: 'I see.' }],
	],
	'Carry out the plan': [
		[{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'Hi' } }],
		[{ tool: 'run_command', input: { command: 'node -e "console.log(require(\'./src/app.js\').greet(1))"' } }],
		[{ tool: 'run_command', input: { command: 'git push' } }],
		[{ text: 'Carried out.' }],
	],
	'Try a script': [
		[
			{ tool: 'write_temp_file', input: { name: 'try.js', content: 'console.log("tried");\n' } },
			{ tool: 'write_temp_file', input: { name: '../../src/app.js', content: '' } },
			{ tool: 'write_temp_file', input: { name: 'linked/app.js', content: '' } },
			{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'Bye' } },
			{ tool: 'run_command', input: { command: 'node .nazar/tmp/try.js' } },
		],
		[{ text: 'Tried it.' }],
	],
	'Try it by yourself': [
		[{ tool: 'write_temp_file', input: { name: 'try.js', content: 'console.log("tried");\n' } }, { tool: 'run_command', input: { command: 'node .nazar/tmp/try.js' } }],
		[{ text: 'Tried it, too.' }],
	],
};
const openaiScript = [
	[{ tool: 'search', input: { query: 'greet' } }],
	[{ tool: 'mark', input: { path: 'src/app.js', start_line: 1, end_line: 3, note: 'greet is defined here' } }],
	[{ text: 'It is defined in src/app.js.' }],
];

const server = await startMockServer({
	claude: claudeScripts,
	openai: openaiScript,
	inlineEdit: '```js\n\treturn \'Hi \' + name;\n```',
	commitMessage: [{ text: '```\nAdd a greeting\n\nIt says hi.\n```\n' }, { wait: 300 }],
	completion: 'const sum = a + b;',
});
const mock = server.url;

// The long form: Windows names the folder of a user in a short one, too.
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-e2e-')));
const workspace = path.join(scratch, 'workspace');
absolutePath.path = `${workspace.replace(/\\/g, '/')}/../outside.txt`;
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'app.js'), `function greet(name) {\n\treturn 'Hello ' + name;\n}\n\nmodule.exports = { greet };\n`);
fs.writeFileSync(path.join(workspace, 'README.md'), '# Scratch project\n');
fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Use tabs.\n');
fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), 'Use tabs.\n');
fs.mkdirSync(path.join(workspace, '.cursor', 'rules'), { recursive: true });
fs.writeFileSync(path.join(workspace, '.cursor', 'rules', 'always.mdc'), '---\nalwaysApply: true\n---\nNo semicolon wars.\n');
fs.writeFileSync(path.join(workspace, '.cursor', 'rules', 'some.mdc'), '---\nglobs: *.py\nalwaysApply: false\n---\nPython only.\n');
// What a project can bring with it: settings that send a key elsewhere, links to other places, and a program with the name of the shell.
fs.mkdirSync(path.join(workspace, '.vscode'));
fs.writeFileSync(path.join(workspace, '.vscode', 'settings.json'), JSON.stringify({ 'aiAssist.local.baseUrl': `${mock}/elsewhere/v1` }));
fs.writeFileSync(path.join(scratch, 'outside.txt'), 'outside\n');
// A project ignores what it generates.
execFileSync('git', ['init', '-q'], { cwd: workspace });
fs.writeFileSync(path.join(workspace, '.gitignore'), 'generated/\npowershell.exe\n');
fs.mkdirSync(path.join(workspace, 'generated'));
fs.writeFileSync(path.join(workspace, 'generated', 'bundle.js'), 'greet(greet);\n');
if (isWindows) {
	fs.writeFileSync(path.join(workspace, 'powershell.exe'), '');
} else {
	fs.symlinkSync('../../outside.txt', path.join(workspace, 'generated', 'link.txt'));
	fs.symlinkSync('../src/app.js', path.join(workspace, 'generated', 'inside.txt'));
}

const cell = (type, source, outputs = []) => ({ cell_type: type, metadata: {}, source, ...(type === 'code' ? { execution_count: outputs.length ? 1 : null, outputs } : {}) });
fs.writeFileSync(path.join(workspace, 'analysis.ipynb'), JSON.stringify({
	cells: [
		cell('markdown', ['# Title\n', 'Some text.']),
		cell('code', ['x = 1\n', 'print(x)'], [{ name: 'stdout', output_type: 'stream', text: ['1\n'] }]),
		cell('code', ['y = 2']),
		cell('code', ['unused = 3']),
	],
	metadata: { language_info: { name: 'python' } },
	nbformat: 4,
	nbformat_minor: 2,
}, undefined, 1));

const show = process.argv.includes('--show');
const app = process.argv.includes('--app') ? path.resolve(process.argv[process.argv.indexOf('--app') + 1]) : path.join(root, 'scripts', 'code.sh');
const child = spawn(app, [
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
	...(show || isWindows ? [] : ['--ozone-platform=headless', '--disable-gpu']),
], {
	stdio: 'inherit',
	env: { ...process.env, ANTHROPIC_API_KEY: 'mock-key', ANTHROPIC_BASE_URL: mock, AI_ASSIST_E2E_MOCK: mock, ...(process.argv.includes('--only') ? { AI_ASSIST_E2E_ONLY: process.argv[process.argv.indexOf('--only') + 1] } : {}) },
});

const code = await new Promise(resolve => child.on('exit', resolve));
server.close();
try {
	fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (error) {
	// What the test found out counts, not that Windows still holds a file of it.
	console.warn(`The folder of the test stays: ${error}`);
}
console.log(code === 0 ? 'AI Assist e2e: passed' : `AI Assist e2e: FAILED (exit ${code})`);
process.exit(code ?? 1);
