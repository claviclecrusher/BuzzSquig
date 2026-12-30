/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of AI Assist in the built editor, used as a user would: with keys and clicks, on a
// folder of this computer or on one of a real SSH server. The model is the mock of mock.mjs.
//
//   node extensions/ai-assist/test/e2e/packaged.mts --app <editor executable> --out <folder for logs and screenshots>
//       [--server <server .tar.gz> --port <SSH port on 127.0.0.1> --user <user> --key <private key>]
//
// With an SSH server the test writes ~/ai-assist-e2e and appends to ~/.profile of the user there: use one made
// for the test. Playwright has to be resolvable (NODE_PATH works).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Frame, Locator } from 'playwright-core';
import { Editor, Relay, sleep } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';
import { chatOf, check, projectFolder, runCommand, sshSettings, sshTo } from './shared.mts';

const { values: options } = parseArgs({
	options: {
		app: { type: 'string' },
		out: { type: 'string' },
		server: { type: 'string' },
		port: { type: 'string' },
		user: { type: 'string' },
		key: { type: 'string' },
	}
});
const out = path.resolve(options.out!);
fs.mkdirSync(out, { recursive: true });
const isRemote = !!options.server;
/** Commands and terminals run with PowerShell. */
const isPowerShell = !isRemote && process.platform === 'win32';

// --- the folder that is worked on

