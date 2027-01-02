/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the tab that compares and merges with the remote (src/vs/workbench/contrib/gitMerge), used with
// clicks, on a folder of this computer or on one of a real SSH server. The model is the mock of mock.mjs.
//
//   node extensions/ai-assist/test/e2e/gitMerge.mts --app <editor executable> --out <empty folder for logs and screenshots>
//       [--server <server .tar.gz> --port <SSH port on 127.0.0.1> --user <user> --key <private key>]
//
// With an SSH server the test writes ~/git-merge-e2e and appends to ~/.profile of the user there: use one made for the test.
// Playwright has to be resolvable (NODE_PATH works).

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Editor, Relay } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';
import { check, projectFolder, runCommand, sshSettings, sshTo } from './shared.mts';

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
const base = isRemote ? `/home/${options.user}/git-merge-e2e` : out.replace(/\\/g, '/');
const root = `${base}/trainer`;

const train = (sched: string, run: string, lr = 'cfg.lr') => `from optim import Cosine, WarmupCosine


def main(cfg, model):
    opt = AdamW(model.parameters(), lr=${lr})
    sched = ${sched}
    ${run}
`;
const lines = {
	base: train('Cosine(opt, total=10_000)', 'train(model, opt, sched)'),
	mine: train('WarmupCosine(opt, warmup=500, total=10_000)', 'train(model, opt, sched)'),
	remote: train('Cosine(opt, total=cfg.max_steps)', 'train(model, opt, sched, clip_norm=1.0)'),
	merged: train('WarmupCosine(opt, warmup=500, total=cfg.max_steps)', 'train(model, opt, sched, clip_norm=1.0)'),
};
const sweep = (name: string) => `from metrics import ${name}\n\n\ndef sweep(model, loader):\n    return ${name}(model, loader)\n`;
const metrics = (name: string) => `def ${name}(model, loader):\n    return sum(model(x) for x in loader)\n`;

const mergeScript = (text: string) => [
	[{ tool: 'search', input: { query: 'evaluate' } }, { tool: 'read_file', input: { path: 'train.py' } }],
	[{ tool: 'summarize_merge', input: { mine: 'You added a warmup to the learning rate, and wrote sweep.py.', remote: 'The number of steps comes from the config, gradients are clipped, and evaluate() is now called validate().', judgement: 'Both can be kept. Two places need your eye.' } }],
	[
		{ tool: 'propose_merge', input: { conflict: 1, explanation: 'You changed the kind of scheduler, and the remote changed where the number of steps comes from. Both are in the same line.', take: 'text', text, reason: 'The warmup is yours; the steps and the clipping are from the remote.' } },
		{ tool: 'report_break', input: { path: 'train.py', find: 'sched = Cosine', replace: 'x', problem: 'In a conflict.', reason: 'Refused.' } },
		{ tool: 'report_break', input: { path: 'sweep.py', find: 'from metrics import evaluate', replace: 'from metrics import validate', problem: 'sweep.py is new here and imports evaluate(), which the remote renamed to validate().', reason: 'Imports the new name.' } },
		{ tool: 'report_break', input: { path: 'sweep.py', find: '    return evaluate(model, loader)', replace: '    return validate(model, loader)', problem: 'sweep.py is new here and calls evaluate(), which the remote renamed to validate().', reason: 'Calls the new name.' } },
	],
	[{ text: 'Done' }],
];
const mock = await startMockServer({
	claude: {
		'another proposal': [[{ tool: 'propose_merge', input: { conflict: 1, explanation: 'Another look.', take: 'mine', text: '', reason: 'As you asked, only your side.' } }], [{ text: 'Done' }]],
		'my_changes': mergeScript(lines.merged.split('\n').slice(5, 7).map(line => `${line}\n`).join('')),
	},
});

const settings: Record<string, unknown> = { 'git.autofetch': false, 'git.openRepositoryInParentFolders': 'never', 'diffEditor.renderSideBySide': true };
let folder = pathToFileURL(root).toString();
let env: Record<string, string> = { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: mock.url };
const ssh = isRemote ? sshTo(options, out) : undefined;
if (ssh) {
	const relay = new Relay(Number(options.port));
	await relay.start();
	Object.assign(settings, await sshSettings('merge-host', 'merge', { ...options, port: String(relay.port) }, options.server!, out));
	folder = `vscode-remote://ssh-remote+merge-host${encodeURI(root)}`;
	env = {};
	// Requests to the model leave from the server.
	ssh(`echo 'export ANTHROPIC_BASE_URL=${mock.url} ANTHROPIC_API_KEY=mock-key' >> ~/.profile`);
	ssh(`pkill -u "$(id -u)" -f '[.]ssh-e2e/merge/' ; rm -rf '${base}'; mkdir -p '${base}'`);
} else {
	fs.mkdirSync(base, { recursive: true });
}

