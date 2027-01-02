/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the structure view, the algorithm view, the AI view and the comparison view (src/vs/workbench/contrib/coreView), used with keys and clicks, on a folder of this
// computer or on one of a real SSH server. The model is the mock of mock.mjs.
//
//   node extensions/ai-assist/test/e2e/coreView.mts --app <editor executable> --out <empty folder for logs and screenshots>
//       [--server <server .tar.gz> --port <SSH port on 127.0.0.1> --user <user> --key <private key>]
//
// With an SSH server the test writes ~/core-view-e2e and appends to ~/.profile of the user there: use one made for the test.
// Playwright has to be resolvable (NODE_PATH works).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Locator } from 'playwright-core';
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
const isRemote = !!options.server;
const root = isRemote ? `/home/${options.user}/core-view-e2e/mini gpt` : path.join(out, 'mini gpt');
/** How long something may take that is quick on a fast computer. */
const soon = isRemote || process.platform === 'win32' ? 20_000 : 5000;

const sources: Record<string, string> = {
	'README.md': '# mini gpt\n\nA small GPT. Its method is the scaled attention.\n',
	'docs/method.md': 'The warmup is linear.\n',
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

const ssh = sshTo(options, out);
const { read, write, git } = projectFolder(root, isRemote ? ssh : undefined);

if (isRemote) {
	ssh(`pkill -u "$(id -u)" -f '[.]ssh-e2e/core/' ; rm -rf ~/core-view-e2e; mkdir -p '${root}'`);
} else {
	fs.mkdirSync(root, { recursive: true });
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
/** What the model does, by a piece of the message. */
const scripts: Record<string, object[][]> = {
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
	'Write half of it': [
		[{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.act(x) * self.scale', replace: 'self.act(' } }],
		[{ text: 'Half of it.' }],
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
	'Find the cause': [
		[{
			tool: 'record_decisions', input: {
				reasons: [
					{ id: 'r1', text: 'NaN appears only after step 3000', source: '' },
					{ id: 'r2', text: 'The learning rate stays at its peak', source: 'train.py:4-6' },
					{ id: 'r3', text: 'The gradient norm grows from 1.2 to 340', source: 'python train.py' },
				],
				decisions: [{ id: 'd1', text: 'The cause is the learning rate, not the attention', reasons: 'r1, r2, r3' }],
			},
		}],
		[{ tool: 'record_decisions', input: { reasons: [], decisions: [{ id: 'd2', text: 'Halve the warmup', reasons: 'r2, r3' }] } }],
		[{ tool: 'propose_edit', input: { path: 'train.py', find: 'warmup = 100', replace: 'warmup = 50', reason: 'The rate peaks too late', decision: 'd2' } }],
		[{ text: 'Found.' }],
	],
	'Mark the important code': [
		[
			{ tool: 'mark_important', input: { path: 'model.py', start_line: attention, end_line: attention + 2, note: 'Attention score' } },
			{ tool: 'mark_important', input: { path: 'model.py', start_line: 1, end_line: 2, note: 'Imports' } },
		],
		[{ text: 'Marked.' }],
	],
};
const mock = await startMockServer({ claude: scripts, inlineEdit: '        y = att @ v * 2\n' });

let folder = pathToFileURL(root).toString();
const env: Record<string, string> = { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'mock-key' };
const settings: Record<string, unknown> = { 'git.openRepositoryInParentFolders': 'never', 'window.dialogStyle': 'custom', 'aiAssist.summary.model': 'claude:claude-haiku-5-5' };
if (isRemote) {
	const relay = new Relay(Number(options.port));
	await relay.start();
	Object.assign(settings, await sshSettings('core-host', 'core', { ...options, port: String(relay.port) }, options.server!, out));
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
const core = page.locator('.core-view:not(.algorithm-view, .ai-view, .comparison-view)');
const algorithms = page.locator('.algorithm-view');
const ai = page.locator('.ai-view');
const comparison = page.locator('.comparison-view');
const block = (name: string) => core.locator('.core-block').filter({ has: page.locator('.core-block-header .name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
const functionsOf = (file: string) => core.locator(`.core-block[aria-label="Functions of ${file}"]`);
const container = (name: string) => core.locator(`.core-container[aria-label="${name}"]`);
const button = (name: string) => core.getByRole('button', { name, exact: true });
const names = async () => (await core.locator('.core-block-header .name').allInnerTexts()).sort();
/** With the switch in the title bar. */
const goTo = (view: string) => page.locator('.part.titlebar .core-view-switch').getByRole('button', { name: `Go to the ${view} view` }).click();
/** Blocks far outside of the visible part are not there. */
const fit = async () => {
	await button('Fit Into the Window').click();
	await sleep(300);
};
const picture = (name: string) => page.screenshot({ path: path.join(out, `${name}.png`) });

const shows = (expected: string[]) => editor.until(`blocks: ${expected.join(', ')}`, async () => {
	const isShown = async () => JSON.stringify(await names()) === JSON.stringify([...expected].sort());
	for (let tries = 0; tries < 10; tries++) {
		if (await isShown()) {
			return true;
		}
		await sleep(100);
	}
	// In a small window some are too far outside. This also places the blocks anew, so it is the last resort.
	return fit().then(isShown);
}, 2 * soon);
const code = async (region: Locator) => (await region.locator('.view-lines:not(.line-delete) .view-line').allInnerTexts()).map(line => line.replace(/\u00a0/g, ' ').trim());

async function open(name: string, line?: number): Promise<void> {
	await page.keyboard.press('Control+KeyP');
	const input = page.locator('.quick-input-widget input[type=text]');
	await input.fill(line ? `${name}:${line}` : name);
	// The list can still be the one from before, with another file at its top.
	await page.locator('.quick-input-list .monaco-list-row.focused', { hasText: name }).waitFor();
	await page.keyboard.press('Enter');
	await page.locator('.tab.active', { hasText: name }).waitFor();
	if (line) {
		// The file can be the active one already, and the cursor somewhere else for a moment. The keys go to the box as long as it is there.
		await input.waitFor({ state: 'hidden' });
		await editor.until(`${name}, line ${line}`, async () => (await page.locator('.statusbar').innerText()).includes(`Ln ${line},`), soon);
	}
}

async function send(text: string): Promise<void> {
	const input = (await chatOf(page)).locator('.composer textarea');
	await input.fill(text);
	await input.press('Enter');
}

const everything = ['LayerNorm', 'CausalSelfAttention', 'MLP', 'Block', 'GPT'];

/** Clicks into the first or last line. A line is wider than what is visible, so `click` can scroll the editor in a way that it does not know of. */
async function clickLine(region: Locator, which: 'first' | 'last'): Promise<void> {
	const line = region.locator('.view-line')[which]();
	let before = '';
	// The block can just be moving, or get another editor because its class has another name.
	await editor.until(`the ${which} line is at its place`, async () => {
		const place = JSON.stringify(await line.boundingBox({ timeout: soon }).catch(() => null));
		await sleep(100);
		const isSame = place !== 'null' && place === before;
		before = place;
		return isSame;
	}, soon);
	const { x, y, height } = JSON.parse(before);
	await page.mouse.click(x + 100, y + height / 2);
}

const steps: Record<string, () => Promise<void>> = {
	async 'take over the mark in .agent'() {
		await editor.until('the mark is in .nazar', async () => read('.nazar/view/algorithm.json')?.includes('Old mark') === true, 2 * soon);
		check([read('.agent/core.json'), read('.agent/rules/style.md')], [undefined, 'of another tool'], 'only what belongs to the editor was moved');
		await open('data.py');
		await editor.until('and shown', async () => await page.locator('.core-view-mark-line').count() === 1, soon);
		await page.keyboard.press('Control+KeyW');
		write('.nazar/view/algorithm.json', JSON.stringify({ version: 1, marks: [] }));
		await sleep(1500);
	},
	async 'switch to the structure view and back'() {
		await open('model.py', lineOf('model.py', 'class Block'));
		await goTo('structure');
		await shows(everything);
		await picture('1-start');
		await page.keyboard.press('Alt+KeyQ');
		await algorithms.waitFor();
		await page.keyboard.press('Alt+KeyQ');
		await ai.waitFor();
		await page.keyboard.press('Alt+KeyQ');
		await comparison.waitFor();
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
	async 'a file that is saved half-written'() {
		await button('Fold All').click();
		await button('Unfold model.py').click();
		await shows(everything);
		const calls = await core.locator('.core-line.call').count();
		const mark = container('model.py').locator('.syntax-error');
		const whole = read('model.py')!;
		write('model.py', whole.replace('self.act(x) * self.scale', 'self.act('));
		await mark.waitFor();
		check(await mark.getAttribute('aria-label'), 'This file has a syntax error. 3 classes and functions that cannot be read because of it are shown as they were before.', 'what the mark says');
		await shows(everything);
		check(await core.locator('.core-line.call').count(), calls, 'the same calls');
		await picture('2-half-written');
		write('model.py', whole);
		await mark.waitFor({ state: 'detached' });
		await shows(everything);
	},
	async 'change the direction'() {
		await button('Fold All').click();
		await shows([]);
		const isAfter = async (axis: 'x' | 'y') => {
			const [caller, called] = [(await container('train.py').boundingBox())!, (await container('model.py').boundingBox())!];
			return called[axis] > caller[axis] + caller[axis === 'x' ? 'width' : 'height'];
		};
		await button('Arrange from Left to Right').click();
		await editor.until('what is called is at the right', async () => await isAfter('x') && !await isAfter('y'), soon);
		await button('Arrange from Top to Bottom').click();
		await editor.until('or below', async () => await isAfter('y') && !await isAfter('x'), soon);
		await button('Arrange to Fill the Window').click();
		await button('Arrange from Left to Right').waitFor();
	},
	async 'fill the window'() {
		await button('Unfold All').click();
		await functionsOf('train.py').waitFor();
		check(await core.locator('.core-view-scroller').evaluate(node => node.scrollWidth <= node.clientWidth), true, 'nothing is outside at the right');
		const places = async () => {
			const boxes = await Promise.all(['utils/text', 'data.py', 'model.py', 'train.py'].map(async name => (await container(name).boundingBox())!));
			return boxes.map(({ x, y }) => [Math.round(x - boxes[0].x), Math.round(y - boxes[0].y)]);
		};
		await button('Fold All').click();
		await shows([]);
		const before = await places();
		await button('Unfold data.py').click();
		await shows(['Dataset', 'TextDataset']);
		await button('Fold data.py').click();
		await shows([]);
		check(await places(), before, 'the blocks are where they were');
		const width = async () => (await container('data.py').boundingBox())!.width;
		const wide = await width();
		await button('Reset Zoom').click();
		await editor.until('blocks are larger', async () => await width() > wide || wide >= 259, soon);
		await button('Zoom In').click();
		await editor.until('and larger again', async () => await width() > 260, soon);
		// The blocks are larger at once, and placed anew for that size a moment later
		await editor.until('they fill the window at every size', () => core.locator('.core-view-scroller').evaluate(node => node.scrollWidth <= node.clientWidth), soon);
		await button('Reset Zoom').click();
		await button('Fill the Window Anew').click();
		await shows([]);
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
		await goTo('editor');
		await open('model.py', attention);
		await page.keyboard.press('Home');
		await page.keyboard.press('Shift+ArrowDown');
		await page.keyboard.press('Shift+End');
		await runCommand(page, 'Mark as Important Code');
		await editor.until('the mark is saved', async () => JSON.parse(read('.nazar/view/algorithm.json')!).marks[0].endLine === attention + 1, soon);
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
		await clickLine(region, 'last');
		const before = read('model.py')!;
		await page.keyboard.press('Control+KeyA');
		await page.keyboard.press('Control+Slash');
		await page.keyboard.press('Control+KeyS');
		// Only these lines, and not the whole file, are in a comment.
		await editor.until('all of a block is the code it shows', async () => [...read('model.py')!.matchAll(/^ *# /gm)].length === 2, soon);
		await page.keyboard.press('Control+Slash');
		await page.keyboard.press('Control+KeyS');
		await editor.until('as before', async () => read('model.py') === before, soon);
		// The search also finds code that the block does not show.
		const search = region.locator('.find-widget.visible');
		await page.keyboard.press('Control+KeyF');
		await search.waitFor();
		await search.locator('.find-part textarea').first().fill('class MLP');
		await editor.until('found', async () => (await search.locator('.matchesCount').innerText()).endsWith('of 1'), soon);
		await page.keyboard.press('Enter');
		await editor.until('the search is closed', async () => {
			await page.keyboard.press('Escape');
			return await search.count() === 0;
		}, soon);
		await page.keyboard.type('#');
		await page.keyboard.press('Control+KeyS');
		await editor.until('typed into the code that is shown', async () => (await code(region)).join('|').includes('#') && read('model.py')!.includes('#'), soon);
		check(read('model.py')!.includes('class MLP'), true, 'what the search found is still there');
		await page.keyboard.press('Control+KeyZ');
		await page.keyboard.press('Control+KeyS');
		await editor.until('as before the search', async () => read('model.py') === before, soon);
		// Lines are not moved past code that is not shown.
		await clickLine(region, 'first');
		await page.keyboard.press('Alt+ArrowUp');
		await clickLine(region, 'last');
		await page.keyboard.press('Alt+ArrowDown');
		await page.keyboard.press('Control+KeyS');
		// What else is changed there is told.
		const notice = page.locator('.notification-toast', { hasText: 'not shown in this block' });
		await sleep(500);
		await editor.until('the lines stay', async () => read('model.py') === before, soon);
		check(await notice.count(), 0, 'there is nothing to tell');
		await page.keyboard.press('Control+KeyF');
		await search.waitFor();
		await search.locator('.find-part textarea').first().fill('self');
		await page.keyboard.press('Control+KeyH');
		await search.locator('.replace-part textarea').first().fill('me');
		await page.keyboard.press('Control+Alt+Enter');
		await notice.waitFor();
		await runCommand(page, 'Notifications: Clear All Notifications');
		await editor.until('the search is closed again', async () => {
			await page.keyboard.press('Escape');
			return await search.count() === 0;
		}, soon);
		await page.keyboard.press('Control+KeyS');
		// The class has another name now, so its block is a new one.
		await block('CausalmeAttention').waitFor();
		await editor.until('the cursor is still in the code', () => page.evaluate(() => !!document.activeElement?.closest('.core-region')), soon);
		await page.keyboard.press('Control+KeyZ');
		await page.keyboard.press('Control+KeyS');
		await editor.until('as before the replacement', async () => read('model.py') === before, soon);
		await notice.waitFor();
		await runCommand(page, 'Notifications: Clear All Notifications');
		await clickLine(region, 'last');
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('att = att + 1');
		await page.keyboard.press('Escape');
		await editor.until('the block grows with the code', async () => (await code(region)).join('|').includes('att = att + 1'), soon);
		await editor.until('it is shown as not saved', () => region.evaluate(node => node.classList.contains('is-dirty')), soon);
		await page.keyboard.press('Control+KeyS');
		await editor.until('saved', async () => read('model.py')!.includes('att.softmax(dim=-1)\n        att = att + 1\n'), soon);
		await editor.until('the mark moved along', async () => JSON.parse(read('.nazar/view/algorithm.json')!).marks[0].endLine === attention + 2, soon);
		await editor.until('it counts as uncommitted', async () => await region.locator('.tag.own').count() === 1, 2 * soon);
		await picture('4-edited');
	},
	// The editor opens a file with unsaved changes by itself, behind the view.
	async 'back from a block that is not saved'() {
		const line = block('CausalSelfAttention').locator('.core-region.is-important .view-lines .view-line', { hasText: 'att + 1' });
		const before = read('model.py');
		await goTo('editor');
		await open('train.py', 1);
		await runCommand(page, 'View: Close Other Editors in Group');
		await editor.until('no other file is open', async () => await page.locator('.tab').count() === 1, soon);
		await goTo('structure');
		await button('Unfold model.py').click();
		await line.click();
		await page.keyboard.press('End');
		await page.keyboard.type(' # own');
		await sleep(1500);
		await goTo('editor');
		await editor.until('at the file that was left', async () => (await page.locator('.tab.active').innerText()).includes('train.py'), soon);
		check(await page.locator('.tab').count(), 2, 'the other one is open as well');
		await goTo('structure');
		await button('Fold model.py').waitFor();
		await line.click();
		await page.keyboard.press('End');
		for (const _ of ' # own') {
			await page.keyboard.press('Backspace');
		}
		await page.keyboard.press('Control+KeyS');
		await editor.until('nothing is left of it', async () => read('model.py') === before && await core.locator('.is-dirty').count() === 0, soon);
		await goTo('editor');
		await open('model.py', attention);
		await goTo('structure');
	},
	async 'edit with the AI in a block'() {
		const region = block('CausalSelfAttention').locator('.core-region.is-important');
		const height = async () => (await region.boundingBox())!.height;
		const before = { height: await height(), text: read('model.py') };
		const box = region.locator('.ai-inline-prompt textarea');
		await region.locator('.view-line', { hasText: 'att + 1' }).click();
		await page.keyboard.press('Control+KeyI');
		await box.waitFor();
		await page.keyboard.press('Escape');
		await editor.until('no room is left for the box', async () => await box.count() === 0 && await height() === before.height, soon);
		await page.keyboard.press('Control+KeyI');
		await box.fill('Twice as much');
		await box.press('Enter');
		await editor.until('the change is in the block', async () => (await code(region)).includes('y = att @ v * 2'), 2 * soon);
		await box.waitFor({ state: 'detached' });
		await picture('4-edited-with-ai');
		await region.locator('.ai-review-hunk-buttons button', { hasText: 'Reject' }).click();
		await editor.until('it is as before', async () => read('model.py') === before.text && await height() === before.height, 2 * soon);
	},
	async 'review AI changes'() {
		await page.keyboard.press('Control+Alt+KeyI');
		await editor.until('chat panel', async () => !!await chatOf(page));
		await send('Try SiLU');
		await editor.until('two AI changes', async () => (await core.locator('.review .count').innerText()) === '2 AI changes', 2 * soon);
		await fit();
		await block('MLP').locator('.core-region').waitFor();
		check(await container('train.py').locator('.tag.ai').innerText(), '1 AI', 'a closed block says that there is a change');
		await picture('5-ai-changes');
		check(await core.locator('.ai-review-bar').count(), 0, 'no bar in the blocks');
		await block('MLP').locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).click();
		await editor.until('an accepted change disappears', async () => await block('MLP').locator('.core-region').count() === 0, 2 * soon);
		await editor.until('what was accepted is kept in .nazar/view', async () => read('.nazar/view/structure.json')?.includes('self.act = nn.SiLU()') === true, soon);
		check(git('status', '--porcelain', '-uall').includes('structure.json'), false, 'and not offered to git');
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
		await editor.until('important code stays', async () => await block('CausalSelfAttention').locator('.core-region').count() === 1, soon);
	},
	async 'a change of the AI with a syntax error'() {
		const mark = container('model.py').locator('.syntax-error');
		const whole = read('model.py');
		await button('Unfold only model.py').click().catch(() => { });
		await send('Write half of it');
		await (await chatOf(page)).getByText('Half of it.', { exact: true }).waitFor();
		await mark.waitFor();
		await sleep(1000);
		check(await core.locator('.core-view-content .is-removed').count(), 0, 'nothing looks as if the AI deleted it');
		await core.getByRole('button', { name: 'Reject All' }).click();
		await mark.waitFor({ state: 'detached' });
		await editor.until('the file is whole again', async () => read('model.py') === whole, soon);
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
		// Only what was accepted is different.
		await shows(everything.filter(name => name !== 'LayerNorm'));
		write('model.py', before!);
		await shows(everything);
		await fit();
	},
	async 'let the AI mark code'() {
		await send('Mark the important code');
		const question = (await chatOf(page)).locator('.question');
		await question.getByRole('button', { name: 'Mark', exact: true }).click();
		await editor.until('the second place is asked for', async () => (await (await chatOf(page)).locator('.step.waiting').innerText()).includes('Imports'), 2 * soon);
		await question.getByRole('button', { name: 'Skip' }).click();
		await editor.until('only the first is marked', async () => JSON.stringify(JSON.parse(read('.nazar/view/algorithm.json')!).marks.map((mark: { note?: string }) => mark.note)) === '["Attention score"]', soon);
		await block('CausalSelfAttention').locator('.core-region-header .note', { hasText: 'Attention score' }).waitFor();
	},
	async 'the own changes go with the commit'() {
		await editor.until('uncommitted', async () => await core.locator('.tag.own').count() > 0, soon);
		git('commit', '-q', '-a', '-m', 'Next');
		await editor.until('committed', async () => await core.locator('.tag.own').count() === 0, 2 * soon);
	},
	async 'a new file is shown once git has it'() {
		write('scratch.py', 'class Scratch:\n    pass\n');
		await goTo('editor');
		await editor.until('git lists it', async () => await page.locator('.explorer-folders-view .monaco-list-row', { hasText: 'scratch.py' }).locator('.monaco-icon-label-container, .monaco-icon-label').first().evaluate(node => getComputedStyle(node.closest('.monaco-list-row')!.querySelector('.monaco-icon-label')!, '::after').content).then(content => content.includes('U')), 2 * soon);
		await goTo('structure');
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
		git('mv', 'scratch.py', 'renamed.py');
		write('renamed.py', 'class Scratch:\n    size = 1\n');
		await container('renamed.py').waitFor();
		await fit();
		await button('Unfold renamed.py').click();
		await editor.until('of a renamed file only what changed since', async () => (await block('Scratch').locator('.tag.own').innerText()) === 'Uncommitted', 2 * soon);
		git('reset', '-q', '--hard');
		await editor.until('the old name is back', async () => await container('scratch.py').count() === 1 && await core.locator('.tag.own').count() === 0, 2 * soon);
		await fit();
	},
	// On Linux what is in a new folder has to be looked for: there are no events for what was made before the folder was watched
	async 'folders in the folders of another branch'() {
		const addClass = (name: string) => write('zoo/big/cats.py', `${read('zoo/big/cats.py') ?? ''}class ${name}:\n    pass\n`);
		const isThere = (name: string) => async () => await block(name).count() === 1;
		git('checkout', '-q', '-b', 'zoo');
		addClass('Lion');
		git('add', 'zoo');
		git('commit', '-q', '-m', 'Zoo');
		git('checkout', '-q', '-');
		await editor.until('not on this one', async () => await container('zoo/big').count() === 0, 2 * soon);
		await sleep(1000);
		git('checkout', '-q', 'zoo');
		await container('zoo/big').waitFor();
		await fit();
		await button('Unfold zoo/big').click();
		await button('Unfold cats.py').click();
		await fit();
		await editor.until('its class', isThere('Lion'), 2 * soon);
		addClass('Tiger');
		await editor.until('a change of it', isThere('Tiger'), 2 * soon);
		git('checkout', '-q', '-f', '-');
		await editor.until('gone again', async () => await container('zoo/big').count() === 0, 2 * soon);
		await fit();
	},
	async 'open code and unmark it'() {
		await block('CausalSelfAttention').locator('.star').click();
		await editor.until('nothing is marked', async () => JSON.parse(read('.nazar/view/algorithm.json')!).marks.length === 0, soon);
		await block('GPT').locator('.core-block-header .name').dblclick();
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
		await editor.until('at the class', async () => (await page.locator('.statusbar').innerText()).includes(`Ln ${lineOf('model.py', 'class GPT')}`), soon);
	},
	async 'choose from the important code that the AI recommends'() {
		const marks = () => JSON.parse(read('.nazar/view/algorithm.json')!).marks.map((mark: { path: string; startLine: number; endLine: number; note?: string }) => `${mark.path}:${mark.startLine}-${mark.endLine} ${mark.note}`);
		const [att, lr] = [lineOf('model.py', 'att = (q @'), lineOf('train.py', 'def get_lr')];
		const attentionPlace = { place: `model.py:${att}-${att + 2}`, title: 'Scaled attention', reason: 'It is the method of the README' };
		const warmupPlace = { place: `train.py:${lr}-${lr + 2}`, title: 'Warmup', reason: 'It sets the learning rate' };
		const readBoth = ['model.py', 'train.py'].map(path => ({ tool: 'read_file', input: { path } }));
		scripts['Recommend the important code'] = [
			[...readBoth, { tool: 'recommend_code', input: { places: [{ ...attentionPlace, place: 'data.py:1' }] } }],
			[{ tool: 'recommend_code', input: { places: [attentionPlace, warmupPlace] } }],
			[{ text: 'Done' }],
		];
		const recommend = algorithms.getByRole('button', { name: 'Have the AI read the documents' });
		const list = page.locator('.quick-input-widget .quick-input-list .monaco-list-row');
		const ok = page.locator('.quick-input-widget').getByRole('button', { name: 'OK' });
		const asked = async () => (await (await fetch(`${mock.url}/log/claude`)).json()).filter((request: object) => JSON.stringify(request).includes('Recommend the important code'));
		await goTo('algorithm');
		await editor.until('one button, as nothing is there', async () => await recommend.count() === 1 && await algorithms.locator('.core-view-message').isVisible(), soon);
		await picture('5-nothing-important');
		await recommend.click();
		await editor.until('a list to choose from', async () => await list.count() === 2, 2 * soon);
		check((await list.first().innerText()).includes('It is the method of the README'), true, 'with the reasons');
		await picture('5-recommended');
		const requests = await asked();
		const first = JSON.stringify(requests[0]);
		check([requests[0].model, first.includes('Its method is the scaled attention'), first.includes('docs/method.md'), first.includes('CausalSelfAttention')], ['claude-haiku-5-5', true, true, true], 'the model for summaries gets the documents and the symbol map');
		check(JSON.stringify(requests[1]).includes('Read data.py before you report code of it'), true, 'code that was not read is refused');
		await list.last().locator('.monaco-checkbox').click();
		await ok.click();
		await editor.until('only what was chosen is added', async () => JSON.stringify(marks()) === JSON.stringify([`model.py:${att}-${att + 2} Scaled attention: It is the method of the README`]), soon);
		await editor.until('and shown', async () => await algorithms.locator('.core-region').count() === 1 && await algorithms.locator('.core-view-message').isHidden(), soon);

		scripts['Recommend the important code'] = [
			[...readBoth],
			[{ tool: 'recommend_code', input: { places: [attentionPlace] } }],
			[{ tool: 'recommend_code', input: { places: [warmupPlace] } }],
			[{ text: 'Done' }],
		];
		await recommend.click();
		await editor.until('only what is new', async () => await list.count() === 1, 2 * soon);
		check(JSON.stringify((await asked()).at(-1)).includes('which is marked already'), true, 'the model is told what is there');
		await ok.click();
		await editor.until('next to what was there', async () => marks().length === 2 && await algorithms.locator('.core-region').count() === 2, soon);
		await picture('5-recommended-added');

		scripts['Recommend the important code'] = [
			[{ tool: 'read_file', input: { path: 'data.py' } }],
			[{ tool: 'recommend_code', input: { places: [{ place: 'data.py:1', title: 'Cleaning', reason: 'The texts go through it' }] } }],
			[{ text: 'Done' }],
		];
		await recommend.click();
		await list.first().waitFor();
		await page.keyboard.press('Escape');
		await sleep(500);
		check(marks().length, 2, 'nothing is added without a choice');
		for (let left = 1; left >= 0; left--) {
			await algorithms.locator('.core-region .star').first().click();
			await editor.until('taken out', async () => marks().length === left, soon);
		}
		await goTo('editor');
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
	},
	async 'add and exclude important code in the editor'() {
		const bar = page.locator('.core-marks-bar');
		const marks = () => JSON.parse(read('.nazar/view/algorithm.json')!).marks.map((mark: { path: string; startLine: number; endLine: number }) => `${mark.path} ${mark.startLine}-${mark.endLine}`);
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
		await goTo('algorithm');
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
		const orders = () => JSON.parse(read('.nazar/view/algorithm.json')!).marks.map((mark: { order?: number }) => mark.order);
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
		for (let i = 0; i < 5; i++) {
			await page.keyboard.press('Alt+KeyQ');
		}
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
		await page.keyboard.press('Alt+KeyQ');
		await page.keyboard.press('Alt+KeyQ');
		await page.locator('.core-marks-bar').getByRole('button', { name: 'Close' }).click();
		await editor.until('the highlighting is off', async () => await page.locator('.core-marks-bar, .core-view-mark-shown').count() === 0, soon);
	},
	async 'the AI view shows decisions and their reasons'() {
		await page.keyboard.press('Alt+KeyQ');
		await page.keyboard.press('Alt+KeyQ');
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('nothing yet', async () => (await ai.locator('.core-view-message').innerText()).startsWith('No decisions about this project yet'), soon);
		await send('Find the cause');
		const blocks = (kind: string) => ai.locator(`.ai-view-block.${kind} .ai-view-text`).allInnerTexts();
		await editor.until('what was done for it', async () => await ai.locator('.decision .ai-view-link').allInnerTexts().then(String) === 'train.py:5', 2 * soon);
		check([await blocks('decision'), (await blocks('reason')).length], [['The cause is the learning rate, not the attention', 'Halve the warmup'], 3], 'in the order they were made, each reason once');
		check(await ai.locator('.ai-view-graph g').count(), 5, 'an arrow from each reason to each of its decisions');
		await ai.locator('.ai-view-block.decision').last().locator('.ai-view-text').click();
		check([await ai.locator('g.is-related').count(), await ai.locator('.reason.is-related').count()], [2, 2], 'its reasons stand out');
		await editor.until('with the change it made', async () => (await ai.locator('.waiting-section .count').innerText()) === '1 AI change' && (await code(ai.locator('.waiting-section .core-region'))).includes('warmup = 50'), soon);
		await picture('10-ai-view');
		check(git('status', '--porcelain', '-uall').includes('view/ai'), false, 'not offered to git');
		await ai.locator('.ai-view-request-head').click();
		await editor.until('folded', async () => await ai.locator('.ai-view-block').count() === 0, soon);
		await page.keyboard.press('Enter');
		await editor.until('and unfolded with the keyboard', async () => await ai.locator('.ai-view-block').count() === 5, soon);
		await ai.locator('.decision .ai-view-link').click();
		await editor.until('the changed line', async () => (await page.locator('.tab.active').innerText()).includes('train.py') && (await page.locator('.statusbar').innerText()).includes('Ln 5,'), soon);
	},
	async 'the comparison view shows the rules with their code'() {
		write('.nazar/rules.md', '<!-- not a rule -->\n# Training\n\n- Experiments can be repeated\n- The warmup has 100 steps\n\n# Answers\n\n- Answer in Korean\n');
		await page.keyboard.press('Alt+KeyQ');
		await comparison.or(core).waitFor();
		await goTo('comparison');
		const cards = comparison.locator('.comparison-card');
		await editor.until('the rules', async () => JSON.stringify(await comparison.locator('.comparison-text').allInnerTexts()) === JSON.stringify(['Experiments can be repeated', 'The warmup has 100 steps', 'Answer in Korean']), 2 * soon);
		const [att, act, warmup] = [lineOf('model.py', 'att = (q @'), lineOf('model.py', 'self.act = '), lineOf('train.py', 'warmup = ')];
		const kept = (title: string, places: string) => ({ title, verdict: 'kept', reason: '', places });
		scripts['Check these rules'] = [
			[
				{ tool: 'report_rule', input: { rule: 2, blocks: [{ title: 'Too early', verdict: 'kept', reason: '', places: 'train.py:1' }] } },
				{ tool: 'read_file', input: { path: 'model.py' } },
				{ tool: 'read_file', input: { path: 'train.py' } },
			],
			[
				{ tool: 'report_rule', input: { rule: 1, blocks: [kept('The attention is computed the same way', `model.py:${att}-${att + 1}`), { title: 'The activation is fixed', verdict: 'kept', reason: '', places: `model.py:${act}\ntrain.py:1` }] } },
				{ tool: 'report_rule', input: { rule: 2, blocks: [{ title: 'warmup is 100', verdict: 'broken', reason: 'It is 50 here', places: `train.py:${warmup}` }] } },
				{ tool: 'report_rule', input: { rule: 3, blocks: [] } },
			],
			[{ text: 'Done' }],
		];
		await comparison.getByRole('button', { name: 'Have the AI find the code' }).click();
		const blocks = comparison.locator('.comparison-block');
		const states = async () => (await blocks.locator('.state').allInnerTexts()).map(text => text.trim()).join();
		await editor.until('each block with its state', async () => await states() === 'Kept,Kept,Broken' && await comparison.getByRole('button', { name: 'Have the AI find the code' }).isEnabled(), 2 * soon);
		await editor.until('the code of each', async () => await comparison.locator('.comparison-slot .core-region').count() === 4, soon);
		check(await code(blocks.nth(2)), [read('train.py')!.split('\n')[warmup - 1].trim()], 'only the lines that matter');
		check([await cards.count(), await comparison.locator('.comparison-row .text').innerText()], [2, 'Answer in Korean'], 'a rule without code is at the end');
		check(JSON.parse(read('.nazar/view/comparison.json')!).rules.length, 3, 'kept in the project');
		await picture('11-comparison');

		await blocks.nth(2).locator('.view-lines:not(.line-delete) .view-line').click();
		await page.keyboard.press('End');
		await page.keyboard.type('0');
		await editor.until('changed code needs a check', async () => await states() === 'Kept,Kept,Needs a check', soon);
		await page.keyboard.press('Control+KeyZ');
		await editor.until('and none when it is as before', async () => await states() === 'Kept,Kept,Broken', soon);

		await blocks.nth(1).getByRole('button', { name: 'Take this code out' }).last().click();
		await editor.until('one piece of code less', async () => await comparison.locator('.comparison-slot .core-region').count() === 3, soon);
		await comparison.locator('.comparison-row').getByRole('button', { name: 'Link code to this rule' }).click();
		await page.locator('.quick-input-widget input[type=text]').fill('get_lr');
		await page.locator('.quick-input-list .monaco-list-row', { hasText: 'get_lr' }).first().waitFor();
		await page.keyboard.press('Enter');
		await editor.until('linked by hand', async () => await cards.count() === 3 && await states() === 'Kept,Kept,Broken,Needs a check', soon);
		await picture('12-linked');
		await comparison.getByRole('button', { name: /^Go to the next block: Broken/ }).click();
		check(await blocks.nth(2).evaluate(node => node === node.ownerDocument.activeElement), true, 'goes to what is broken');

		write('.nazar/rules.md', read('.nazar/rules.md')!.replace('- Experiments', '- Scores are divided by $\\sqrt{d_k}$, not \\(d_k\\), and cost $5\n- Experiments'));
		await editor.until('formulas in a rule', async () => await comparison.locator('.comparison-text .katex').count() === 2 && await comparison.locator('.comparison-text .katex svg').count() === 1, soon);
		check((await comparison.locator('.comparison-text').first().innerText()).endsWith('cost $5'), true, 'but none of a price');
		await picture('13-formulas');
		write('.nazar/rules.md', read('.nazar/rules.md')!.replace(/- Scores.*\n/, ''));
		await editor.until('without that rule', async () => await comparison.locator('.katex').count() === 0, soon);

		// By itself: only what changed.
		scripts['Check these rules'] = [
			[{ tool: 'read_file', input: { path: 'train.py' } }],
			[{ tool: 'report_rule', input: { rule: 1, blocks: [kept('It is about get_lr', `train.py:${lineOf('train.py', 'def get_lr')}-${lineOf('train.py', 'def get_lr') + 1}`)] } }],
			[{ text: 'Done' }],
		];
		await comparison.getByRole('button', { name: 'Check rules and blocks again by itself' }).click();
		await editor.until('checked by itself', async () => await states() === 'Kept,Kept,Broken,Kept', 2 * soon + 10_000);
		await comparison.getByRole('button', { name: 'Check rules and blocks again by itself' }).click();
		await goTo('editor');
		await page.locator('.part.editor .monaco-editor').first().waitFor();
	},
	async 'what a command does waits in all views'() {
		write('utils/__init__.py', '');
		// Python is not on every server, and the shell of Windows is another one.
		const isShell = isRemote || process.platform !== 'win32';
		write(isShell ? 'change.sh' : 'change.py', isShell ? `sed -i 's/return 0/return 1/' data.py
sed -i 's/return model/return None/' train.py
rm utils/text/clean.py utils/__init__.py
printf 'class Sampler:\\n    def draw(self):\\n        return 1\\n' > sampler.py
` : `import os
for name, old, new in [('data.py', 'return 0', 'return 1'), ('train.py', 'return model', 'return None')]:
    text = open(name).read()
    open(name, 'w').write(text.replace(old, new))
os.remove('utils/text/clean.py')
os.remove('utils/__init__.py')
open('sampler.py', 'w').write('class Sampler:\\n    def draw(self):\\n        return 1\\n')
`);
		await goTo('editor');
		const chat = await chatOf(page);
		await chat.locator('.select.mode select').selectOption('auto');
		scripts['Run the change'] = [[{ tool: 'run_command', input: { command: isShell ? 'sh change.sh' : 'python change.py' } }], [{ text: 'Ran.' }]];
		await send('Run the change');
		const listed = async () => (await chat.locator('.command-changes .pending-file').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim()).sort();
		await editor.until('the files below the command', async () => (await listed()).length === 5, 2 * soon);
		check(await listed(), ['data.py', 'sampler.py new', 'train.py', 'utils/__init__.py deleted', 'utils/text/clean.py deleted'], 'each with what happened');
		await chat.locator('.select.mode select').selectOption('edit');
		await picture('14-command');

		await chat.locator('.command-changes .pending-file', { hasText: 'clean.py' }).click();
		await page.locator('.tab.active', { hasText: 'clean.py (Deleted)' }).waitFor();
		const removed = page.locator('.part.editor .ai-review-removed-lines');
		await editor.until('the editor shows what was in it', async () => (await removed.innerText()).includes('strip'), soon);
		await picture('15-deleted-editor');

		/** What the blocks of a view say about files that are new or deleted. */
		const kinds = async (view: Locator) => (await view.locator('.core-region:has(.tag.ai), .core-region:has(.tag.own)').evaluateAll(regions => regions.map(region => `${region.querySelector('.place')!.textContent!.split(' ')[0]}: ${region.querySelector('.tag.ai, .tag.own')!.textContent}`))).filter(text => /clean|__init__|sampler|data/.test(text)).sort();
		const expected = ['__init__.py: Deleted file', 'clean.py: Deleted file', 'data.py: AI change', 'sampler.py: AI change'];
		for (const [name, view] of [['structure', core], ['algorithm', algorithms], ['AI', ai], ['comparison', comparison]] as const) {
			await goTo(name);
			await view.waitFor();
			if (name === 'structure') {
				await button('Unfold All').click();
				await fit();
			}
			await editor.until(`all in the ${name} view`, async () => JSON.stringify(await kinds(view)) === JSON.stringify(expected), 2 * soon).catch(async error => {
				console.error(await kinds(view));
				throw error;
			});
			await picture(`16-${name}`);
		}

		const empty = comparison.locator('.waiting-section .core-region', { hasText: '__init__.py' });
		await empty.getByRole('button', { name: 'Accept' }).click();
		await editor.until('an empty file is decided about, too', async () => await empty.count() === 0, soon);
		check(read('utils/__init__.py'), undefined, 'and stays deleted');
		const clean = comparison.locator('.waiting-section .core-region', { hasText: 'clean.py' });
		await clean.locator('.ai-review-hunk-buttons button', { hasText: 'Reject' }).click();
		await editor.until('the deleted file is back', async () => read('utils/text/clean.py') === files['utils/text/clean.py'] && await clean.count() === 0, soon);
		await comparison.locator('.waiting-section').getByRole('button', { name: 'Reject All' }).click();
		await editor.until('nothing waits', async () => !await comparison.locator('.waiting-section').isVisible(), soon);
		check([read('sampler.py'), read('data.py')!.includes('return 1'), read('train.py')!.includes('return None')], [undefined, false, false], 'all as before');
		await goTo('editor');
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
		await editor.until('and the AI view', async () => Math.abs(await width('.ai-view') - await width('.part.editor')) < 4, soon);
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('and the comparison view', async () => Math.abs(await width('.comparison-view') - await width('.part.editor')) < 4, soon);
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('all are back', async () => await page.locator('.editor-group-container:visible').count() === 2 && await width('.editor-group-container') > 100, soon);
	},
	async 'the files belong to the editor view'() {
		const tabs = page.locator('.part.editor .tab');
		const isFull = async () => await page.locator('.part.sidebar, .part.activitybar').filter({ visible: true }).count() === 0 && await tabs.count() === 0;
		const isEditorView = async () => await page.locator('.part.activitybar').isVisible() && await page.locator('.part.sidebar').isVisible() && await tabs.count() > 0 && !(await tabs.allInnerTexts()).join().includes('View');
		await editor.until('files, activity bar and tabs', isEditorView, soon);
		for (const view of ['structure', 'algorithm', 'AI', 'comparison']) {
			await goTo(view);
			await editor.until(`none in the ${view} view`, isFull, soon);
		}
		await page.keyboard.press('Control+Shift+KeyF');
		await editor.until('the search is in the editor view', async () => await isEditorView() && await page.locator('.search-view').isVisible(), soon);
		await page.keyboard.press('Control+Shift+KeyE');
		await goTo('structure');
		await editor.until('again without', isFull, soon);
		await fit();
		await container('model.py').locator('> .core-container-header').hover();
		await button('Open model.py in the editor view').click();
		await editor.until('opened code is in the editor view', isEditorView, soon);
		await runCommand(page, 'Go Back');
		await editor.until('and back', isFull, soon);
		await page.keyboard.press('Control+KeyB');
		await editor.until('the side bar is in the editor view', isEditorView, soon);
		await page.keyboard.press('Control+KeyB');
		await editor.until('closed by hand', async () => !await page.locator('.part.sidebar').isVisible(), soon);
		await goTo('structure');
		await editor.until('full', isFull, soon);
		await goTo('editor');
		await editor.until('it stays closed', async () => await tabs.count() > 0 && await page.locator('.part.activitybar').isVisible() && !await page.locator('.part.sidebar').isVisible(), soon);
		await page.keyboard.press('Control+KeyB');
		await editor.until('open again', isEditorView, soon);
	},
	async 'one project at a time'() {
		// A repository that was cloned into the folder
		const cloned = projectFolder(`${root}/nanotron`, isRemote ? ssh : undefined);
		write('nanotron/net.py', 'class Net:\n    def forward(self, x):\n        return x\n');
		cloned.git('init', '-q');
		cloned.git('add', '.');
		cloned.git('commit', '-q', '-m', 'Start');
		await goTo('structure');
		const files = async () => {
			await fit();
			return (await core.locator('.core-container-header .name').allInnerTexts()).filter(name => name !== 'scratch.py').sort().join();
		};
		const own = 'data.py,model.py,train.py,utils/text';
		const project = (view: Locator) => view.locator('.core-view-project .project');
		const choose = async (view: Locator, name: RegExp) => {
			await project(view).click();
			await page.locator('.quick-input-list .monaco-list-row').filter({ has: page.locator('.label-name', { hasText: name }) }).click();
		};
		check(await project(core).innerText(), 'mini gpt', 'the project of the folder');
		await button('Fold All').click();
		await sleep(2000);
		check(await files(), own, 'without the repository inside of it');
		await project(core).click();
		await page.locator('.quick-input-list .monaco-list-row', { hasText: 'nanotron' }).waitFor();
		await picture('14-projects');
		await page.keyboard.press('Escape');
		await choose(core, /^nanotron$/);
		await editor.until('only the other project', async () => await files() === 'net.py' && await project(core).innerText() === 'nanotron', soon);
		await picture('15-other-project');
		for (const [name, view] of [['algorithm', algorithms], ['AI', ai], ['comparison', comparison]] as const) {
			await goTo(name);
			await project(view).waitFor();
			check(await project(view).innerText(), 'nanotron', `also in the ${name} view`);
			check(await view.locator('.core-region').count(), 0, 'without code of the first');
		}
		await goTo('algorithm');
		cloned.write('README.md', 'Its net is the identity');
		scripts['Recommend the important code'] = [
			[{ tool: 'read_file', input: { path: 'model.py' } }, { tool: 'read_file', input: { path: 'nanotron/net.py' } }],
			[{ tool: 'recommend_code', input: { places: [{ place: 'nanotron/net.py:2-3', title: 'Identity', reason: 'It is the net' }] } }],
			[{ text: 'Done' }],
		];
		await algorithms.locator('.core-view-message').getByRole('button', { name: 'Have the AI read the documents' }).click();
		await page.locator('.quick-input-list .monaco-list-row', { hasText: 'It is the net' }).waitFor();
		const asked = (await (await fetch(`${mock.url}/log/claude`)).json()).filter((request: object) => JSON.stringify(request).includes('Recommend the important code')).slice(-2).map((request: object) => JSON.stringify(request));
		check([asked[0].includes('Its net is the identity'), asked[0].includes('Its method is the scaled attention'), asked[0].includes('CausalSelfAttention'), asked[1].includes('model.py is not in the current project')], [true, false, false, true], 'the recommendation is about it alone');
		await page.keyboard.press('Escape');
		await goTo('comparison');
		await choose(comparison, /^mini gpt \(Everything\)$/);
		await comparison.locator('.comparison-slot .core-region').first().waitFor();
		await goTo('structure');
		await editor.until('everything', async () => /data\.py,model\.py,nanotron.*,train\.py/.test(await files()), soon);
		await choose(core, /^mini gpt$/);
		await editor.until('the first project again', async () => !(await files()).includes('nanotron') && (await files()).includes('model.py'), soon);
	},
	async 'a message that waits comes back when the user leaves the conversation'() {
		scripts['Think for long'] = [[{ text: 'Thinking.' }, { wait: 5000 }]];
		const chat = await chatOf(page);
		await send('Think for long');
		await chat.getByText('Thinking.').waitFor();
		await send('And then this');
		await editor.until('it waits', async () => await chat.locator('.composer textarea').inputValue() === '' && (await chat.locator('#app').innerText()).includes('And then this'), soon);
		await runCommand(page, 'AI Assist: New Chat');
		await editor.until('it is in the input', async () => await chat.locator('.composer textarea').inputValue() === 'And then this', soon);
		await chat.locator('.composer textarea').fill('');
	},
	async 'who reads the start of an answer stays there while the rest is written'() {
		const paragraphs = (name: string) => Array.from({ length: 30 }, (_, index) => `${name} paragraph ${index}.\n\n`).join('');
		scripts['Tell me more'] = [[{ text: paragraphs('First') }, { wait: 2000 }, { text: paragraphs('Second') }, { wait: 1000 }]];
		await runCommand(page, 'AI Assist: New Chat');
		const chat = await chatOf(page);
		await chat.locator('.empty').waitFor();
		await send('Tell me more');
		await chat.getByText('First paragraph 29.').waitFor();
		const messages = chat.locator('.messages');
		const selected = () => messages.evaluate(() => String(getSelection()));
		await messages.evaluate(node => {
			node.scrollTop = 10;
			getSelection()!.selectAllChildren([...node.querySelectorAll('p')].find(({ textContent }) => textContent === 'First paragraph 2.')!);
		});
		await chat.getByText('Second paragraph 29.').waitFor({ state: 'attached' });
		check([await selected(), await messages.evaluate(node => node.scrollTop)], ['First paragraph 2.', 10], 'while it is written');
		await editor.until('it is done', async () => await chat.locator('.messages.busy').count() === 0, soon);
		check([await selected(), await messages.evaluate(node => node.scrollTop)], ['First paragraph 2.', 10], 'when it is done');
	},
	async 'AI Assist reads the project and what the user names'() {
		const look = [{ tool: 'read_file', input: { path: 'nanotron/net.py' } }, { tool: 'search', input: { query: 'class' } }, { tool: 'list_files', input: {} }, { tool: 'find_symbols', input: { query: 'Net' } }];
		scripts['Look around'] = [look, [{ tool: 'run_command', input: { command: 'cat nanotron/net.py' } }], [{ text: 'Seen.' }]];
		scripts['Where are you'] = [[{ tool: 'run_command', input: { command: 'git ls-files net.py' } }], [{ text: 'Here.' }]];
		scripts['Do it like'] = [look, [{ text: 'Seen it all.' }]];
		const chat = await chatOf(page);
		const project = chat.locator('.project');
		/** Which results of the last answer have code or files of the other project, and the description of the workspace. */
		const seen = async () => {
			const { messages } = (await (await fetch(`${mock.url}/log/claude`)).json()).at(-1);
			return messages.slice(-2 - 2 * look.length).flatMap(({ content }: { content: string | { type: string; content: unknown }[] }) => Array.isArray(content) ? content : [])
				.filter(({ type }: { type: string }) => type === 'tool_result').slice(0, look.length).map(({ content }: { content: unknown }) => /net\.py[:\n"\\]|class Net|Net .*net\.py/.test(JSON.stringify(content).replace('nanotron/net.py is not in', '')));
		};
		await runCommand(page, 'AI Assist: New Chat');
		await editor.until('the project is there', async () => await project.innerText() === 'Project: mini gpt', soon);
		await chat.locator('.select.mode select').selectOption('auto');
		await send('Look around');
		await chat.locator('.step.waiting', { hasText: 'It names another project: nanotron' }).waitFor();
		check(await seen(), [false, false, false, false], 'nothing of the other project');
		await picture('16-command-asks');
		await chat.locator('.question').getByRole('button', { name: 'Skip' }).click();
		await chat.getByText('Seen.', { exact: true }).waitFor();
		await send('Do it like nanotron');
		await chat.getByText('Seen it all.').waitFor();
		check(await seen(), [true, true, true, true], 'all of it once it is named');
		check((await project.innerText()).replace(/\s+/g, ' ').trim(), 'Project: mini gpt+ nanotron', 'which the panel says');
		await picture('17-named');
		await runCommand(page, 'AI Assist: New Chat');
		await editor.until('until the chat ends', async () => await project.innerText() === 'Project: mini gpt', soon);
		const pick = async (name: RegExp) => {
			await project.click();
			await page.locator('.quick-input-list .monaco-list-row').filter({ has: page.locator('.label-name', { hasText: name }) }).click();
		};
		await pick(/^nanotron$/);
		await editor.until('the other project', async () => await project.innerText() === 'Project: nanotron', soon);
		await send('Where are you');
		await chat.getByText('Here.', { exact: true }).waitFor();
		const { messages } = (await (await fetch(`${mock.url}/log/claude`)).json()).at(-1);
		check(JSON.stringify(messages.at(-1).content).includes('net.py'), true, 'commands run in the folder of the project');
		await pick(/^mini gpt$/);
		await editor.until('the first project again', async () => await project.innerText() === 'Project: mini gpt', soon);
		await chat.locator('.select.mode select').selectOption('edit');
		await goTo('editor');
	},
	async 'open blocks stay open over a restart'() {
		await page.keyboard.press('Alt+KeyQ');
		await core.waitFor();
		const headers = async () => (await core.locator('.core-container-header .name').allInnerTexts()).sort();
		await button('Fold All').click();
		await editor.until('all are closed', async () => await core.locator('.core-container.is-open').count() === 0, soon);
		const closed = await headers();
		await button('Unfold utils/text').click();
		await editor.until('one is open', async () => (await headers()).length > closed.length, soon);
		const opened = await headers();
		const typed = async () => (await chatOf(page)).locator('.composer').evaluate(composer => [composer.querySelector('textarea')!.value, [...composer.querySelectorAll('.chip')].map(({ textContent }) => textContent)]);
		await (await chatOf(page)).locator('.composer textarea').pressSequentially('Not sent yet, see @train');
		await (await chatOf(page)).locator('.suggestion').first().click();
		await sleep(1500);
		const draft = await typed();
		await runCommand(page, 'Developer: Reload Window');
		await editor.until('the window is new', async () => await page.locator('.core-container.is-open').count() === 0, 4 * soon);
		await editor.until('the same ones are open', async () => JSON.stringify(await headers()) === JSON.stringify(opened), 60_000);
		await picture('restarted');
		check(draft, ['Not sent yet, see @train.py ', ['train.py×']], 'what was not sent');
		await editor.until('which is there again', async () => JSON.stringify(await typed()) === JSON.stringify(draft), 60_000);
		await (await chatOf(page)).locator('.composer textarea').fill('');
		await (await chatOf(page)).locator('.chip .remove').click();
		const visible = (part: string) => page.locator(`.part.${part}`).isVisible();
		check([await visible('sidebar'), await visible('activitybar'), await page.locator('.part.editor .tab').count()], [false, false, 0], 'still without the files');
		await goTo('editor');
		await editor.until('which come back', async () => await visible('sidebar') && await visible('activitybar') && await page.locator('.part.editor .tab').count() > 0, soon);
		await picture('restarted-editor');
	},
	async 'after a restart the blocks are placed for the code that arrives late'() {
		write('data.py', read('data.py')!.replace(/^class (\w+).*$/gm, '$&\n    late = 1\n    later = 2'));
		await goTo('structure');
		await button('Unfold All').click();
		await fit();
		const regions = () => core.locator('.core-region').count();
		const inData = [...read('data.py')!.matchAll(/^class (\w+)/gm)].map(([, name]) => name);
		const isComplete = async () => (await Promise.all(inData.map(name => block(name).locator('.core-region').count()))).every(count => count > 0);
		await editor.until('the changes are there', async () => await regions() > 1 && await isComplete(), soon);
		await runCommand(page, 'Developer: Reload Window');
		await editor.until('the window is new', async () => await page.locator('.core-region').count() === 0, 4 * soon);
		await editor.until('the changes are there again', async () => await regions() > 1 && await isComplete(), 60_000);
		await sleep(3000);
		// Those far outside of the window are not there.
		const places = async () => new Map(await core.locator('.core-container').evaluateAll(containers => containers.map((container): [string, string] => [container.getAttribute('aria-label')!, `${(container as HTMLElement).style.left} ${(container as HTMLElement).style.top}`])));
		const first = await places();
		check(await core.locator('.core-view-scroller').evaluate(scroller => scroller.scrollTop), 0, 'from the top');
		await picture('restarted-with-changes');
		await button('Fill the Window Anew').click();
		await sleep(1000);
		const anew = await places();
		check([...first].filter(([name]) => anew.has(name)), [...anew].filter(([name]) => first.has(name)), 'where they would be anew');
	},
};

let failed = false;
for (const [name, step] of Object.entries(steps)) {
	console.log(name);
	try {
		await step();
	} catch (error) {
		console.error(error);
		console.error('In view:', (await core.locator('.core-container-header .name, .core-block-header .name').allInnerTexts()).join(', '));
		await picture('failed');
		failed = true;
		break;
	}
}
await editor.close(true);
mock.close();
console.log(failed ? 'Structure view and algorithm view: FAILED' : 'Structure view and algorithm view: passed');
process.exit(failed ? 1 : 0);