const project = 'my project';
const before = 'function greet(name) {\n\treturn \'Hello \' + name;\n}\n\n// one\n// two\n// three\n// four\n\nmodule.exports = { greet };\n';
const crlf = (text: string) => text.replace(/\n/g, '\r\n');
const cell = (type: 'code' | 'markdown', source: string) => ({ cell_type: type, metadata: {}, source: source.split(/(?<=\n)/), ...(type === 'code' ? { execution_count: null, outputs: [] } : {}) });
const notebook = 'analysis.ipynb';
const files: Record<string, string> = {
	'src/app.js': before,
	'src/dos.js': crlf(before),
	[notebook]: JSON.stringify({
		cells: [cell('markdown', '# Notes\nSome text.'), cell('code', 'lr = 0.1\nprint(lr)'), cell('code', 'unused = 3')],
		metadata: { language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 2,
	}, undefined, 1),
};
const renamed = (text: string) => text.replace('greet(name)', 'hello(name)').replace('{ greet }', '{ hello }');

const ssh = sshTo(options, out);
const root = isRemote ? `/home/${options.user}/ai-assist-e2e/${project}` : path.join(out, project);

const { read, write, git } = projectFolder(root, isRemote ? ssh : undefined);

/** The source of the cells on the disk. */
function cells(): string[] {
	return (JSON.parse(read(notebook)!) as { cells: { source: string | string[] }[] }).cells.map(({ source }) => [source].flat().join(''));
}

// --- the model

const nameReason = 'The other modules say hello, not greet';
const exportReason = 'Without this the export would name a function that is gone';
const edits = (file: string) => [
	[{ tool: 'read_file', input: { path: file } }],
	[
		{ tool: 'propose_edit', input: { path: file, find: 'function greet(name) {\n\treturn', replace: 'function hello(name) {\n\treturn', reason: nameReason } },
		{ tool: 'propose_edit', input: { path: file, find: 'module.exports = { greet };', replace: 'module.exports = { hello };', reason: exportReason } },
		{ tool: 'create_file', input: { path: 'docs/NOTES.md', content: '# Notes\n', reason: 'The project has no notes yet' } },
	],
	[{ text: 'Renamed.' }],
];
const show = isPowerShell ? 'Get-Content src/app.js -TotalCount 1; (Get-Location).Path; [Environment]::OSVersion.Platform' : 'head -1 src/app.js; pwd; uname -s';
const pause = isPowerShell ? 'Start-Sleep 4' : 'sleep 4';
const countSlowly = isPowerShell ? '1..12 | ForEach-Object { "tick $_"; Start-Sleep 1 }' : 'for i in $(seq 12); do echo "tick $i"; sleep 1; done';
const train = isPowerShell ? '1..600 | ForEach-Object { "epoch $_"; Start-Sleep 1 }' : 'for i in $(seq 600); do echo "epoch $i"; sleep 1; done';
const lossAnswer = 'The loss is $L = -\\sum_i y_i \\log p_i$ and costs $5 or $6:\n\n$$\n\\frac{a}{b}\n$$\n\nThat is all.';
const claude: Record<string, object[][]> = {
	'Rename in app.js': edits('src/app.js'),
	'Rename in dos.js': edits('src/dos.js'),
	'Improve the notebook': [
		[
			{ tool: 'propose_edit', input: { path: notebook, find: 'lr = 0.1', replace: 'lr = 0.01', reason: 'The loss jumps at the higher rate' } },
			{ tool: 'propose_edit', input: { path: notebook, find: 'Some text.', replace: 'Better text.' } },
			{ tool: 'insert_cell', input: { path: notebook, after_cell: 2, kind: 'code', content: 'print(lr * 2)', reason: 'Shows the rate after the warmup' } },
			{ tool: 'delete_cell', input: { path: notebook, cell: 4, first_line: 'unused = 3', reason: 'Nothing reads this variable' } },
		],
		[{ text: 'Improved.' }],
	],
	'Show the file': [[{ tool: 'run_command', input: { command: show } }], [{ text: 'Shown.' }]],
	'Greet with Hi everywhere': [
		[{ tool: 'read_file', input: { path: 'src/app.js' } }],
		[
			{ text: 'You assume that several places greet. Only one does: `src/app.js:2`.' },
			{ tool: 'ask_user', input: {
				question: 'What about an empty name?',
				explanation: 'Now the greeting ends with a space then (`src/app.js:2`), and the request does not say what should happen.',
				options: [
					{ label: 'Leave it', detail: 'Recommended: nobody calls it without a name so far.' },
					{ label: 'Greet with "Hi there"', detail: 'Needs one more condition.' },
				],
			} },
			{ tool: 'ask_user', input: { question: 'Which mark at the end?', explanation: 'The request does not say.', options: [{ label: 'None', detail: 'As it is.' }, { label: 'An exclamation mark', detail: 'Friendlier.' }] } },
		],
		[{ tool: 'save_plan', input: { content: '# Greet with Hi\n' } }],
		[{ text: 'The plan is saved. Switch to Edit or Auto to carry it out.' }],
	],
	'Carry out the plan': [
		[{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'Hi' } }],
		[{ tool: 'run_command', input: { command: show } }],
		[{ text: 'Carried out.' }],
	],
	'Work in turns': [
		[{ tool: 'run_command', input: { command: pause } }],
		[{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'Hi' } }, { tool: 'run_command', input: { command: show } }],
		[{ text: 'Took turns.' }],
	],
	'Change it while I type': [
		[{ text: 'Soon.' }, { wait: 3000 }, { tool: 'propose_edit', input: { path: 'src/dos.js', find: 'Hello', replace: 'Hi' } }],
		[{ text: 'Changed meanwhile.' }],
	],
	'Explain the loss': [[{ text: lossAnswer }]],
	'Greet with Hi in both': [
		[
			{ tool: 'propose_edit', input: { path: 'src/app.js', find: 'Hello', replace: 'Hi' } },
			{ tool: 'propose_edit', input: { path: 'src/app.js', find: '// four', replace: '// 4' } },
			{ tool: 'propose_edit', input: { path: 'src/dos.js', find: 'Hello', replace: 'Hi' } },
		],
		[{ text: 'Both say Hi.' }],
	],
	'Count slowly': [[{ tool: 'run_command', input: { command: countSlowly } }], [{ text: 'Counted.' }]],
	'Start the training': [[{ tool: 'run_command', input: { command: train, background: true } }], [{ text: 'Training.' }]],
	'How far is it': [[{ tool: 'check_command', input: { id: 1, lines: 1 } }], [{ text: 'Looked.' }]],
	...(isPowerShell ? {
		'Try PowerShell': [
			[
				{ tool: 'run_command', input: { command: 'Get-Item does-not-exist' } },
				{ tool: 'run_command', input: { command: 'no-such-program --version' } },
				{ tool: 'run_command', input: { command: 'node -e "console.log(\'한글 out\'); console.error(\'err\'); process.exit(3)"' } },
				{ tool: 'run_command', input: { command: 'npm --version' } },
				{ tool: 'run_command', input: { command: 'Write-Output "한글 ""quoted"" $(1+1)"' } },
				{ tool: 'run_command', input: { command: 'node -e "console.error(1)" 2>&1' } },
				{ tool: 'run_command', input: { command: 'node --version; Get-Item does-not-exist' } },
			],
			[{ text: 'Tried.' }],
		],
	} : {}),
};
const tabbed = 'if (a) {\n\tb();\n}\n';
const openai = [[{ text: 'Writing. ' }, { tool: 'create_file', input: { path: 'src/tabs.js', content: tabbed } }], [{ text: 'Written by the Connector.' }]];
const mock = await startMockServer({ claude, openai, inlineEdit: '\treturn \'Hi \' + name;', commitMessage: [{ text: 'Add a readme\n\nIt has a title.' }] });

interface Request { readonly apiKey: string; readonly model: string; readonly messages: { content: string | { type: string; content?: string }[] }[]; readonly system: { text: string }[]; readonly tools?: { name: string }[] }

async function requests(): Promise<Request[]> {
	return (await fetch(`${mock.url}/log/claude`)).json() as Promise<Request[]>;
}

/** The results of the tools in the last request. */
async function results(): Promise<string[]> {
	const last = (await requests()).at(-1)!.messages.at(-1)!.content;
	return Array.isArray(last) ? last.filter(block => block.type === 'tool_result').map(block => String(block.content)) : [];
}

// --- the editor

let relay: Relay | undefined;
let folder = pathToFileURL(root).toString();
const env: Record<string, string> = { ANTHROPIC_BASE_URL: mock.url };
const settings: Record<string, unknown> = {};
if (isRemote) {
	relay = new Relay(Number(options.port));
	await relay.start();
	Object.assign(settings, await sshSettings('ai-host', 'ai', { ...options, port: String(relay.port) }, options.server!, out));
	folder = `vscode-remote://ssh-remote+ai-host${encodeURI(root)}`;
	// Requests to the model leave from the server.
	ssh(`pkill -u "$(id -u)" -f '[.]ssh-e2e/ai/' ; rm -rf ~/ai-assist-e2e; echo 'export ANTHROPIC_BASE_URL=${mock.url}' >> ~/.profile`);
}
for (const [relative, text] of Object.entries(files)) {
	write(relative, text);
}

