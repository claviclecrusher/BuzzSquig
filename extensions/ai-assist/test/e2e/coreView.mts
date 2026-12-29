/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the core view (src/vs/workbench/contrib/coreView), used with keys and clicks. The model is the
// mock of mock.mjs.
//
//   node extensions/ai-assist/test/e2e/coreView.mts --app <editor executable> --out <empty folder for logs and screenshots>
//
// Playwright has to be resolvable (NODE_PATH works).

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Frame, Locator } from 'playwright-core';
import { Editor, sleep } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';

const { values: options } = parseArgs({ options: { app: { type: 'string' }, out: { type: 'string' } } });
const out = path.resolve(options.out!);
const root = path.join(out, 'mini gpt');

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
	'data.py': `class Dataset:
	def __len__(self):
		return 0


class TextDataset(Dataset):
	def __len__(self):
		return 1
`,
};

const files = Object.fromEntries(Object.entries(sources).map(([name, text]) => [name, text.replace(/\t/g, '    ')]));
fs.mkdirSync(path.join(root), { recursive: true });
for (const [name, text] of Object.entries(files)) {
	fs.writeFileSync(path.join(root, name), text);
}
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root });
git('init', '-q');
git('add', '.');
git('commit', '-q', '-m', 'Start');
const read = (name: string) => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : undefined;
const lineOf = (name: string, text: string) => read(name)!.split('\n').findIndex(line => line.includes(text)) + 1;

