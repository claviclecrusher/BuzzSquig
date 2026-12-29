/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of Python and Jupyter work on a folder of an SSH server: installs the extensions from Open VSX
// in the Extensions view, then uses them, and AI Assist next to a running kernel. Needs access to open-vsx.org.
//
//   node extensions/ai-assist/test/e2e/python.mts --app <editor executable> --out <folder for pictures>
//       --server <server .tar.gz> --port <SSH port on 127.0.0.1> --user <user> --key <private key>
//
// The server needs what pythonServer.sh prepares; without conda there the steps with it are left out. The test writes ~/python-e2e and appends to ~/.profile of the user
// there: use one made for the test. Playwright has to be resolvable (NODE_PATH works).

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { Frame, Page } from 'playwright-core';
import { Editor, sleep, startDownloads } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';

const { values } = parseArgs({
	options: {
		app: { type: 'string' },
		out: { type: 'string' },
		server: { type: 'string' },
		port: { type: 'string' },
		user: { type: 'string' },
		key: { type: 'string' },
	}
});
const options = values as Required<typeof values>;
const out = path.resolve(options.out);
fs.mkdirSync(out, { recursive: true });

function ssh(command: string, input = ''): string {
	return execFileSync('ssh', ['-i', path.resolve(options.key), '-p', options.port, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${path.join(out, 'known_hosts_of_the_test')}`, '-o', 'LogLevel=ERROR',
		`${options.user}@127.0.0.1`, command], { input, encoding: 'utf8' });
}

// --- the folder

const root = `/home/${options.user}/python-e2e`;
const cell = (source: string) => ({ cell_type: 'code', metadata: {}, source: source.split(/(?<=\n)/), execution_count: null, outputs: [] });
const notebook = 'analysis.ipynb';
const files: Record<string, string> = {
	'geometry.py': 'import math\n\n\ndef circle_area(radius: float) -> float:\n    """Area of a circle."""\n    return math.pi * radius ** 2\n',
	'main.py': 'import geometry\n\ntotal = 0.0\nfor radius in range(3):\n    area = geometry.circle_area(radius)\n    total += area\nprint(f"total {total:.2f}")\n',
	'wrong.py': 'import os\nimport geometry\n\ngeometry.circle_area("three")\n',
	[notebook]: JSON.stringify({
		cells: [cell('import sys\nimport time\nstate = [time.time()]\nprint("prefix", sys.prefix)'), cell('lr = 0.1\nprint("lr is", lr, len(state))')],
		metadata: { language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 5,
	}, undefined, 1),
};
ssh(`pkill -u "$(id -u)" -f '[.]ssh-e2e/python/'; rm -rf ~/.ssh-e2e/python; find ${root} -mindepth 1 -maxdepth 1 ! -name .venv -exec rm -rf {} +`);
for (const [name, text] of Object.entries(files)) {
	ssh(`cat > '${root}/${name}'`, text);
}
const hasConda = ssh('test -e ~/miniforge3/envs/ml && echo yes || true').trim() === 'yes';
const cells = () => (JSON.parse(ssh(`cat ${root}/${notebook}`)) as { cells: { source: string | string[] }[] }).cells.map(({ source }) => [source].flat().join(''));

// --- the model

const mock = await startMockServer({
	claude: {
		'Lower the rate': [
			[
				{ tool: 'propose_edit', input: { path: notebook, find: 'lr = 0.1', replace: 'lr = 0.01' } },
				{ tool: 'insert_cell', input: { path: notebook, after_cell: 2, kind: 'code', content: 'print("twice", lr * 2)' } },
			],
			[{ text: 'Lowered.' }],
		],
	}
});
ssh(`sed -i /ANTHROPIC_BASE_URL/d ~/.profile; echo 'export ANTHROPIC_BASE_URL=${mock.url}' >> ~/.profile`);

// --- the editor

const config = path.join(out, 'ssh_config');
fs.writeFileSync(config, `Host python-host\n  HostName 127.0.0.1\n  Port ${options.port}\n  User ${options.user}\n  IdentityFile ${path.resolve(options.key)}\n  IdentitiesOnly yes\n`);
const editor = await Editor.open('python', {
	app: options.app, out, folder: `vscode-remote://ssh-remote+python-host${root}`, env: { ANTHROPIC_BASE_URL: mock.url },
	settings: {
		'remote.SSH.configFile': config,
		'remote.SSH.serverDownloadUrlTemplate': `${await startDownloads(options.server)}/server/\${commit}/\${os}-\${arch}.tar.gz`,
		'remote.SSH.verifyUnknownHosts': 'accept',
		'remote.SSH.serverInstallPath': { '*': '~/.ssh-e2e/python' },
	}
});
const page: Page = editor.page;

let pictures = 0;
async function picture(name: string): Promise<void> {
	await page.screenshot({ path: path.join(out, `${String(++pictures).padStart(2, '0')}-${name}.jpg`), type: 'jpeg', quality: 60 }).catch(() => { });
}

const row = (text: string | RegExp) => page.locator('.quick-input-list .monaco-list-row', { hasText: text }).first();
const activeTab = () => page.locator('.editor-group-container.active .tab.active').innerText();
const plain = (text: string) => text.replace(/\u00a0/g, ' ');

async function command(name: string): Promise<void> {
	await page.keyboard.press('Escape');
	await page.keyboard.press('F1');
	const input = page.locator('.quick-input-widget input[type=text]');
	await input.waitFor();
	await input.fill(`>${name}`);
	await page.locator('.quick-input-list .monaco-list-row[data-index="0"]', { hasText: name }).waitFor({ timeout: 20_000 });
	await page.keyboard.press('Enter');
}

async function open(file: string): Promise<void> {
	await page.keyboard.press('Escape');
	await page.keyboard.press('Control+KeyP');
	const input = page.locator('.quick-input-widget input[type=text]');
	await input.waitFor();
	await input.fill(file);
	await editor.until(`${file} is the first in the list`, async () => (await page.locator('.quick-input-list .monaco-list-row').first().innerText()).includes(file), 20_000);
	await page.keyboard.press('Enter');
	await editor.until(`${file} is open`, async () => (await activeTab()).includes(file), 20_000);
	await sleep(500);
}

async function goToLine(line: number): Promise<void> {
	await page.keyboard.press('Control+KeyG');
	const input = page.locator('.quick-input-widget input[type=text]');
	await input.waitFor();
	await input.fill(`:${line}`);
	await page.keyboard.press('Enter');
}

const notifications = async () => (await page.locator('.notifications-toasts .notification-list-item').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim());

/** Installs from the Extensions view, on the server. */
async function install(id: string): Promise<void> {
	await page.keyboard.press('Control+Shift+KeyX');
	const search = page.locator('.extensions-viewlet .suggest-input-container .monaco-editor');
	await search.click();
	await page.keyboard.press('Control+KeyA');
	await page.keyboard.type(`@id:${id}`);
	// The list shows other extensions until the search is done
	const item = page.locator(`.extensions-viewlet [data-extension-id="${id}" i] .extension-list-item`).first();
	await item.waitFor({ timeout: 60_000 });
	const button = item.locator('.action-label.install:not(.hide)', { hasText: /^Install/ }).first();
	await button.waitFor({ timeout: 30_000 });
	console.log(`  button "${(await button.innerText()).trim()}"`);
	await button.click();
	await editor.until(`${id} is installed on the server`, async () => {
		const dialog = page.locator('.monaco-dialog-box');
		if (await dialog.isVisible()) {
			console.log(`  dialog "${(await dialog.innerText()).replace(/\s+/g, ' ')}"`);
			await picture(`dialog-${id}`);
			await dialog.locator('.monaco-button', { hasText: /Trust|Install/ }).first().click();
		}
		return ssh(`grep -c '"${id}"' ~/.ssh-e2e/python/extensions/extensions.json ~/.ssh-e2e/python/*/extensions/extensions.json 2>/dev/null || true`).split('\n').some(line => /:[1-9]/.test(line));
	}, 180_000);
}

async function chat(): Promise<Frame> {
	for (const frame of page.frames()) {
		if (await frame.locator('.composer textarea').count().catch(() => 0)) {
			return frame;
		}
	}
	throw new Error('The chat panel is not there');
}

/** The text of the outputs of the notebook, which are in web views. */
async function outputs(): Promise<string> {
	const texts: string[] = [];
	for (const frame of page.frames()) {
		if (await frame.locator('.output_container, .output').count().catch(() => 0)) {
			texts.push(await frame.locator('body').innerText().catch(() => ''));
		}
	}
	return plain(texts.join('\n'));
}

async function runCell(index: number): Promise<void> {
	await page.locator('.notebookOverlay .monaco-list-row.code-cell-row .cell-editor-container').nth(index).click();
	await page.keyboard.press('Control+Enter');
}

/** Goes through the kernel choice up to the environment that `environment` matches. */
async function selectKernel(environment: RegExp): Promise<void> {
	if (!await page.locator('.quick-input-widget').isVisible()) {
		await page.locator('.notebookOverlay .kernel-label, .notebook-toolbar-container .kernel-label').first().click();
	}
	for (let i = 0; i < 5; i++) {
		await sleep(2500);
		await picture('kernel-choice');
		console.log(`  choices: ${(await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()).map(text => text.replace(/\s+/g, ' ')).join(' | ')}`);
		if (await row(environment).isVisible()) {
			await row(environment).click();
			return;
		}
		await row(/Python Environments|Select Another Kernel/).click({ timeout: 20_000 });
	}
	throw new Error(`No kernel ${environment}`);
}

let failed = false;
const steps: Record<string, () => Promise<void>> = {
	async 'connect'() {
		await editor.connected();
		await editor.until('chat panel', async () => !!await chat(), 20_000);
	},
	async 'install Python'() {
		await install('ms-python.python');
		await picture('installed-python');
		console.log(`  ${ssh('ls -d ~/.ssh-e2e/python/extensions/*/ ~/.ssh-e2e/python/*/extensions/ms-*/ 2>/dev/null || true').trim().split('\n').join('\n  ')}`);
	},
	async 'choose an environment'() {
		await open('main.py');
		await sleep(8000);
		console.log(`  notifications: ${JSON.stringify(await notifications())}`);
		await command('Python: Select Interpreter');
		await editor.until(`venv${hasConda ? ' and conda environment are' : ' is'} offered`, async () => {
			const all = (await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()).join('\n');
			return /\.venv/.test(all) && (!hasConda || /\bml\b/.test(all));
		}).finally(() => picture('environments'));
		// The list is filled again after it opens.
		await sleep(3000);
		if (hasConda) {
			await row('miniforge3/envs/ml').click();
			await editor.until('the status bar shows the conda environment', async () => /\bml\b/.test(await page.locator('.statusbar').innerText()), 15_000);
			await command('Python: Select Interpreter');
		}
		await sleep(3000);
		await row('.venv').click();
		await editor.until('the status bar shows the venv', async () => /\.venv/.test(await page.locator('.statusbar').innerText()), 30_000);
		await picture('environment');
	},
	async 'complete with Jedi, without another extension'() {
		await open('main.py');
		await goToLine(7);
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await editor.until('geometry.circle_area is suggested', async () => {
			await page.keyboard.press('Escape');
			await page.keyboard.press('Shift+Home');
			await page.keyboard.type('geometry.cir');
			await page.keyboard.press('Control+Space');
			await sleep(2500);
			return /circle_area/.test(await page.locator('.suggest-widget.visible').innerText({ timeout: 1000 }));
		}, 60_000).finally(() => picture('completion-jedi'));
		await page.keyboard.press('Escape');
		await command('File: Revert File');
	},
	async 'install basedpyright and Ruff'() {
		await install('detachhead.basedpyright');
		await install('charliermarsh.ruff');
		await picture('installed-basedpyright');
		console.log(`  notifications: ${JSON.stringify(await notifications())}`);
	},
	async 'errors in the Problems panel'() {
		await open('wrong.py');
		await page.keyboard.press('Control+Shift+KeyM');
		await editor.until('type error and unused import', async () => {
			const text = await page.locator('.markers-panel').innerText();
			return /not assignable/.test(text) && /unused|not accessed/i.test(text);
		}).finally(() => picture('problems'));
		console.log(`  ${(await page.locator('.markers-panel .monaco-list-row').allInnerTexts()).map(text => text.replace(/\s+/g, ' ')).join('\n  ')}`);
	},
	async 'complete with basedpyright'() {
		await open('main.py');
		await goToLine(7);
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('geometry.cir');
		await page.keyboard.press('Control+Space');
		await editor.until('geometry.circle_area is suggested', async () => /circle_area/.test(await page.locator('.suggest-widget.visible').innerText({ timeout: 1000 })), 30_000).finally(() => picture('completion'));
		const rows = (await page.locator('.suggest-widget.visible .monaco-list-row').allInnerTexts()).filter(text => /circle_area/.test(text)).length;
		console.log(`  offered ${rows} times`);
		await page.keyboard.press('Escape');
		await command('File: Revert File');
	},
	async 'go to the definition'() {
		await open('main.py');
		await goToLine(5);
		await page.locator('.editor-group-container.active .view-line span', { hasText: 'circle_area' }).last().click();
		await page.keyboard.press('F12');
		await editor.until('geometry.py is open', async () => (await activeTab()).includes('geometry.py'), 20_000).finally(() => picture('definition'));
	},
	async 'debug'() {
		await open('main.py');
		await goToLine(6);
		await page.keyboard.press('F9');
		await page.keyboard.press('F5');
		await sleep(3000);
		for (const choice of [/Python Debugger/, /Python File/]) {
			await picture('debug-choice');
			if (await row(choice).isVisible()) {
				await row(choice).click();
				await sleep(2000);
			}
		}
		await editor.until('it stops at the breakpoint', async () => await page.locator('.debug-toolbar').isVisible() && await page.locator('.debug-top-stack-frame-line, .codicon-debug-stackframe').count() > 0, 90_000).finally(() => picture('debug'));
		await page.keyboard.press('Control+Shift+KeyD');
		await page.locator('.debug-viewlet .monaco-list-row, .debug-pane .monaco-list-row', { hasText: /^Locals/ }).first().click();
		await editor.until('variables', async () => /radius/.test(await page.locator('.debug-viewlet, .debug-pane').first().innerText()), 20_000).finally(() => picture('debug-variables'));
		await goToLine(6);
		await page.keyboard.press('F9');
		await page.keyboard.press('F5');
		await editor.until('it ends with its output', async () => /total 15\.71/.test(await editor.terminalText()), 30_000).finally(() => picture('debug-done'));
	},
	async 'run in the terminal, with the environment'() {
		await open('main.py');
		await command('Terminal: Kill All Terminals').catch(() => { });
		await command('Python: Run Python File in Terminal');
		await editor.until('output', async () => /total 15\.71/.test(await editor.terminalText()), 40_000).finally(() => picture('terminal'));
		await page.locator('.terminal-wrapper.active').click();
		await editor.typeInTerminal('python -c "import sys; print(sys.prefix)"');
		await editor.until('the terminal uses the environment', async () => new RegExp(`^${root}/\\.venv`, 'm').test(await editor.terminalText()), 20_000).finally(() => picture('terminal-environment'));
	},
	async 'install Jupyter'() {
		await install('ms-toolsai.jupyter');
		await picture('installed-jupyter');
	},
	async 'run a notebook in the venv'() {
		await command('View: Close All Editors');
		await open(notebook);
		await page.locator('.notebookOverlay .monaco-list-row').first().waitFor();
		await sleep(5000);
		await selectKernel(/\.venv/);
		await sleep(2000);
		await runCell(0);
		await editor.until('output of the first cell', async () => (await outputs()).includes(`prefix ${root}/.venv`), 120_000).finally(() => picture('notebook'));
		await runCell(1);
		await editor.until('output of the second cell', async () => /lr is 0\.1 1/.test(await outputs()), 30_000);
	},
	async 'AI Assist changes the notebook next to the kernel'() {
		await command('AI Assist: Set API Key');
		await row('Claude').click();
		const input = page.locator('.quick-input-widget input[type=password]');
		await input.fill('mock-key');
		await input.press('Enter');
		await page.keyboard.press('Control+Alt+KeyI');
		await editor.until('chat panel', async () => !!await chat());
		const box = (await chat()).locator('.composer textarea');
		await box.fill('Lower the rate');
		await box.press('Enter');
		await editor.until('answer', async () => /Lowered\./.test(await (await chat()).locator('.messages').innerText()));
		await page.locator('.notebookOverlay .ai-review-hunk-buttons').first().waitFor({ timeout: 20_000 });
		await picture('ai-notebook');
		await page.locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).first().click();
		await editor.until('one change is left', async () => await page.locator('.notebookOverlay .ai-review-hunk-buttons').count() === 1, 10_000);
		await runCell(1);
		await editor.until('the kernel runs the new cell and still knows the state', async () => /lr is 0\.01 1/.test(await outputs()), 30_000).finally(() => picture('ai-accepted'));
		await page.locator('.ai-review-hunk-buttons button', { hasText: 'Reject' }).first().click();
		await editor.until('the added cell is gone', async () => await page.locator('.notebookOverlay .monaco-list-row.code-cell-row').count() === 2, 15_000).finally(() => picture('ai-rejected'));
		// The outputs of the kernel are unsaved changes of the user, which a decision does not save.
		await page.keyboard.press('Control+KeyS');
		await editor.until('saved with the outputs', async () => cells().length === 2 && cells()[1].startsWith('lr = 0.01') && /lr is 0\.01 1/.test(ssh(`cat ${root}/${notebook}`)), 15_000);
	},
	async 'variables of the kernel'() {
		await command('Jupyter: Focus on Jupyter Variables View');
		await editor.until('lr is listed', async () => (await Promise.all(page.frames().map(frame => frame.locator('body').innerText().catch(() => '')))).some(text => /\blr\s+float\b/.test(text)), 30_000).finally(() => picture('variables'));
	},
	async 'debug a cell'() {
		await page.locator('.notebookOverlay .monaco-list-row.code-cell-row .cell-editor-container').nth(1).click();
		// Without a breakpoint the session soon ends by itself: watch from before it starts, so as not to miss it.
		const toolbar = page.locator('.debug-toolbar').waitFor({ timeout: 60_000 }).then(() => true, () => false);
		await command('Jupyter: Debug Cell');
		const shown = await toolbar;
		await picture('debug-cell');
		if (!shown) {
			throw new Error('No debug toolbar');
		}
		console.log('  debug toolbar');
		await page.keyboard.press('Shift+F5');
	},
	...(hasConda ? {
		async 'conda environment without ipykernel'() {
			await selectKernel(/\bml\b/);
			await sleep(2000);
			await runCell(0);
			await editor.until('output from the conda environment', async () => {
				const dialog = page.locator('.monaco-dialog-box');
				if (await dialog.isVisible()) {
					console.log(`  dialog "${(await dialog.innerText()).replace(/\s+/g, ' ')}"`);
					await picture('ipykernel');
					await dialog.locator('.monaco-button', { hasText: /Install/ }).first().click();
					await sleep(2000);
				}
				return /prefix \/home\/\w+\/miniforge3\/envs\/ml/.test(await outputs());
			}, 300_000).finally(() => picture('conda'));
		},
	} : {}),
};