write('README.md', '# Project\n');
git('init', '-q');
git('add', 'src');
git('commit', '-q', '-m', 'Start');
git('add', 'README.md');

class Assistant {
	readonly editor: Editor;

	constructor(editor: Editor) {
		this.editor = editor;
	}

	chat(): Promise<Frame> {
		return chatOf(this.editor.page);
	}

	command(name: string): Promise<void> {
		return runCommand(this.editor.page, name);
	}

	async setKey(key: string): Promise<void> {
		await this.command('AI Assist: Set API Key');
		await this.editor.page.locator('.quick-input-list .monaco-list-row', { hasText: 'API key of the Claude Platform' }).click();
		const input = this.editor.page.locator('.quick-input-widget input[type=password]');
		await input.fill(key);
		await input.press('Enter');
		// It is tried out before it is stored, and a message sent until then has no key.
		await input.waitFor({ state: 'hidden' });
	}

	async open(): Promise<void> {
		await this.editor.page.keyboard.press('Control+Alt+KeyI');
		await this.editor.until('chat panel', async () => !!await this.chat());
	}

	/** Sends a message in a mode of the menu. */
	async send(text: string, mode = 'edit'): Promise<void> {
		await this.pickMode(mode);
		const input = (await this.chat()).locator('.composer textarea');
		await input.fill(text);
		await input.press('Enter');
	}

	/** Picks a mode without sending anything. */
	async pickMode(mode: string): Promise<void> {
		await (await this.chat()).locator('.select.mode select').selectOption(mode);
	}

	/** Waits for the answer that ends with `text`. */
	async answered(text: string): Promise<void> {
		await this.editor.until(`answer "${text}"`, async () => (await (await this.chat()).locator('.message.assistant:not(.live)').last().innerText()).includes(text));
	}

	async run(): Promise<void> {
		const button = (await this.chat()).locator('.question button', { hasText: /^Run$/ });
		await button.first().click({ timeout: 30_000 });
	}

	/** The files that wait, as the chat panel lists them. */
	async waiting(): Promise<string[]> {
		return (await (await this.chat()).locator('.pending:not(.background) .pending-file').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim());
	}

	async waitsFor(expected: string[]): Promise<void> {
		await this.editor.until(`waiting for review: ${expected.join(', ') || 'nothing'}`, async () => JSON.stringify(await this.waiting()) === JSON.stringify(expected), 20_000);
	}

	/** The background commands, as the chat panel lists them. */
	async background(): Promise<string[]> {
		const labels = await (await this.chat()).locator('.background .pending-file').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label') ?? ''));
		return labels.map(label => label.replace(/^Background command (\d+), ([^:]*): (.*)\. Show output$/, '$1 $3 $2'));
	}

	/** Accept or Reject on the change at the cursor. */
	async decide(decision: 'Accept' | 'Reject'): Promise<void> {
		await this.editor.page.locator('.ai-review-hunk-buttons button', { hasText: decision }).first().click({ timeout: 10_000 });
	}

	/** The bubbles that say why the AI made the changes, from the top. */
	async reasons(expected: string[]): Promise<void> {
		await this.editor.until(`reasons: ${expected.join(', ') || 'none'}`, async () => {
			const bubbles = await this.editor.page.locator('.ai-review-reason').evaluateAll(nodes => nodes
				.map(node => ({ text: node.textContent, top: node.getBoundingClientRect().top }))
				.sort((a, b) => a.top - b.top).map(({ text }) => text));
			return JSON.stringify(bubbles) === JSON.stringify(expected);
		}, 10_000);
	}

	async closeReason(text: string): Promise<void> {
		await this.editor.page.locator('.ai-review-reason', { hasText: text }).locator('button').click({ timeout: 10_000 });
	}

	async bar(button: string): Promise<void> {
		await this.editor.page.locator('.ai-review-bar button', { hasText: button }).click({ timeout: 10_000 });
	}

	picture(name: string): Promise<unknown> {
		return this.editor.page.screenshot({ path: path.join(out, `${name}.png`) });
	}
}

const terminalShows = isPowerShell ? 'Get-Content src/app.js -TotalCount 1' : 'head -1 src/app.js';

async function start(): Promise<Assistant> {
	const editor = await Editor.open('ai', { app: options.app!, out, folder, settings, env });
	const assistant = new Assistant(editor);
	try {
		if (isRemote) {
			await editor.connected();
		} else {
			await editor.until('files of the folder', async () => await editor.page.locator('.explorer-folders-view .monaco-list-row').count() > 0);
		}
		return assistant;
	} catch (error) {
		await editor.close(true);
		throw error;
	}
}

/** The last line of the training, as the assistant sees it. */
async function epoch(): Promise<number> {
	const before = (await requests()).length;
	await assistant.send('How far is it', 'ask');
	await editor.until('looked', async () => (await requests()).length === before + 2, 20_000);
	await assistant.answered('Looked.');
	return Number(/epoch (\d+)\s*$/.exec((await results())[0])?.[1]);
}

