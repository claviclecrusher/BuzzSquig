/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the structure view and the algorithm view (src/vs/workbench/contrib/coreView), used with keys and clicks, on a folder of this
// computer or on one of a real SSH server. The model is the mock of mock.mjs.
//
//   node extensions/ai-assist/test/e2e/coreView.mts --app <editor executable> --out <empty folder for logs and screenshots>
//       [--server <server .tar.gz> --port <SSH port on 127.0.0.1> --user <user> --key <private key>]
//
// With an SSH server the test writes ~/core-view-e2e and appends to ~/.profile of the user there: use one made for the test.
// Playwright has to be resolvable (NODE_PATH works).

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Frame, Locator } from 'playwright-core';
import { Editor, Relay, sleep, startDownloads } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';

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
const isRemote = !!options.server;
const root = isRemote ? `/home/${options.user}/core-view-e2e/mini gpt` : path.join(out, 'mini gpt');
/** How long something may take that is quick on a fast computer. */
const soon = isRemote || process.platform === 'win32' ? 20_000 : 5000;

const sources: Record<string, string> = {
	'model.py': `import math
import torch.nn as nn


class LayerNorm(nn.Module):
	def __init__(self, ndim):
		super().__init__()
		self.ndim = ndim

	def forward(self, x):
		return x


class CausalSelfAttention(nn.Module):
	def __init__(self, config):
		super().__init__()
		self.n_head = config.n_head

	def forward(self, x):
		q, k, v = self.split(x)
		att = (q @ k.transpose(-2, -1)) * (1.0 / math.sqrt(k.size(-1)))
		att = att.softmax(dim=-1)
		y = att @ v
		return y

	def split(self, x):
		return x, x, x


class MLP(nn.Module):
	def __init__(self, config):
		super().__init__()
		self.act = nn.GELU()
		self.scale = 4

	def forward(self, x):
		return self.act(x) * self.scale


class Block(nn.Module):
	def __init__(self, config):
		super().__init__()
		self.ln_1 = LayerNorm(config.n_embd)
		self.attn = CausalSelfAttention(config)
		self.ln_2 = LayerNorm(config.n_embd)
		self.mlp = MLP(config)

	def forward(self, x):
		x = x + self.attn(self.ln_1(x))
		return x + self.mlp(self.ln_2(x))


class GPT(nn.Module):
	def __init__(self, config):
		super().__init__()
		self.h = nn.ModuleList([Block(config) for _ in range(config.n_layer)])
		self.ln_f = LayerNorm(config.n_embd)

	def forward(self, idx):
		return idx
`,
	'train.py': `from model import GPT


def get_lr(it):
	warmup = 100
	return it / warmup


def train(config):
	model = GPT(config)
	return model
`,
	'utils/text/clean.py': `def clean(text):
	return text.strip()
`,
	'data.py': `from utils.text.clean import clean


class Dataset:
	def __len__(self):
		return 0


class TextDataset(Dataset):
	def __len__(self):
		return len(clean('a'))
`,
};

const files = Object.fromEntries(Object.entries(sources).map(([name, text]) => [name, text.replace(/\t/g, '    ')]));
fs.mkdirSync(out, { recursive: true });