// --- a project on a remote, where somebody else pushes

const at = (name: string) => projectFolder(name ? `${base}/${name}` : base, ssh);
const [parent, here, other] = ['', 'trainer', 'other'].map(at);
parent.git('init', '-q', '--bare', 'origin.git');
for (const name of ['trainer', 'other']) {
	parent.git('init', '-q', name);
	at(name).git('remote', 'add', 'origin', `${base}/origin.git`);
	at(name).git('config', 'core.autocrlf', 'false');
	// The app makes a merge commit itself.
	at(name).git('config', 'user.name', 'Test');
	at(name).git('config', 'user.email', 'test@example.com');
	// A rebase goes on with what the machine of the test says about that.
	at(name).git('config', 'commit.gpgsign', 'false');
}
const push = (files: Record<string, string>, message: string) => {
	Object.entries(files).forEach(([name, text]) => other.write(name, text));
	other.git('add', '-A');
	other.git('commit', '-q', '-m', message);
	other.git('push', '-q', 'origin', 'HEAD:main');
};
push({ 'train.py': lines.base, 'metrics.py': metrics('evaluate'), 'config.py': 'lr = 0.1\n', 'README.md': '# trainer\n' }, 'Start');
here.git('fetch', '-q');
here.git('checkout', '-q', '-b', 'main', 'origin/main');
push({ 'train.py': lines.remote, 'metrics.py': metrics('validate'), 'config.py': 'lr = 0.1\nmax_steps = 20_000\n' }, 'Clip gradients');
here.write('train.py', lines.mine);
here.write('sweep.py', sweep('evaluate'));

const disk = () => ['train.py', 'sweep.py', 'metrics.py', 'config.py'].map(name => here.read(name));
const atFirst = [lines.mine, sweep('evaluate'), metrics('evaluate'), 'lr = 0.1\n'];
const atLast = [lines.merged, sweep('validate'), metrics('validate'), 'lr = 0.1\nmax_steps = 20_000\n'];

// --- in the editor