let assistant = await start();
let editor = assistant.editor;

const steps: Record<string, () => Promise<void>> = {
	async 'edit and review change by change'() {
		await assistant.setKey('mock-key-from-the-user');
		await assistant.open();
		await assistant.send('Rename in app.js');
		await assistant.answered('Renamed.');
		check((await requests()).at(-1)!.apiKey, 'mock-key-from-the-user', 'the stored key is used');
		await assistant.waitsFor(['app.js src +2 −2', 'NOTES.md docs new +1']);
		check(read('src/app.js'), renamed(before), 'edits are on the disk');
		await assistant.picture('review');
		await editor.page.locator('.ai-review-bar').waitFor();
		await assistant.reasons([nameReason, exportReason]);
		await assistant.decide('Accept');
		await assistant.waitsFor(['app.js src +1 −1', 'NOTES.md docs new +1']);
		await assistant.reasons([exportReason]);
		await assistant.decide('Reject');
		await assistant.reasons([]);
		await assistant.waitsFor(['NOTES.md docs new +1']);
		await editor.until('rejected change is undone on the disk', async () => read('src/app.js') === before.replace('greet(name)', 'hello(name)'), 10_000);
	},
	async 'reject a created file'() {
		await assistant.bar('Next File');
		await assistant.bar('Reject File');
		await assistant.waitsFor([]);
		await editor.until('created file is gone', async () => read('docs/NOTES.md') === undefined, 10_000);
	},
	async 'decide with the keys while the focus is in the chat'() {
		const start = read('src/app.js')!;
		await assistant.send('Greet with Hi in both');
		await assistant.answered('Both say Hi.');
		await assistant.waitsFor(['app.js src +2 −2', 'dos.js src +1 −1']);
		git('stash', 'push', '-q', '--', 'src/app.js');
		await assistant.waitsFor(['dos.js src +1 −1']);
		git('stash', 'pop', '-q');
		await assistant.waitsFor(['app.js src +2 −2', 'dos.js src +1 −1']);

		await (await assistant.chat()).locator('.pending-file', { hasText: 'app.js' }).click();
		const inLine = (line: number) => editor.until(`line ${line}`, async () => (await editor.page.locator('.statusbar').innerText()).includes(`Ln ${line},`), 10_000);
		await inLine(2);
		const input = (await assistant.chat()).locator('.composer textarea');
		await input.click();
		await editor.page.keyboard.type('Next');
		await editor.page.keyboard.press('Alt+KeyJ');
		await inLine(8);
		await editor.page.keyboard.press('Alt+KeyK');
		await inLine(2);
		await editor.page.keyboard.press('Alt+KeyN');
		await assistant.waitsFor(['app.js src +1 −1', 'dos.js src +1 −1']);
		await editor.page.keyboard.press('Alt+KeyY');
		await assistant.waitsFor(['dos.js src +1 −1']);
		await editor.page.keyboard.press('Alt+Shift+KeyJ');
		await editor.until('dos.js is open', async () => /dos\.js/.test(await editor.page.locator('.tab.active').innerText()), 10_000);
		await editor.page.keyboard.press('Alt+Shift+KeyN');
		await assistant.waitsFor([]);
		await editor.page.keyboard.type(' one');
		check(await input.inputValue(), 'Next one', 'what the user types stays in the chat');
		// Git on Windows writes CRLF.
		await editor.until('as decided on the disk', async () => read('src/app.js')!.replace(/\r/g, '') === start.replace('// four', '// 4') && read('src/dos.js') === crlf(before), 10_000);
		await input.fill('');
		write('src/app.js', start);
	},
	async 'formulas'() {
		await assistant.send('Explain the loss');
		await assistant.answered('That is all.');
		const chat = await assistant.chat();
		const answer = chat.locator('.message.assistant').last();
		check([await answer.locator('.katex').count(), await answer.locator('.katex-error').count(), (await answer.innerText()).includes('$5 or $6')], [2, 0, true], 'formulas are drawn, prices are not');
		await assistant.picture('formulas');
		await answer.locator('.markdown').evaluate(node => node.ownerDocument.getSelection()!.selectAllChildren(node));
		await editor.page.keyboard.press('Control+KeyC');
		const copied = async () => (await editor.app.evaluate(({ clipboard }) => clipboard.readText())).replace(/\s+/g, ' ').trim();
		await editor.until('the source of the formulas is copied', async () => await copied() === lossAnswer.replace(/\s+/g, ' '), 10_000);
	},
	async 'a command'() {
		await assistant.send('Show the file', 'run');
		await assistant.run();
		await assistant.answered('Shown.');
		check((await results())[0].split(/\r?\n/), ['Exit code 0.', 'function hello(name) {', root, isPowerShell ? 'Win32NT' : isRemote || process.platform === 'linux' ? 'Linux' : 'Darwin'], 'it ran next to the files');
	},
	async 'plan, then carry it out by itself'() {
		await assistant.send('Greet with Hi everywhere', 'plan');
		const chat = await assistant.chat();
		await chat.locator('.choices button', { hasText: 'Leave it' }).waitFor({ timeout: 30_000 });
		await assistant.picture('plan-question');
		await chat.locator('.choices button', { hasText: 'Leave it' }).click();
		await chat.locator('.choice-text', { hasText: 'Which mark' }).waitFor();
		await chat.locator('.choice-own input').fill('A full stop');
		await chat.locator('.choice-own input').press('Enter');
		await assistant.answered('The plan is saved.');
		const answers = (await requests()).at(-2)!.messages.at(-1)!.content as { content?: string }[];
		check(answers.map(({ content }) => content), ['The user\'s answer: Leave it', 'The user\'s answer: A full stop'], 'the answers arrived');
		const plan = await chat.locator('.step .file', { hasText: '.nazar/tmp/plan_' }).innerText();
		check(read(plan), '# Greet with Hi\n', 'the plan is on the disk');
		await assistant.picture('plan-saved');
		await assistant.send('Carry out the plan', 'auto');
		// Without a click.
		await assistant.answered('Carried out.');
		check((await results())[0].split(/\r?\n/)[0], 'Exit code 0.', 'it ran');
		await assistant.waitsFor(['app.js src +1 −1']);
		await assistant.picture('auto');
		await assistant.bar('Reject File');
		await assistant.waitsFor([]);
	},
	async 'change the mode while it works'() {
		/** What the last answer was told about the mode, and whether its commands ran. */
		const seen = async () => ({
			told: /\[Mode: \w+\]/.exec(JSON.stringify((await requests()).at(-2)!.messages.at(-1)!.content))?.[0],
			results: (await results()).map(text => text.split(/\r?\n/)[0]),
		});
		await assistant.send('Work in turns', 'run');
		await (await assistant.chat()).locator('.question button').first().waitFor({ timeout: 30_000 });
		await assistant.pickMode('auto');
		// This one already asks. After it nothing does.
		await assistant.run();
		await assistant.answered('Took turns.');
		check(await seen(), { told: '[Mode: auto]', results: ['Applied to src/app.js (now lines 2-2). It waits for the user to accept or reject it.', 'Exit code 0.'] }, 'from Run to Auto');
		await assistant.bar('Reject File');
		await assistant.waitsFor([]);
		await assistant.send('Work in turns', 'auto');
		await (await assistant.chat()).locator('.message.live .step', { hasText: pause }).waitFor({ timeout: 20_000 });
		await assistant.pickMode('ask');
		await editor.until('the answer is complete', async () => await (await assistant.chat()).locator('.message.live').count() === 0, 30_000);
		await assistant.answered('Took turns.');
		check(await seen(), { told: '[Mode: ask]', results: ['Unknown tool: propose_edit', 'Unknown tool: run_command'] }, 'from Auto to Ask');
		await assistant.waitsFor([]);
	},
	async 'typing goes on when the assistant changes another file'() {
		const { page } = editor;
		const active = () => page.locator('.tab.active').first().getAttribute('data-resource-name');
		await assistant.send('Change it while I type');
		await page.locator('.tab', { hasText: 'app.js' }).first().click();
		await page.keyboard.press('Control+Digit1');
		await page.keyboard.press('Control+Home');
		const typed = `//${'x'.repeat(60)}`;
		await page.keyboard.type(typed, { delay: 100 });
		await assistant.waitsFor(['dos.js src +1 −1']);
		check([await active(), (await page.locator('.editor-instance .view-line').first().innerText()).slice(0, typed.length)], ['app.js', typed], 'every key arrived where the user typed');
		await assistant.answered('Changed meanwhile.');
		await assistant.picture('typing');
		await page.keyboard.press('Shift+Home');
		await page.keyboard.press('Delete');
		await page.keyboard.press('Control+s');
		await (await assistant.chat()).locator('button', { hasText: 'Reject All' }).click();
		await assistant.waitsFor([]);
	},
	...(isPowerShell ? {
		async 'PowerShell'() {
			await assistant.send('Try PowerShell', 'run');
			for (let i = 0; i < 7; i++) {
				await assistant.run();
				await sleep(500);
				await editor.until('next command', async () => {
					const chat = await assistant.chat();
					return await chat.locator('.question button').count() > 0 || /Tried\./.test(await chat.locator('.message.assistant').last().innerText());
				});
			}
			await assistant.answered('Tried.');
			const all = await results();
			console.log(all.map(text => `    ${JSON.stringify(text)}`).join('\n'));
			check(all.map(text => text.split('\n')[0]), ['Exit code 1.', 'Exit code 1.', 'Exit code 3.', 'Exit code 0.', 'Exit code 0.', 'Exit code 0.', 'Exit code 1.'], 'exit codes');
			check([/한글 out/.test(all[2]), /err/.test(all[2]), all[4].split('\n')[1]], [true, true, '한글 "quoted" 2'], 'output');
		},
	} : {}),
	async 'start a command in the background'() {
		await assistant.send('Start the training', 'run');
		await assistant.run();
		await assistant.answered('Training.');
		check([await assistant.background(), await epoch() > 0], [[`1 ${train} running`], true], 'it goes on after the answer');
		await (await assistant.chat()).locator('.background .pending-file').click();
		await editor.until('its output is shown', async () => /epoch 1\s[^]*epoch [5-9]/.test(await editor.terminalText()));
		await assistant.picture('background');
		await assistant.command('Terminal: Kill the Active Terminal Instance');
	},
	async 'a file with CRLF'() {
		await assistant.send('Rename in dos.js');
		await assistant.answered('Renamed.');
		await assistant.waitsFor(['dos.js src +2 −2', 'NOTES.md docs new +1']);
		check(read('src/dos.js'), crlf(renamed(before)), 'edits keep CRLF');
		await (await assistant.chat()).locator('.pending-file', { hasText: 'dos.js' }).click();
		await assistant.reasons([nameReason, exportReason]);
		await assistant.closeReason(nameReason);
		await assistant.reasons([exportReason]);
		await assistant.waitsFor(['dos.js src +2 −2', 'NOTES.md docs new +1']);
	},
	async 'changes wait over a restart'() {
		await editor.close(false);
		assistant = await start();
		editor = assistant.editor;
		await assistant.open();
		await assistant.waitsFor(['dos.js src +2 −2', 'NOTES.md docs new +1']);
		await editor.until('conversation is still shown', async () => /Rename in dos\.js/.test(await (await assistant.chat()).locator('.messages').innerText()), 10_000);
		await (await assistant.chat()).locator('.pending-file', { hasText: 'dos.js' }).click();
		await assistant.reasons([exportReason]);
		await assistant.decide('Accept');
		await assistant.waitsFor(['dos.js src +1 −1', 'NOTES.md docs new +1']);
		await (await assistant.chat()).locator('button', { hasText: 'Reject All' }).click();
		await assistant.waitsFor([]);
		await editor.until('rejected changes are undone on the disk', async () => read('src/dos.js') === crlf(before.replace('greet(name)', 'hello(name)')) && read('docs/NOTES.md') === undefined, 10_000);
	},
	async 'review a notebook cell by cell'() {
		await assistant.send('Improve the notebook');
		await assistant.answered('Improved.');
		await assistant.waitsFor(['analysis.ipynb +3 −3']);
		check(cells(), ['# Notes\nBetter text.', 'lr = 0.01\nprint(lr)', 'print(lr * 2)', ''], 'the cells are on the disk');
		await (await assistant.chat()).locator('.pending-file', { hasText: notebook }).click();
		await editor.page.locator('.notebookOverlay .ai-review-hunk-buttons').first().waitFor();
		await assistant.picture('notebook');
		await assistant.decide('Accept');
		await assistant.waitsFor(['analysis.ipynb +2 −2']);
		await assistant.decide('Remove Cell');
		await assistant.waitsFor(['analysis.ipynb +2 −1']);
		await editor.until('the removed cell is gone on the disk', async () => cells().length === 3, 10_000);
	},
	async 'a background command goes on over a restart'() {
		await editor.close(false);
		await sleep(3000);
		assistant = await start();
		editor = assistant.editor;
		await assistant.open();
		await editor.until('the command is listed again', async () => (await assistant.background()).join() === `1 ${train} running`, 20_000);
		const first = await epoch();
		await sleep(3000);
		check([first > 10, await epoch() > first], [true, true], 'it went on');
	},
	async 'cells wait over a restart'() {
		await assistant.waitsFor(['analysis.ipynb +2 −1']);
		await (await assistant.chat()).locator('.pending-file', { hasText: notebook }).click();
		await editor.page.locator('.notebookOverlay .ai-review-hunk-buttons').first().waitFor();
		await assistant.decide('Reject');
		await assistant.waitsFor(['analysis.ipynb +1']);
		await assistant.bar('Reject File');
		await assistant.waitsFor([]);
		await editor.until('rejected changes are undone on the disk', async () => JSON.stringify(cells()) === JSON.stringify(['# Notes\nBetter text.', 'lr = 0.1\nprint(lr)']), 10_000);
	},
	async 'commit message'() {
		await editor.page.keyboard.press('Control+Shift+KeyG');
		const box = editor.page.locator('.scm-view .scm-input');
		await box.first().waitFor();
		await box.getByRole('button', { name: /Generate Commit Message/ }).click({ timeout: 20_000 });
		await editor.until('the message is in the box', async () => /Add a readme[^]*It has a title\./.test((await box.locator('.view-lines').innerText()).replace(/\u00a0/g, ' ')), 20_000);
		const sent = String((await requests()).at(-1)!.messages[0].content);
		check([/\+# Project/.test(sent), /<message>\nStart\n<\/message>/.test(sent), /analysis\.ipynb/.test(sent)], [true, true, false], 'it is about what is staged');
		await assistant.picture('commit-message');
		await editor.page.keyboard.press('Control+Shift+KeyE');
	},
	async 'edit in the editor and go back'() {
		write('src/app.js', before);
		write('src/dos.js', crlf(before));
		await sleep(2000);
		await (await assistant.chat()).locator('.edited button.file', { hasText: 'src/app.js' }).last().click();
		await editor.until('app.js is open', async () => /app\.js/.test(await editor.page.locator('.tab.active').innerText()), 10_000);
		// The keys go to the chat until the editor has the focus, and the text on the disk arrives a moment later than the tab.
		await editor.until('with the text from the disk', async () => await editor.page.locator('.editor-instance .monaco-editor.focused').count() > 0
			&& (await editor.page.locator('.editor-instance .view-lines').first().innerText()).replace(/\u00a0/g, ' ').includes('function greet(name)'), 20_000);
		await editor.page.keyboard.press('Control+Home');
		await editor.page.keyboard.press('ArrowDown');
		await editor.until('the cursor is in line 2', async () => (await editor.page.locator('.statusbar').innerText()).includes('Ln 2,'), 10_000);
		await editor.page.keyboard.press('Control+KeyI');
		const box = editor.page.locator('[role=dialog][aria-label="Edit with AI"] textarea');
		await box.fill('Say Hi');
		await editor.page.locator('[role=dialog][aria-label="Edit with AI"] .model button').click();
		await editor.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Haiku' }).first().click();
		await box.press('Enter');
		await assistant.waitsFor(['app.js src +1 −1']);
		// It is listed before it is saved.
		await editor.until('the line is rewritten on the disk', async () => read('src/app.js') === before.replace('Hello', 'Hi'), 10_000);
		// The keys go to the box as long as it is there, a moment longer than the change takes to appear.
		await box.waitFor({ state: 'detached' });
		check(/haiku/.test((await requests()).at(-1)!.model), true, 'by the model picked in the box');
		await editor.page.keyboard.press('Alt+KeyY');
		await assistant.waitsFor([]);

		await assistant.send('Rename in dos.js');
		await assistant.answered('Renamed.');
		await assistant.waitsFor(['dos.js src +2 −2', 'NOTES.md docs new +1']);
		await (await assistant.chat()).locator('.message.user button', { hasText: 'Go back here' }).last().click();
		await editor.page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Go Back' }).first().click();
		await assistant.waitsFor([]);
		check([read('src/dos.js'), read('docs/NOTES.md')], [crlf(before), undefined], 'the files are what they were before the message');
	},
	...(relay ? {
		async 'the connection is cut while a command runs'() {
			await assistant.send('Count slowly', 'run');
			await assistant.run();
			await sleep(2000);
			relay.refusing = true;
			relay.drop();
			await editor.until('reconnecting shown', async () => /Reconnecting|Disconnected/i.test(await editor.status()));
			await sleep(4000);
			relay.refusing = false;
			await editor.until('reconnected', async () => !/Reconnecting|Disconnected/i.test(await editor.status()));
			await assistant.answered('Counted.');
			check((await results())[0].split('\n'), ['Exit code 0.', ...Array.from({ length: 12 }, (_, i) => `tick ${i + 1}`)], 'the command went on');
			check(await assistant.background(), [`1 ${train} running`], 'and so did the one in the background');
		},
		async 'the connection is cut while changes wait'() {
			write('src/app.js', before);
			await sleep(2000);
			await assistant.send('Rename in app.js');
			await assistant.answered('Renamed.');
			// Without this the editor can be back before anybody sees that it was gone.
			relay.refusing = true;
			relay.drop();
			await editor.until('reconnecting shown', async () => /Reconnecting|Disconnected/i.test(await editor.status()));
			relay.refusing = false;
			await editor.until('reconnected', async () => !/Reconnecting|Disconnected/i.test(await editor.status()));
			await assistant.waitsFor(['app.js src +2 −2', 'NOTES.md docs new +1']);
			await (await assistant.chat()).locator('button', { hasText: 'Reject All' }).click();
			await assistant.waitsFor([]);
			await editor.until('rejected changes are undone on the disk', async () => read('src/app.js') === before && read('docs/NOTES.md') === undefined, 10_000);
		},
	} : {}),
	async 'stop a background command'() {
		await epoch();
		await (await assistant.chat()).locator('.background button[aria-label^="Stop"]').click();
		await editor.until('it is stopped', async () => (await assistant.background()).join() === `1 ${train} stopped`, 20_000);
		const last = await epoch();
		await sleep(2500);
		check(await epoch(), last, 'it is gone');
		await (await assistant.chat()).locator('.background button[aria-label^="Remove"]').click();
		await editor.until('it is off the list', async () => !(await assistant.background()).length, 10_000);
	},
	async 'the tab with the API keys'() {
		await (await assistant.chat()).locator('.composer textarea').click();
		await editor.page.locator('.part.auxiliarybar').getByRole('button', { name: 'Manage API Keys' }).click();
		const frame = async () => {
			for (const frame of editor.page.frames()) {
				if (await frame.locator('#keys .card').count().catch(() => 0)) {
					return frame;
				}
			}
			throw new Error('The tab is not there');
		};
		const card = async (provider = 'claude') => (await frame()).locator(`.card[data-provider=${provider}]`);
		const shows = (what: string, text: RegExp, provider?: string) => editor.until(what, async () => text.test(await (await card(provider)).innerText()), 20_000);
		await shows('the end of the stored key', /••••user/);
		check((await (await frame()).locator('#keys').innerHTML()).includes('mock-key-from'), false, 'and no more of it');
		await shows('the address the key really goes to', new RegExp(`goes to ${mock.url}, the address in ANTHROPIC_BASE_URL`));
		await shows('a provider without a key', /No key/, 'openai');
		await (await card()).getByRole('button', { name: 'Check' }).click();
		await shows('the stored key is tried out', /The key works/);
		await assistant.picture('api-keys');

		await (await card()).getByRole('button', { name: 'Change' }).click();
		const input = editor.page.locator('.quick-input-widget input[type=password]');
		await input.fill('another-key-of-the-user-1234');
		await input.press('Enter');
		await shows('the new key, not tried out from here yet', /••••1234(?![^]*works)/);

		await (await card()).getByRole('button', { name: 'Remove' }).click();
		await editor.page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Cancel' }).first().click();
		await shows('the key stays after Cancel', /••••1234/);
		await (await card()).getByRole('button', { name: 'Remove' }).click();
		await editor.page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Remove' }).first().click();
		await shows('the key is gone', /No key[^]*Add Key/);
		await assistant.setKey('mock-key-from-the-user');
		await shows('a key set elsewhere shows up', /••••user/);
	},
	async 'the Connector'() {
		const tab = async () => {
			let card: Locator | undefined;
			await editor.until('the tab', async () => {
				for (const frame of editor.page.frames()) {
					if (await frame.locator('#keys .card').count().catch(() => 0)) {
						card = frame.locator('.card[data-provider=connector]');
					}
				}
				return !!card;
			}, 20_000);
			return card!;
		};
		const shows = (what: string, text: RegExp) => editor.until(what, async () => text.test(await (await tab()).innerText()), 20_000);
		// By its title: the list of commands may still be open, and it has such an input too.
		const address = editor.page.locator('.quick-input-widget', { hasText: 'Connector Address' }).locator('input[type=text]');
		const key = editor.page.locator('.quick-input-widget input[type=password]');
		await assistant.command('AI Assist: Manage API Keys');
		await shows('no key yet', /No key/);
		await (await tab()).getByRole('button', { name: 'Add Key' }).click();
		await address.fill(mock.url);
		await address.press('Enter');
		await key.fill('wrong-key');
		await key.press('Enter');
		await editor.page.locator('.quick-input-widget', { hasText: 'does not accept this key' }).waitFor({ timeout: 20_000 });
		await key.fill('connector-key');
		await key.press('Enter');
		await shows('the address, with the path it was given without', new RegExp(`${mock.url}/v1`));
		await (await tab()).getByRole('button', { name: 'Check' }).click();
		await shows('the key is tried out', /The key works/);
		await assistant.picture('connector-key');

		await assistant.command('AI Assist: New Chat');
		// A message sent before that would go to the chat that is being left.
		await editor.until('the new chat', async () => (await assistant.chat()).locator('.messages .empty').isVisible());
		const model = (await assistant.chat()).locator('.select.model select');
		await editor.until('the chat uses its Opus model', async () => await model.inputValue() === 'connector:connector-opus', 20_000);
		check((await model.locator('option').allInnerTexts()).filter(label => label.startsWith('cn-')).join(), 'cn-fable-5.2,cn-haiku,cn-opus-5.6', 'names of the models of the Connector');
		await assistant.send('Write with tabs');
		await assistant.answered('Written by the Connector.');
		check(read('src/tabs.js'), tabbed, 'the tab is on the disk');
		const log = await (await fetch(`${mock.url}/log/openai`)).json() as { apiKey: string; allowTabs: string; reasoning_effort: string; messages: { role: string; content: string }[] }[];
		const { apiKey, allowTabs, reasoning_effort, messages } = log.at(-1)!;
		check(JSON.stringify([apiKey, allowTabs, reasoning_effort]), JSON.stringify(['connector-key', '1', 'medium']), 'key, tabs and effort of the request');
		check(messages.find(message => message.role === 'assistant')?.content, 'Writing.', 'the answer goes back as the Connector keeps it');
		await assistant.picture('connector-chat');

		// Nothing answers there. The models stay: the chat must not go on with one that costs money.
		await assistant.command('AI Assist: Manage API Keys');
		await (await tab()).getByRole('button', { name: 'Change' }).click();
		await address.fill('http://127.0.0.1:9/v1');
		await address.press('Enter');
		await key.waitFor();
		await key.press('Enter');
		await shows('the new address with the stored key', /127\.0\.0\.1:9/);
		const paid = (await requests()).length;
		await assistant.send('Are you there');
		await editor.until('the error', async () => (await (await assistant.chat()).locator('.message.assistant').last().innerText()).includes('The Connector does not answer'), 60_000);
		check((await requests()).length, paid, 'Claude is not asked instead');
	},
	async 'terminal'() {
		await editor.page.keyboard.press('Control+Shift+Backquote');
		await editor.until('terminal with a prompt', async () => isPowerShell ? />\s*$/.test(await editor.terminalText()) : /[$#] *$/m.test(await editor.terminalText()));
		await editor.typeInTerminal(terminalShows);
		await editor.until('terminal is in the folder', async () => /function (hello|greet)\(name\)/.test(await editor.terminalText()));
	},
};

let failed = false;
for (const [name, step] of Object.entries(steps)) {
	console.log(name);
	try {
		await step();
	} catch (error) {
		failed = true;
		console.log(`  FAILED: ${error instanceof Error ? error.message : error}`);
		await assistant.picture(`failed-${name.replace(/\W+/g, '-')}`).catch(() => { });
	}
}
await editor.close(failed);
console.log(failed ? 'Failed' : 'All passed');
process.exit(failed ? 1 : 0);