for (const [name, step] of Object.entries(steps)) {
	console.log(name);
	try {
		await step();
	} catch (error) {
		failed = true;
		console.log(`  FAILED: ${error instanceof Error ? error.message.slice(0, 500) : error}`);
		await picture(`failed-${name.replace(/\W+/g, '-')}`);
		if (/kernel|cell|notebook/.test(name)) {
			console.log(`  end of the Jupyter log:\n${ssh('find ~/.ssh-e2e/python -name "*Jupyter*.log" -exec tail -n 40 {} + 2>/dev/null || true')}`);
		}
		await page.keyboard.press('Escape');
	}
	const seen = await notifications();
	if (seen.length) {
		console.log(`  notifications: ${JSON.stringify(seen)}`);
		await command('Notifications: Clear All Notifications').catch(() => { });
	}
}
/** The lines about proposed API in the logs of the window. */
const refused = new Set(fs.readdirSync(path.join(out, 'python', 'logs'), { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.log'))
	.flatMap(file => fs.readFileSync(path.join(out, 'python', 'logs', file), 'utf8').split('\n')).filter(line => /CANNOT USE|LESS API|DOES NOT EXIST/.test(line)).map(line => line.replace(/^\S+ \S+ /, '')));
console.log(`API that extensions were refused: ${[...refused].join('\n') || 'none'}`);
failed ||= refused.size > 0;
await editor.close(failed);
console.log(failed ? 'Failed' : 'All passed');
process.exit(failed ? 1 : 0);