const attention = lineOf('model.py', 'att = (q @');
const mock = await startMockServer({
	claude: {
		'Try SiLU': [
			[
				{ tool: 'propose_edit', input: { path: 'model.py', find: 'self.act = nn.GELU()', replace: 'self.act = nn.SiLU()' } },
				{ tool: 'propose_edit', input: { path: 'train.py', find: 'warmup = 100', replace: 'warmup = 200' } },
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

const editor = await Editor.open('core', { app: options.app!, out, folder: pathToFileURL(root).toString(), settings: { 'git.openRepositoryInParentFolders': 'never' }, env: { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'mock-key' } });
const { page } = editor;
page.setDefaultTimeout(10_000);
await editor.until('files of the folder', async () => await page.locator('.explorer-folders-view .monaco-list-row').count() > 0);
const core = page.locator('.core-view');
const block = (name: string) => core.locator('.core-block').filter({ has: page.locator('.core-block-header .name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
const names = async () => (await core.locator('.core-block-header .name').allInnerTexts()).sort();
const picture = (name: string) => page.screenshot({ path: path.join(out, `${name}.png`) });

function check(actual: unknown, expected: unknown, what: string): void {
	const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (a !== b) {
		throw new Error(`${what}\n    is        ${a}\n    should be ${b}`);
	}
	console.log(`  ${what}`);
}

const shows = (expected: string[]) => editor.until(`blocks: ${expected.join(', ')}`, async () => JSON.stringify(await names()) === JSON.stringify([...expected].sort()), 10_000);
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
	async 'switch to the core view and back'() {
		await open('model.py', lineOf('model.py', 'class Block'));
		await page.locator('.editor-actions .codicon-core-view-icon').click();
		await shows(everything);
		await picture('1-start');
		await page.keyboard.press('Alt+KeyQ');
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
		await editor.until('the cursor is where it was', async () => (await page.locator('.statusbar').innerText()).includes(`Ln ${lineOf('model.py', 'class Block')}`), 5000);
		await page.keyboard.press('Alt+KeyQ');
		await shows(everything);
	},
	async 'fold and unfold'() {
		await block('Block').locator('button', { hasText: 'Fold' }).click();
		await shows(['LayerNorm', 'Block', 'GPT']);
		await block('Block').locator('button', { hasText: 'Show 2 more' }).click();
		await shows(everything);
		await core.getByRole('button', { name: 'Show the whole project' }).click();
		await shows([...everything, 'Dataset', 'TextDataset', 'train.py']);
		await picture('2-all');
		await core.getByRole('button', { name: 'Fold: only' }).click();
		await shows(['GPT', 'Block', 'Dataset', 'TextDataset', 'CausalSelfAttention']);
		await block('GPT').locator('button', { hasText: 'Fold' }).click();
		await shows(['GPT', 'Dataset', 'TextDataset']);
	},
	async 'mark code by hand'() {
		await page.keyboard.press('Alt+KeyQ');
		await open('model.py', attention);
		await page.keyboard.press('Home');
		await page.keyboard.press('Shift+ArrowDown');
		await page.keyboard.press('Shift+End');
		await command('Mark as Important Code');
		await editor.until('the mark is saved', async () => JSON.parse(read('.agent/core.json')!).marks[0].endLine === attention + 1, 5000);
		await editor.until('and shown in the editor', async () => await page.locator('.core-view-mark-line').count() === 2, 5000);
		await page.keyboard.press('Alt+KeyQ');
		await shows(['GPT', 'Dataset', 'TextDataset', 'CausalSelfAttention']);
		check(await core.locator('.core-button.dots').count(), 1, 'the class between is left out');
		const region = block('CausalSelfAttention').locator('.core-region.is-important');
		await editor.until('only the marked lines are shown', async () => (await code(region)).length === 2, 5000);
		await picture('3-marked');
		await core.locator('.core-button.dots').click();
		await shows(['GPT', 'Dataset', 'TextDataset', 'Block', 'CausalSelfAttention']);
	},
	async 'edit in a block'() {
		const region = block('CausalSelfAttention').locator('.core-region.is-important');
		await region.locator('.view-line').last().click();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('att = att + 1');
		await page.keyboard.press('Escape');
		await editor.until('the block grows with the code', async () => (await code(region)).join('|').includes('att = att + 1'), 5000);
		check(await region.evaluate(node => node.classList.contains('is-dirty')), true, 'it is shown as not saved');
		await page.keyboard.press('Control+KeyS');
		await editor.until('saved', async () => read('model.py')!.includes('att.softmax(dim=-1)\n        att = att + 1\n'), 5000);
		await editor.until('the mark moved along', async () => JSON.parse(read('.agent/core.json')!).marks[0].endLine === attention + 2, 5000);
		await editor.until('it counts as uncommitted', async () => await region.locator('.tag.own').count() === 1, 15_000);
		await picture('4-edited');
	},
	async 'review AI changes'() {
		await page.keyboard.press('Control+Alt+KeyI');
		await editor.until('chat panel', async () => !!await chat());
		await send('Try SiLU');
		await editor.until('two AI changes', async () => (await core.locator('.review .count').innerText()) === '2 AI changes', 20_000);
		await block('MLP').waitFor();
		await block('train.py').waitFor();
		await picture('5-ai-changes');
		check(await core.locator('.ai-review-bar').count(), 0, 'no bar in the blocks');
		await block('MLP').locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).click();
		await editor.until('an accepted change disappears', async () => await block('MLP').count() === 0, 10_000);
		check(read('model.py')!.includes('nn.SiLU()'), true, 'and stays in the file');
		await core.getByRole('button', { name: 'Next AI Change' }).click();
		await sleep(500);
		await page.keyboard.press('Alt+KeyN');
		await editor.until('a rejected change disappears', async () => await block('train.py').count() === 0, 10_000);
		await editor.until('and is undone', async () => read('train.py') === files['train.py'], 5000);
		await sleep(1500);
		check(await block('MLP').count(), 0, 'the accepted change does not come back as an uncommitted one');
		check(await block('CausalSelfAttention').count(), 1, 'important code stays');
	},
	async 'let the AI mark code'() {
		await send('Mark the important code');
		const question = (await chat()).locator('.question');
		await question.getByRole('button', { name: 'Mark', exact: true }).click();
		await editor.until('the second place is asked for', async () => (await (await chat()).locator('.step.waiting').innerText()).includes('Imports'), 10_000);
		await question.getByRole('button', { name: 'Skip' }).click();
		await editor.until('only the first is marked', async () => JSON.stringify(JSON.parse(read('.agent/core.json')!).marks.map((mark: { note?: string }) => mark.note)) === '["Attention score"]', 5000);
		await block('CausalSelfAttention').locator('.core-region-header .note', { hasText: 'Attention score' }).waitFor();
	},
	async 'the own changes go with the commit'() {
		await editor.until('uncommitted', async () => await core.locator('.tag.own').count() > 0, 5000);
		git('commit', '-q', '-a', '-m', 'Next');
		await editor.until('committed', async () => await core.locator('.tag.own').count() === 0, 20_000);
	},
	async 'open code and unmark it'() {
		await block('CausalSelfAttention').locator('.star').click();
		await editor.until('nothing is marked', async () => JSON.parse(read('.agent/core.json')!).marks.length === 0, 5000);
		await block('GPT').locator('.core-block-header .name').click();
		await page.locator('.tab.active', { hasText: 'model.py' }).waitFor();
		await editor.until('at the class', async () => (await page.locator('.statusbar').innerText()).includes(`Ln ${lineOf('model.py', 'class GPT')}`), 5000);
	},
	async 'takes the place of all editor groups'() {
		await page.keyboard.press('Control+Backslash');
		await editor.until('two groups', async () => await page.locator('.editor-group-container:visible').count() === 2, 5000);
		await page.keyboard.press('Alt+KeyQ');
		await core.waitFor();
		const width = async (selector: string) => (await page.locator(selector).first().boundingBox())!.width;
		await editor.until('the whole area', async () => Math.abs(await width('.core-view') - await width('.part.editor')) < 4, 5000);
		await page.keyboard.press('Alt+KeyQ');
		await editor.until('both are back', async () => await page.locator('.editor-group-container:visible').count() === 2 && await width('.editor-group-container') > 100, 5000);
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
console.log(failed ? 'Core view: FAILED' : 'Core view: passed');
process.exit(failed ? 1 : 0);