function ssh(command: string, input = ''): string {
	return execFileSync('ssh', ['-i', path.resolve(options.key!), '-p', options.port!, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${path.join(out, 'known_hosts_of_the_test')}`, '-o', 'LogLevel=ERROR',
		`${options.user}@127.0.0.1`, command], { input, encoding: 'utf8' });
}

function git(...args: string[]): void {
	const all = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args];
	if (isRemote) {
		ssh(`cd '${root}' && git ${all.map(arg => `'${arg}'`).join(' ')}`);
	} else {
		execFileSync('git', all, { cwd: root });
	}
}

/** What is on the disk, or undefined without a file. */
function read(name: string): string | undefined {
	if (isRemote) {
		const text = ssh(`if [ -e '${root}/${name}' ]; then echo -n x; cat '${root}/${name}'; fi`);
		return text ? text.slice(1) : undefined;
	}
	return fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : undefined;
}

if (isRemote) {
	ssh(`pkill -u "$(id -u)" -f '[.]ssh-e2e/core/' ; rm -rf ~/core-view-e2e; mkdir -p '${root}'`);
} else {
	fs.mkdirSync(root, { recursive: true });
}
function write(name: string, text: string): void {
	if (isRemote) {
		ssh(`mkdir -p "$(dirname '${root}/${name}')" && cat > '${root}/${name}'`, text);
	} else {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	}
}
for (const [name, text] of Object.entries(files)) {
	write(name, text);
}
git('init', '-q');
git('add', '.');
git('commit', '-q', '-m', 'Start');
// A mark from before December 2026, when the folder was called .agent, next to a file of another tool
write('.agent/core.json', JSON.stringify({ version: 1, marks: [{ path: 'data.py', startLine: 1, endLine: 1, firstLine: '', lastLine: '', note: 'Old mark' }] }));
write('.agent/rules/style.md', 'of another tool');
const lineOf = (name: string, text: string) => read(name)!.split('\n').findIndex(line => line.includes(text)) + 1;

const attention = lineOf('model.py', 'att = (q @');
const mock = await startMockServer({
	claude: {
		'Try SiLU': [
			[
				{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.act = nn.GELU()', replace: 'self.act = nn.SiLU()', reason: 'SiLU trains more stably in this model' } },
				{ tool: 'propose_edit', input: { path: 'train.py', find: 'warmup = 100', replace: 'warmup = 200', reason: 'The loss jumps after 100 steps' } },
			],
			[{ text: 'Changed.' }],
		],
		'Try GELU': [
			[{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.act = nn.SiLU()', replace: 'self.act = nn.GELU()', reason: 'GELU is what the paper uses' } }],
			[{ text: 'Changed.' }],
		],
		'Use flash attention': [
			[
				{ tool: 'propose_edit', input: { path: 'model.py', find: files['model.py'].slice(files['model.py'].indexOf('class LayerNorm'), files['model.py'].indexOf('class CausalSelfAttention')), replace: '', reason: 'RMSNorm takes its place' } },
				{ tool: 'propose_edit', input: { path: 'model.py', find: 'class GPT(nn.Module):', replace: 'class RMSNorm(nn.Module):\n    def forward(self, x):\n        return x\n\n\nclass GPT(nn.Module):' } },
				{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.ln_1 = LayerNorm(config.n_embd)', replace: 'self.ln_1 = RMSNorm()' } },
				{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.ln_2 = LayerNorm(config.n_embd)', replace: 'self.ln_2 = RMSNorm()' } },
				{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.ln_f = LayerNorm(config.n_embd)', replace: 'self.ln_f = RMSNorm()' } },
				{ tool: 'propose_edit', input: { path: 'model.py', find: '    def forward(self, idx):', replace: '    def crop(self, size):\n        return size\n\n    def forward(self, idx):' } },
			],
			[{ text: 'Changed.' }],
		],
		'Mark the important code': [
			[
				{ tool: 'mark_important', input: { path: 'model.py', start_line: attention, end_line: attention + 2, note: 'Attention score' } },
				{ tool: 'mark_important', input: { path: 'model.py', start_line: 1, end_line: 2, note: 'Imports' } },
			],
			[{ text: 'Marked.' }],
		],
	},
});

let folder = pathToFileURL(root).toString();
const env: Record<string, string> = { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'mock-key' };
const settings: Record<string, unknown> = { 'git.openRepositoryInParentFolders': 'never', 'window.dialogStyle': 'custom' };
if (isRemote) {
	const relay = new Relay(Number(options.port));
	await relay.start();
	const downloads = await startDownloads(options.server!);
	const config = path.join(out, 'ssh_config');
	fs.writeFileSync(config, `Host core-host\n  HostName 127.0.0.1\n  Port ${relay.port}\n  User ${options.user}\n  IdentityFile ${path.resolve(options.key!)}\n  IdentitiesOnly yes\n`);
	Object.assign(settings, {
		'remote.SSH.configFile': config,
		'remote.SSH.serverDownloadUrlTemplate': `${downloads}/server/\${commit}/\${os}-\${arch}.tar.gz`,
		'remote.SSH.verifyUnknownHosts': 'accept',
		'remote.SSH.serverInstallPath': { '*': '~/.ssh-e2e/core' },
	});
	folder = `vscode-remote://ssh-remote+core-host${encodeURI(root)}`;
	// Requests to the model leave from the server.
	ssh(`echo 'export ANTHROPIC_BASE_URL=${mock.url} ANTHROPIC_API_KEY=mock-key' >> ~/.profile`);
}

const editor = await Editor.open('core', { app: options.app!, out, folder, settings, env });
const { page } = editor;
page.setDefaultTimeout(2 * soon);
if (isRemote) {
	await editor.connected();
} else {
	await editor.until('files of the folder', async () => await page.locator('.explorer-folders-view .monaco-list-row').count() > 0);
}
const core = page.locator('.core-view:not(.algorithm-view)');
const algorithms = page.locator('.algorithm-view');
const block = (name: string) => core.locator('.core-block').filter({ has: page.locator('.core-block-header .name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
const functionsOf = (file: string) => core.locator(`.core-block[aria-label="Functions of ${file}"]`);
const container = (name: string) => core.locator(`.core-container[aria-label="${name}"]`);
const button = (name: string) => core.getByRole('button', { name, exact: true });
const names = async () => (await core.locator('.core-block-header .name').allInnerTexts()).sort();
/** Blocks far outside of the visible part are not there. */
const fit = async () => {
	await button('Fit Into the Window').click();
	await sleep(300);
};
const picture = (name: string) => page.screenshot({ path: path.join(out, `${name}.png`) });

function check(actual: unknown, expected: unknown, what: string): void {
	const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (a !== b) {
		throw new Error(`${what}\n    is        ${a}\n    should be ${b}`);
	}
	console.log(`  ${what}`);
}

const shows = (expected: string[]) => editor.until(`blocks: ${expected.join(', ')}`, async () => {
	const isShown = async () => JSON.stringify(await names()) === JSON.stringify([...expected].sort());
	// In a small window some are too far outside.
	return await isShown() || await fit().then(isShown);
}, 2 * soon);
const code = async (region: Locator) => (await region.locator('.view-lines:not(.line-delete) .view-line').allInnerTexts()).map(line => line.replace(/\u00a0/g, ' ').trim());

async function open(name: string, line?: number): Promise<void> {
	await page.keyboard.press('Control+KeyP');
	const input = page.locator('.quick-input-widget input[type=text]');
	await input.fill(line ? `${name}:${line}` : name);
	await page.locator('.quick-input-list .monaco-list-row', { hasText: name }).first().waitFor();
	await page.keyboard.press('Enter');
	await page.locator('.tab.active', { hasText: name }).waitFor();
}

async function chat(): Promise<Frame> {
	for (const frame of page.frames()) {
		if (await frame.locator('.composer textarea').count().catch(() => 0)) {
			return frame;
		}
	}
	throw new Error('The chat panel is not there');
}

async function send(text: string): Promise<void> {
	const input = (await chat()).locator('.composer textarea');
	await input.fill(text);
	await input.press('Enter');
}

async function command(name: string): Promise<void> {
	await page.keyboard.press('F1');
	await page.locator('.quick-input-widget input[type=text]').fill(`>${name}`);
	await page.locator('.quick-input-list .monaco-list-row', { hasText: name }).first().waitFor();
	await page.keyboard.press('Enter');
}

const everything = ['LayerNorm', 'CausalSelfAttention', 'MLP', 'Block', 'GPT'];

const steps: Record<string, () => Promise<void>> = {
	async 'take over the mark in .agent'() {
		await editor.until('the mark is in .nazar', async () => read('.nazar/core.json')?.includes('Old mark') === true, 2 * soon);
		check([read('.agent/core.json'), read('.agent/rules/style.md')], [undefined, 'of another tool'], 'only what belongs to the editor was moved');
		await open('data.py');
		await editor.until('and shown', async () => await page.locator('.core-view-mark-line').count() === 1, soon);
		await page.keyboard.press('Control+KeyW');
		write('.nazar/core.json', JSON.stringify({ version: 1, marks: [] }));
		await sleep(1500);
	},
	async 'switch to the structure view and back'() {
		await open('model.py', lineOf('model.py', 'class Block'));
		await page.locator('.editor-actions .codicon-core-view-icon').click();
		await shows(everything);
		await picture('1-start');
		await page.keyboard.press('Alt+KeyQ');
		await algorithms.waitFor();
		await page.keyboard.press('Alt+KeyQ');
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
		await editor.until('the cursor is where it was', async () => (await page.locator('.statusbar').innerText()).includes(`Ln ${lineOf('model.py', 'class Block')}`), soon);
		await page.keyboard.press('Alt+KeyQ');
		await shows(everything);
	},
	async 'fold and unfold'() {
		check(await core.locator('.core-container-header .name').allInnerTexts(), ['utils/text', 'data.py', 'model.py', 'train.py'], 'folders and files');
		await button('Fold model.py').click();
		await shows([]);
		await button('Unfold model.py').click();
		await shows(everything);
		await button('Unfold All').click();
		await shows([...everything, 'Dataset', 'TextDataset']);
		await functionsOf('train.py').waitFor();
		await functionsOf('clean.py').waitFor();
		await picture('2-all');
		await button('Fold All').click();
		await shows([]);
		check(await core.locator('.core-line.call').count(), 2, 'calls between closed blocks');
		check((await container('model.py').innerText()).includes('5 classes'), true, 'a closed block says what is in it');
		await container('train.py').locator('.core-container-subtitle').click();
		await functionsOf('train.py').waitFor();
	},
	async 'change the direction'() {
		await button('Fold All').click();
		await shows([]);
		const isAfter = async (axis: 'x' | 'y') => {
			const [caller, called] = [(await container('train.py').boundingBox())!, (await container('model.py').boundingBox())!];
			return called[axis] > caller[axis] + caller[axis === 'x' ? 'width' : 'height'];
		};
		check([await isAfter('x'), await isAfter('y')], [true, false], 'what is called is at the right');
		await button('Arrange from Top to Bottom').click();
		await editor.until('or below', async () => await isAfter('y') && !await isAfter('x'), soon);
		await button('Arrange from Left to Right').click();
		await editor.until('and back', async () => await isAfter('x'), soon);
	},
	async 'calls of a function and relations of classes'() {
		await button('Unfold only model.py').click();
		await shows(everything);
		await block('Block').locator('.member', { hasText: 'forward' }).click();
		await editor.until('three calls', async () => await core.locator('.of-selection .core-line').count() === 3, soon);
		check((await core.locator('.core-block:has(.core-block-row.is-related) .core-block-header .name').allInnerTexts()).sort(), ['CausalSelfAttention', 'LayerNorm', 'MLP'], 'what it calls stands out');
		await picture('2-selected');
		check(await core.locator('.core-line.has').count(), 0, 'no relations at first');
		await core.getByRole('button', { name: 'Show which classes' }).click();
		await editor.until('relations', async () => await core.locator('.core-line.has').count() === 5, soon);
		await core.getByRole('button', { name: 'Show which classes' }).click();
		await block('Block').locator('.member', { hasText: 'forward' }).focus();
		await page.keyboard.press('Escape');
		await editor.until('nothing is selected', async () => await core.locator('.of-selection .core-line, .is-selected, .is-related, .core-line.has').count() === 0, soon);
		await block('GPT').locator('.member', { hasText: '__init__' }).dblclick();
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
		await page.keyboard.press('Alt+KeyQ');
		await shows(everything);
	},
	async 'mark code by hand'() {
		await core.getByRole('button', { name: 'Go to the editor view' }).click();
		await open('model.py', attention);
		await page.keyboard.press('Home');
		await page.keyboard.press('Shift+ArrowDown');
		await page.keyboard.press('Shift+End');
		await command('Mark as Important Code');
		await editor.until('the mark is saved', async () => JSON.parse(read('.nazar/core.json')!).marks[0].endLine === attention + 1, soon);
		await editor.until('and shown in the editor', async () => await page.locator('.core-view-mark-line').count() === 2, soon);
		await page.keyboard.press('Alt+KeyQ');
		await shows(everything);
		const region = block('CausalSelfAttention').locator('.core-region.is-important');
		await editor.until('only the marked lines are shown', async () => (await code(region)).length === 2, soon);
		await picture('3-marked');
		await button('Fold model.py').click();
		await editor.until('a closed block says that there is important code', async () => await container('model.py').locator('.tag.important').innerText() === '1', soon);
		await button('Unfold model.py').click();
		await region.waitFor();
	},
	async 'edit in a block'() {
		const region = block('CausalSelfAttention').locator('.core-region.is-important');
		await region.locator('.view-line').last().click();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('att = att + 1');
		await page.keyboard.press('Escape');
		await editor.until('the block grows with the code', async () => (await code(region)).join('|').includes('att = att + 1'), soon);
		check(await region.evaluate(node => node.classList.contains('is-dirty')), true, 'it is shown as not saved');
		await page.keyboard.press('Control+KeyS');
		await editor.until('saved', async () => read('model.py')!.includes('att.softmax(dim=-1)\n        att = att + 1\n'), soon);
		await editor.until('the mark moved along', async () => JSON.parse(read('.nazar/core.json')!).marks[0].endLine === attention + 2, soon);
		await editor.until('it counts as uncommitted', async () => await region.locator('.tag.own').count() === 1, 2 * soon);
		await picture('4-edited');
	},
	async 'review AI changes'() {
		await page.keyboard.press('Control+Alt+KeyI');
		await editor.until('chat panel', async () => !!await chat());
		await send('Try SiLU');
		await editor.until('two AI changes', async () => (await core.locator('.review .count').innerText()) === '2 AI changes', 2 * soon);
		await fit();
		await block('MLP').locator('.core-region').waitFor();
		check(await container('train.py').locator('.tag.ai').innerText(), '1 AI', 'a closed block says that there is a change');
		await picture('5-ai-changes');
		check(await core.locator('.ai-review-bar').count(), 0, 'no bar in the blocks');
		await block('MLP').locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).click();
		await editor.until('an accepted change disappears', async () => await block('MLP').locator('.core-region').count() === 0, 2 * soon);
		check(read('model.py')!.includes('nn.SiLU()'), true, 'and stays in the file');
		await core.getByRole('button', { name: 'Next AI Change' }).click();
		await functionsOf('train.py').locator('.core-region').waitFor();
		await sleep(500);
		await page.keyboard.press('Alt+KeyN');
		await editor.until('a rejected change disappears', async () => await functionsOf('train.py').locator('.core-region').count() === 0, 2 * soon);
		await editor.until('and is undone', async () => read('train.py') === files['train.py'], soon);
		await sleep(1500);
		// The next change was shown at a readable size. In a small window the other blocks are not drawn then.
		await fit();
		check(await block('MLP').locator('.core-region').count(), 0, 'the accepted change does not come back as an uncommitted one');
		check(await block('CausalSelfAttention').locator('.core-region').count(), 1, 'important code stays');
	},
	async 'the structure that AI changes add and remove'() {
		const colored = async (kind: string) => (await core.locator(`.core-block.is-${kind} .core-block-header .name, .core-block-row.is-${kind} .member`).allInnerTexts()).sort();
		const lines = async (kind: string) => await core.locator(`.core-line.${kind}`).count() > 0;
		const nothing = () => editor.until('no colors', async () => await core.locator('.core-view-content :is(.is-added, .is-removed, .is-edited, .added, .removed)').count() === 0, 2 * soon);
		const before = read('model.py');
		await nothing();
		await button('Unfold only model.py').click().catch(() => { });
		await send('Use flash attention');
		await editor.until('added, removed and edited', async () => await fit().then(() => true) && JSON.stringify([await colored('added'), await colored('removed'), await colored('edited')]) === JSON.stringify([['RMSNorm', 'crop'], ['LayerNorm'], ['Block', 'GPT', '__init__', '__init__']]), 2 * soon);
		check([await lines('added'), await lines('removed')], [true, true], 'arrows');
		await block('LayerNorm').locator('.core-region .ai-review-hunk-buttons').first().waitFor();
		await picture('5-structure');
		await button('Fold model.py').click();
		await editor.until('a closed block says how many', async () => (await container('model.py').locator('.tag:is(.added, .removed)').allInnerTexts()).join() === '+2,\u22121', soon);
		await button('Unfold model.py').click();
		await block('LayerNorm').locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).click();
		await editor.until('an accepted removal disappears', async () => await block('LayerNorm').count() === 0, 2 * soon);
		check(await colored('added'), ['RMSNorm', 'crop'], 'the others wait');
		await core.getByRole('button', { name: 'Reject All' }).click();
		await nothing();
		check(await names(), everything.filter(name => name !== 'LayerNorm').sort(), 'only what was accepted is different');
		write('model.py', before!);
		await shows(everything);
		await fit();
	},
	async 'let the AI mark code'() {
		await send('Mark the important code');
		const question = (await chat()).locator('.question');
		await question.getByRole('button', { name: 'Mark', exact: true }).click();
		await editor.until('the second place is asked for', async () => (await (await chat()).locator('.step.waiting').innerText()).includes('Imports'), 2 * soon);
		await question.getByRole('button', { name: 'Skip' }).click();
		await editor.until('only the first is marked', async () => JSON.stringify(JSON.parse(read('.nazar/core.json')!).marks.map((mark: { note?: string }) => mark.note)) === '["Attention score"]', soon);
		await block('CausalSelfAttention').locator('.core-region-header .note', { hasText: 'Attention score' }).waitFor();
	},
	async 'the own changes go with the commit'() {
		await editor.until('uncommitted', async () => await core.locator('.tag.own').count() > 0, soon);
		git('commit', '-q', '-a', '-m', 'Next');
		await editor.until('committed', async () => await core.locator('.tag.own').count() === 0, 2 * soon);
	},
	async 'a new file is shown once git has it'() {
		write('scratch.py', 'class Scratch:\n    pass\n');
		await editor.until('git lists it', async () => await page.locator('.explorer-folders-view .monaco-list-row', { hasText: 'scratch.py' }).locator('.monaco-icon-label-container, .monaco-icon-label').first().evaluate(node => getComputedStyle(node.closest('.monaco-list-row')!.querySelector('.monaco-icon-label')!, '::after').content).then(content => content.includes('U')), 2 * soon);
		await fit();
		await button('Unfold scratch.py').click();
		await fit();
		await block('Scratch').waitFor();
		await sleep(1500);
		check(await core.locator('.tag.own').count(), 0, 'its code is not shown');
		git('add', 'scratch.py');
		await editor.until('its code is shown', async () => (await block('Scratch').locator('.tag.own').innerText()) === 'New file', 2 * soon);
		git('commit', '-q', '-m', 'Scratch');
		await editor.until('committed', async () => await core.locator('.tag.own').count() === 0, 2 * soon);
	},
	async 'open code and unmark it'() {
		await block('CausalSelfAttention').locator('.star').click();
		await editor.until('nothing is marked', async () => JSON.parse(read('.nazar/core.json')!).marks.length === 0, soon);
		await block('GPT').locator('.core-block-header .name').dblclick();
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
		await editor.until('at the class', async () => (await page.locator('.statusbar').innerText()).includes(`Ln ${lineOf('model.py', 'class GPT')}`), soon);
	},
	async 'add and exclude important code in the editor'() {
		const bar = page.locator('.core-marks-bar');
		const marks = () => JSON.parse(read('.nazar/core.json')!).marks.map((mark: { path: string; startLine: number; endLine: number }) => `${mark.path} ${mark.startLine}-${mark.endLine}`);
		const are = (what: string, expected: string[]) => editor.until(what, async () => JSON.stringify(marks()) === JSON.stringify(expected), soon);
		await page.locator('.editor-actions .codicon-star-empty').click();
		await bar.waitFor();
		check(await bar.getByRole('button', { name: 'Exclude' }).isDisabled(), true, 'nothing to exclude');
		const forward = lineOf('model.py', 'q, k, v =') - 1;
		const end = lineOf('model.py', 'return y');
		await open('model.py', forward + 2);
		await bar.getByRole('button', { name: 'Add' }).click();
		await are('without a selection the function is added', [`model.py ${forward}-${end}`]);
		await editor.until('and highlighted', async () => await page.locator('.core-view-mark-shown').count() === end - forward + 1, soon);
		check(await bar.locator('.count').innerText(), '1 of 1', 'the bar says where the cursor is');
		await picture('6-editor');
		await page.keyboard.press('Home');
		await page.keyboard.press('Shift+End');
		await bar.getByRole('button', { name: 'Exclude' }).click();
		await are('the selected line is excluded', [`model.py ${forward}-${forward + 1}`, `model.py ${forward + 3}-${end}`]);

		await open('train.py', 5);
		await bar.getByRole('button', { name: 'Add' }).click();
		await are('a function of another file', [`model.py ${forward}-${forward + 1}`, `model.py ${forward + 3}-${end}`, 'train.py 4-6']);
	},
	async 'go through the important code'() {
		const at = (name: string, line: number, count: string) => editor.until(`${name}:${line}`, async () => (await page.locator('.tab.active').innerText()).includes(name) && (await page.locator('.statusbar').innerText()).includes(`Ln ${line},`) && await page.locator('.core-marks-bar .count').innerText() === count, soon);
		const forward = lineOf('model.py', 'q, k, v =') - 1;
		await page.locator('.core-marks-bar').getByRole('button', { name: 'Next Important Code' }).click();
		await at('model.py', forward, '1 of 3');
		await page.keyboard.press('Alt+Period');
		await at('model.py', forward + 3, '2 of 3');
		await page.keyboard.press('Alt+Period');
		await at('train.py', 4, '3 of 3');
		await page.keyboard.press('Alt+Comma');
		await at('model.py', forward + 3, '2 of 3');
	},
	async 'the algorithm view shows important code and AI changes'() {
		await send('Try GELU');
		await editor.until('both bars', async () => await page.locator('.ai-review-bar').count() === 2, 2 * soon);
		const boxes = await Promise.all((await page.locator('.ai-review-bar').all()).map(bar => bar.boundingBox()));
		check(Math.abs(boxes[0]!.y - boxes[1]!.y) >= boxes[0]!.height, true, 'one above the other');
		await picture('7-both-bars');
		await page.locator('.editor-actions .codicon-algorithm-view-icon').click();
		const regions = algorithms.locator('.core-region');
		await editor.until('three marks and one change', async () => await regions.count() === 4, 2 * soon);
		check(await algorithms.locator('.algorithm-view-file').allInnerTexts(), ['model.py', 'train.py'], 'by file');
		await editor.until('all of the code', async () => (await code(regions.nth(1))).at(-1) === 'return y', soon);
		await picture('8-algorithms');
		await algorithms.getByRole('button', { name: 'Next AI Change' }).click();
		await sleep(500);
		await page.keyboard.press('Alt+KeyN');
		await editor.until('a rejected change disappears', async () => await regions.count() === 3, 2 * soon);
		await editor.until('and is undone', async () => read('model.py')!.includes('nn.SiLU()'), soon);
	},
	async 'change the order in the algorithm view'() {
		const regions = algorithms.locator('.core-region');
		const places = async () => (await regions.locator('.place').allInnerTexts()).join();
		const orders = () => JSON.parse(read('.nazar/core.json')!).marks.map((mark: { order?: number }) => mark.order);
		const before = await places();
		const [first, second, third] = before.split(',');
		check([await regions.first().getByRole('button', { name: 'Move Up' }).isDisabled(), await regions.last().getByRole('button', { name: 'Move Down' }).isDisabled()], [true, true], 'the first and the last stay in the list');
		await regions.last().getByRole('button', { name: 'Move Up' }).click();
		await editor.until('between the code of another file', async () => await places() === [first, third, second].join(), soon);
		check(await algorithms.locator('.algorithm-view-file').allInnerTexts(), ['model.py', 'train.py', 'model.py'], 'each file is named again');
		await page.keyboard.press('Enter');
		await editor.until('and on with the keyboard', async () => await places() === [third, first, second].join(), soon);
		await editor.until('the order is saved', async () => JSON.stringify(orders()) === '[1,2,0]', soon);
		await picture('9-order');
		await page.keyboard.press('Alt+KeyQ');
		await page.keyboard.press('Alt+KeyQ');
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('and stays', async () => await places() === [third, first, second].join(), soon);
		await algorithms.getByRole('button', { name: 'Show the important code by file' }).click();
		await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Order by File' }).click();
		await editor.until('by file again', async () => await places() === before && orders().every((order: unknown) => order === undefined), soon);
	},
	async 'edit in the algorithm view'() {
		const region = algorithms.locator('.core-region').last();
		await region.locator('.view-line').last().click();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('# end');
		await page.keyboard.press('Control+KeyS');
		await editor.until('saved', async () => read('train.py')!.includes('/ warmup\n    # end\n'), soon);
		await region.locator('.star').click();
		await editor.until('no longer important', async () => await algorithms.locator('.core-region').count() === 2, soon);
		await page.keyboard.press('Alt+KeyQ');
		await page.locator('.core-marks-bar').getByRole('button', { name: 'Close' }).click();
		await editor.until('the highlighting is off', async () => await page.locator('.core-marks-bar, .core-view-mark-shown').count() === 0, soon);
	},
	async 'takes the place of all editor groups'() {
		await page.keyboard.press('Control+Backslash');
		await editor.until('two groups', async () => await page.locator('.editor-group-container:visible').count() === 2, soon);
		await page.keyboard.press('Alt+KeyQ');
		await core.waitFor();
		const width = async (selector: string) => (await page.locator(selector).first().boundingBox())!.width;
		await editor.until('the whole area', async () => Math.abs(await width('.core-view') - await width('.part.editor')) < 4, soon);
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('the algorithm view as well', async () => Math.abs(await width('.algorithm-view') - await width('.part.editor')) < 4, soon);
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('both are back', async () => await page.locator('.editor-group-container:visible').count() === 2 && await width('.editor-group-container') > 100, soon);
	},
};

let failed = false;
for (const [name, step] of Object.entries(steps)) {
	console.log(name);
	try {
		await step();
	} catch (error) {
		console.error(error);
		await picture('failed');
		failed = true;
		break;
	}
}
await editor.close(true);
mock.close();
console.log(failed ? 'Structure view and algorithm view: FAILED' : 'Structure view and algorithm view: passed');
process.exit(failed ? 1 : 0);