const editor = await Editor.open('merge', { app: options.app!, out, folder, settings, env });
const { page } = editor;
page.setDefaultTimeout(30_000);
const tab = page.locator('.git-merge');
const cards = tab.locator('.git-merge-card');
const bar = tab.locator('.git-merge-bar');
const button = (within: typeof tab, name: string) => within.locator('button', { hasText: new RegExp(`^${name}$`) });
const shot = (name: string) => page.screenshot({ path: path.join(out, `${name}.png`) });
const codeOf = async (card: number) => (await cards.nth(card).locator('.git-merge-result .git-merge-code.result .view-lines').innerText()).replace(/\u00a0/g, ' ');
const proposed = () => editor.until('the AI proposed everything', async () => /decided$/.test(await bar.locator('.git-merge-status').innerText()) && await cards.count() === 3 && await tab.locator('.codicon-loading').count() === 0 && await button(cards.first(), 'Accept').isVisible());
let failed = true;
try {
	if (ssh) {
		await editor.connected();
	}
	console.log('A pull that is not possible');
	// Over SSH it takes a while. Before that there is nothing to pull.
	await editor.until('git found the repository', async () => /^\s*main\*/m.test(await page.locator('.part.statusbar').innerText()));
	await runCommand(page, 'Git: Pull');
	const dialog = page.locator('.monaco-dialog-box');
	await dialog.waitFor({ timeout: 60_000 });
	check((await dialog.innerText()).includes('uncommitted changes in files that the remote changed as well'), true, 'the message says why');
	await dialog.locator('.monaco-button', { hasText: 'Compare and Merge' }).click();
	await proposed();
	check(await tab.locator('.git-merge-summary-row').count(), 3, 'a summary of both sides');
	check(await cards.locator('.git-merge-tag').allInnerTexts(), ['Conflict', 'Found by AI', 'Found by AI'], 'one conflict, and two places that would break');
	await editor.until('the merged code is shown', async () => (await codeOf(0)).includes('warmup=500, total=cfg.max_steps'));
	check(await cards.first().locator('.git-merge-side .view-lines').count(), 2, 'both sides are next to each other');
	check(await button(bar, 'Merge').isDisabled(), true, 'no merge before everything is decided');
	check(disk(), atFirst, 'no file changed');
	await shot('1-compare');

	console.log('Decisions');
	await button(cards.first(), 'Ask AI Again…').click();
	await page.locator('.quick-input-widget input[type=text]').fill('only my side');
	await page.keyboard.press('Enter');
	await editor.until('another proposal', async () => (await cards.first().innerText()).includes('As you asked, only your side.'));
	check((await codeOf(0)).includes('total=10_000'), true, 'the code of the new proposal');
	await button(cards.first(), 'Edit').click();
	await cards.first().locator('.git-merge-code.result .monaco-editor.focused').waitFor();
	await page.keyboard.press('Control+A');
	await page.keyboard.press('Delete');
	// The editor indents the second line like the first.
	const [first, second] = lines.merged.split('\n').slice(5, 7);
	await page.keyboard.type(first);
	await page.keyboard.press('Enter');
	await page.keyboard.type(second.trim());
	await editor.until('the own text is in the editor', async () => (await codeOf(0)).includes('clip_norm=1.0'));
	check(await button(bar, 'Merge').isDisabled(), true, 'no merge while an own version is written');
	await page.locator('.explorer-folders-view .monaco-list-row', { hasText: 'README.md' }).dblclick();
	await tab.waitFor({ state: 'hidden' });
	await page.locator('.tabs-container .tab', { hasText: 'Merge origin/main into main' }).click();
	await editor.until('the own text is still there after a look at another tab', async () => (await codeOf(0)).includes('clip_norm=1.0') && await button(cards.first(), 'Use This').isVisible());
	await button(cards.first(), 'Use This').click();
	check(await cards.first().locator('.state').innerText(), 'Your own version', 'an own version');
	await button(bar, 'Accept All').click();
	check(await bar.locator('.git-merge-status').innerText(), '3 of 3 decided', 'everything is decided');
	await tab.locator('.git-merge-merged-head').click();
	await tab.locator('.git-merge-file-head', { hasText: 'config.py' }).click();
	await editor.until('the changes of a file without conflicts', async () => (await tab.locator('.git-merge-diff').innerText()).replace(/\u00a0/g, ' ').includes('max_steps = 20_000'));
	await shot('2-decided');

	console.log('Merge and undo');
	check(disk(), atFirst, 'still no file changed');
	await button(bar, 'Merge').click();
	await button(bar, 'Undo Merge').waitFor();
	check(disk(), atLast, 'the files are merged');
	check(here.git('status', '--porcelain'), ' M train.py\n?? sweep.py\n', 'the own edits are still not committed');
	check(here.git('rev-parse', 'HEAD'), other.git('rev-parse', 'HEAD'), 'the branch is where the remote is');
	await button(bar, 'Undo Merge').click();
	await button(bar, 'Compare Again').waitFor();
	check(disk(), atFirst, 'the merge is undone');

	console.log('Again, with a file that changes in between');
	await button(bar, 'Compare Again').click();
	await proposed();
	check(await cards.first().locator('.state').innerText(), 'Your own version', 'the decision about the conflict is still there');
	here.write('train.py', lines.mine.replace('def main', '# mine\ndef main'));
	await button(bar, 'Accept All').click();
	await button(bar, 'Merge').click();
	await bar.locator('.git-merge-status.problem').waitFor();
	check(here.read('metrics.py'), metrics('evaluate'), 'nothing is merged when a file changed after the comparison');
	here.write('train.py', lines.mine);
	// In a small window the hover of the last button is over this one.
	await page.mouse.move(0, 0);
	await button(bar, 'Compare Again').click();
	await proposed();
	await button(bar, 'Accept All').click();
	await button(bar, 'Merge').click();
	await button(bar, 'Undo Merge').waitFor();
	check(disk(), atLast, 'the files are merged');
	await button(bar, 'Close').click();
	await tab.waitFor({ state: 'detached' });

	console.log('Commits on both sides');
	here.git('add', '-A');
	here.git('commit', '-q', '-m', 'Warm up');
	here.write('config.py', 'lr = 0.2\nmax_steps = 20_000\n');
	here.git('commit', '-q', '-a', '-m', 'Other rate');
	push({ 'config.py': 'lr = 0.3\nmax_steps = 20_000\n' }, 'Another rate');
	await runCommand(page, 'Git: Fetch');
	await page.keyboard.press('Control+Shift+G');
	const merge = page.locator('.scm-view .monaco-button', { hasText: 'Compare and Merge' });
	await merge.waitFor({ timeout: 60_000 });
	await shot('3-source-control');
	await merge.click();
	await cards.first().waitFor();
	await button(cards.first(), 'Only Remote').click();
	check(await bar.locator('.git-merge-status').innerText(), '1 of 1 decided', 'decided without the AI');
	await button(bar, 'Merge').click();
	await button(bar, 'Undo Merge').waitFor();
	check([here.read('config.py'), here.git('status', '--porcelain'), here.git('log', '-1', '--format=%P').trim().split(' ').length], ['lr = 0.3\nmax_steps = 20_000\n', '', 2], 'a merge commit');
	await button(bar, 'Close').click();
	await tab.waitFor({ state: 'detached' });

	console.log('A merge that git left with conflicts, without an AI');
	mock.close();
	here.write('config.py', 'lr = 0.5\nmax_steps = 20_000\n');
	here.git('commit', '-q', '-a', '-m', 'Own rate');
	push({ 'config.py': 'lr = 0.6\nmax_steps = 20_000\n' }, 'Their rate');
	here.git('fetch', '-q');
	try {
		here.git('merge', '-q', 'origin/main');
	} catch {
		// It ends with an error because of the conflict.
	}
	check(here.read('config.py')!.includes('<<<<<<<'), true, 'there are markers in the file');
	await merge.waitFor({ timeout: 60_000 });
	await merge.click();
	await tab.locator('.git-merge-failed').waitFor({ timeout: 60_000 });
	await shot('4-without-ai');
	await button(cards.first(), 'Only Mine').click();
	await button(bar, 'Merge').click();
	await button(bar, 'Undo Merge').waitFor();
	check([here.read('config.py'), here.git('status', '--porcelain'), here.git('log', '-1', '--format=%P').trim().split(' ').length], ['lr = 0.5\nmax_steps = 20_000\n', '', 2], 'the merge is finished');
	await button(bar, 'Close').click();
	await tab.waitFor({ state: 'detached' });

	console.log('A rebase with conflicts in two commits');
	here.git('push', '-q', 'origin', 'HEAD:main');
	other.git('pull', '-q', 'origin', 'main');
	push({ 'config.py': 'lr = 0.7\nmax_steps = 20_000\n', 'README.md': '# remote\n' }, 'Theirs');
	for (const [name, text] of [['config.py', 'lr = 0.8\nmax_steps = 20_000\n'], ['README.md', '# mine\n']]) {
		here.write(name, text);
		here.git('commit', '-q', '-a', '-m', `Own ${name}`);
	}
	here.git('fetch', '-q');
	try {
		here.git('rebase', '-q', 'origin/main');
	} catch {
		// It stops at the first conflict.
	}
	await merge.waitFor({ timeout: 60_000 });
	await merge.click();
	for (const name of ['config.py', 'README.md']) {
		await editor.until(`the conflict in ${name}`, async () => await cards.count() === 1 && (await cards.first().innerText()).includes(name));
		await button(cards.first(), 'Only Mine').click();
		await button(bar, 'Merge').click();
		await button(bar, 'Continue').waitFor();
		check((await bar.locator('.git-merge-status').innerText()).startsWith('Merged. The rebase is not finished yet.'), true, 'it says what comes next');
		await shot(`5-rebase-${name}`);
		await button(bar, 'Continue').click();
	}
	await editor.until('the rebase is finished', async () => (await bar.locator('.git-merge-status').innerText()) === 'The rebase is finished.');
	check([here.read('config.py'), here.read('README.md'), here.git('status', '--porcelain'), here.git('log', '-3', '--format=%s').trim().split('\n')], ['lr = 0.8\nmax_steps = 20_000\n', '# mine\n', '', ['Own README.md', 'Own config.py', 'Theirs']], 'the own commits are on top');
	failed = false;
	console.log('\nAll passed.');
} catch (error) {
	console.error(error);
	process.exitCode = 1;
} finally {
	await editor.close(failed);
}
process.exit();
