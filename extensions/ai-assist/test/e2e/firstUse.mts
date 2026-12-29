/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the first use, from the first start to the next day: connect to a server with a password,
// open a folder, add an API key, ask for a change, review it, run a command, start again. Unlike the other tests
// it starts with a fresh profile and keeps the defaults a new user has. Takes a picture of every screen.
//
//   node extensions/ai-assist/test/e2e/firstUse.mts --app <editor executable> --out <folder for pictures>
//       --port <SSH port on 127.0.0.1> --user <user> --key <private key> --password <password>
//       [--server <server .tar.gz>; without it, the one of the release is downloaded]
//       [--part way|errors; without it, both]
//
// It writes ~/first-use and appends to ~/.profile of the user there: use one made for the test. The key is only
// used to prepare the folder. Playwright has to be resolvable (NODE_PATH works).

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { ElectronApplication, Frame, Locator, Page } from 'playwright-core';
import { Relay, sleep, startDownloads } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';

const { _electron }: typeof import('playwright-core') = createRequire(import.meta.url)('playwright-core');

const { values } = parseArgs({
	options: {
		app: { type: 'string' },
		out: { type: 'string' },
		server: { type: 'string' },
		port: { type: 'string' },
		user: { type: 'string' },
		key: { type: 'string' },
		password: { type: 'string' },
		part: { type: 'string' },
	}
});
const options = values as Required<typeof values>;
const out = path.resolve(options.out);
const home = path.join(out, 'home');
fs.mkdirSync(home, { recursive: true });

// --- the server and the model

function ssh(command: string, input = ''): string {
	return execFileSync('ssh', ['-i', path.resolve(options.key), '-p', options.port, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${path.join(out, 'known_hosts_of_the_test')}`, '-o', 'LogLevel=ERROR',
		`${options.user}@127.0.0.1`, command], { input, encoding: 'utf8' });
}

const file = 'src/train.py';
const before = 'import torch\n\n\ndef train(model, loader, lr=0.1):\n    optimizer = torch.optim.SGD(model.parameters(), lr=lr)\n    for x, y in loader:\n        loss = model.loss(x, y)\n        loss.backward()\n        optimizer.step()\n';
const after = before.replace('        loss.backward()\n', '        optimizer.zero_grad()\n        loss.backward()\n');
const question = 'The loss jumps around. Is something wrong in the training loop?';
const mock = await startMockServer({
	claude: {
		'The loss jumps': [
			[{ progress: 'Reading the training loop.' }, { tool: 'read_file', input: { path: file } }, { wait: 2500 }],
			[{ tool: 'propose_edit', input: { path: file, find: '        loss.backward()\n', replace: '        optimizer.zero_grad()\n        loss.backward()\n' } }],
			[{ text: 'Yes: the gradients added up over the batches. `optimizer.zero_grad()` in `src/train.py:8` now clears them before each step.' }],
		],
		'Check the syntax': [[{ tool: 'run_command', input: { command: 'head -4 src/train.py' } }], [{ text: 'The file is fine.' }]],
		'And the model': [[{ text: 'The model is not in this folder.' }]],
	}
});
/** The way from the server to the model, which can be closed. */
const internet = new Relay(Number(new URL(mock.url).port));
await internet.start();
if (options.part !== 'errors') {
	// A server left over from an earlier test would not know this mock.
	ssh('pkill -u "$(id -u)" -f "[.]nazar-server/bin" || true');
	// What the server had under its old name, to be taken over
	ssh('rm -rf ~/.nazar-server ~/.buzzsquig-server; mkdir -p ~/.buzzsquig-server/extensions; echo kept > ~/.buzzsquig-server/extensions/of-the-user.txt');
	ssh('rm -rf ~/first-use; mkdir -p ~/first-use/src; sed -i /ANTHROPIC_BASE_URL/d ~/.profile; cat >> ~/.profile', `export ANTHROPIC_BASE_URL=http://127.0.0.1:${internet.port}\n`);
	ssh(`cat > ~/first-use/${file}`, before);
}
const downloads = options.server ? { 'remote.SSH.serverDownloadUrlTemplate': `${await startDownloads(options.server)}/server/\${commit}/\${os}-\${arch}.tar.gz` } : {};

// --- the editor

let app: ElectronApplication;
let page: Page;

async function launch(profile: string): Promise<void> {
	const folder = path.join(out, profile);
	const settings = path.join(folder, 'User', 'settings.json');
	if (!fs.existsSync(settings)) {
		fs.mkdirSync(path.dirname(settings), { recursive: true });
		// Dialogs of the system cannot be clicked from here.
		fs.writeFileSync(settings, JSON.stringify({ 'window.dialogStyle': 'custom', 'terminal.integrated.gpuAcceleration': 'off', ...downloads }));
	}
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: mock.url };
	delete env.SSH_AUTH_SOCK;
	delete env.ELECTRON_RUN_AS_NODE;
	app = await _electron.launch({
		executablePath: options.app,
		args: ['--no-sandbox', '--disable-gpu', '--disable-updates', `--user-data-dir=${folder}`, `--extensions-dir=${path.join(folder, 'extensions')}`,
			// A test machine has no keyring.
			...(process.platform === 'linux' ? ['--password-store=basic'] : []),
			...process.env.EDITOR_ARGS?.split(' ') ?? []],
		env: env as Record<string, string>,
		timeout: 60_000,
	});
	page = await app.firstWindow();
	await app.evaluate(({ BrowserWindow }) => {
		for (const window of BrowserWindow.getAllWindows()) {
			window.unmaximize();
			window.setSize(1280, 800);
		}
	});
}

let pictures = 0;

async function picture(name: string, wait = 800): Promise<void> {
	await sleep(wait);
	const file = `${String(++pictures).padStart(2, '0')}-${name}.png`;
	await page.screenshot({ path: path.join(out, file) }).catch(() => console.log(`  no picture ${file}`));
}

async function until(what: string, condition: () => Promise<boolean>, timeout = 30_000): Promise<void> {
	const start = Date.now();
	while (!await condition().catch(() => false)) {
		if (Date.now() - start > timeout) {
			throw new Error(`Not within ${timeout / 1000} s: ${what}`);
		}
		await sleep(200);
	}
	console.log(`  ${what} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}

const input = () => page.locator('.quick-input-widget input').first();
const password = () => page.locator('.quick-input-widget input[type=password]');
const row = (text: string) => page.locator('.quick-input-list .monaco-list-row', { hasText: text }).first();
const dialog = () => page.locator('.monaco-dialog-box');
const button = (text: string | RegExp) => dialog().locator('.monaco-button', { hasText: text }).first();
const status = () => page.locator('#status\\.host').innerText({ timeout: 2000 });
const files = () => page.locator('.explorer-folders-view .monaco-list-row');

async function answer(field: Locator, text: string): Promise<void> {
	await field.fill(text);
	await sleep(300);
	await page.keyboard.press('Enter');
}

async function command(name: string): Promise<void> {
	await page.keyboard.press('F1');
	await input().waitFor();
	await input().fill(`>${name}`);
	await row(name).waitFor();
	await page.keyboard.press('Enter');
}

/** The page of the chat panel. */
async function chat(): Promise<Frame> {
	for (const frame of page.frames()) {
		if (await frame.locator('.composer textarea').count().catch(() => 0)) {
			return frame;
		}
	}
	throw new Error('The chat panel is not there');
}

async function send(text: string, mode = 'edit'): Promise<void> {
	await (await chat()).locator('.select.mode select').selectOption(mode);
	const field = (await chat()).locator('.composer textarea');
	await field.fill(text);
	await field.press('Enter');
}

const messages = async () => (await chat()).locator('.messages').innerText();
const inChat = async (text: string | RegExp) => (await chat()).locator('.messages button', { hasText: text }).last();

async function connectTo(address: string): Promise<void> {
	await page.locator('.gettingStartedContainer').getByText('Connect to Server...').click({ timeout: 40_000 });
	await input().waitFor();
	await answer(input(), address);
}

const address = `${options.user}@127.0.0.1:${options.port}`;

const steps: Record<string, () => Promise<void>> = {
	async 'first start'() {
		await launch('main');
		await page.locator('.gettingStartedContainer').getByText('Connect to Server...').waitFor({ timeout: 40_000 });
		await picture('first-start', 3000);
		await page.locator('.gettingStartedContainer').getByText('Connect to Server...').click();
		await input().waitFor();
		await picture('address');
		await answer(input(), '127.0.0.1:port');
		await until('a wrong address is explained', () => row('has to be a number').isVisible());
		await picture('address-wrong', 200);
		await answer(input(), address);
	},
	async 'connect with a password'() {
		await until('question about the unknown server', () => dialog().isVisible());
		await picture('new-server');
		await button('Connect').click();
		await until('password prompt', () => password().isVisible());
		await picture('password');
		await answer(password(), 'wrong');
		await until('told that it was wrong', async () => /not accepted/.test(await page.locator('.quick-input-widget').innerText()));
		await picture('password-wrong', 200);
		await answer(password(), options.password);
		await picture('connecting', 1500);
		await until('the folders of the server are offered', async () => await input().inputValue() === `/home/${options.user}/`, 150_000);
		await until('the server has what it had under its old name', async () => ssh('cat ~/.nazar-server/extensions/of-the-user.txt; ls -d ~/.buzzsquig-server 2> /dev/null || true').trim() === 'kept');
		await picture('folders', 1500);
	},
	async 'open a folder'() {
		await answer(input(), `/home/${options.user}/first-use/`);
		await until('question about trust, without the password again', async () => {
			if (await password().isVisible()) {
				throw new Error('asks for the password again');
			}
			return dialog().isVisible();
		}, 60_000);
		await picture('trust', 1500);
		await button(/No/).click();
		await until('the panel says why the assistant is off', () => page.locator('.part.auxiliarybar .monaco-button', { hasText: 'Trust This Folder' }).isVisible());
		await picture('not-trusted', 1500);
		await page.locator('.part.auxiliarybar .monaco-button', { hasText: 'Trust This Folder' }).click();
		await until('question about trust', () => dialog().isVisible());
		await picture('trust-again');
		await button(/Trust/).click();
		await until('chat panel', async () => !!await chat());
	},
	async 'add an API key'() {
		await until('the panel asks for a key', async () => /Add an API key/.test(await messages()));
		await picture('no-key', 1500);
		await send(question);
		await until('the answer has a button for the key', async () => (await inChat('Add Claude API Key')).isVisible());
		await picture('asked-without-key');
		await (await inChat('Add Claude API Key')).click();
		await password().waitFor();
		await picture('key');
		await answer(password(), 'wrong-key');
		await until('a wrong key is refused at once', async () => /does not accept this key/.test(await page.locator('.quick-input-widget').innerText()));
		await picture('key-wrong', 300);
		await answer(password(), 'good-key');
	},
	async 'ask and review'() {
		await until('the question goes on by itself', async () => /Reading the training loop/.test(await messages()));
		await picture('working', 500);
		await until('answer', async () => /clears them before each step/.test(await messages()));
		await page.locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).first().waitFor();
		await picture('review', 2000);
		await page.locator('.ai-review-hunk-buttons button', { hasText: 'Accept' }).first().click();
		await until('nothing waits any more', async () => !await (await chat()).locator('.pending:not(.background)').isVisible());
		if (ssh(`cat ~/first-use/${file}`) !== after) {
			throw new Error('The change is not in the file');
		}
		await picture('accepted');
	},
	async 'a command'() {
		await send('Check the syntax', 'run');
		await until('it waits for approval', async () => (await inChat(/^Run$/)).isVisible());
		await picture('command');
		await (await inChat(/^Run$/)).click();
		await until('answer', async () => /The file is fine/.test(await messages()));
		await picture('command-done');
	},
	async 'the next day'() {
		await app.close();
		await launch('main');
		await until('password prompt or files', async () => await password().isVisible() || await files().count() > 0, 60_000);
		await picture('next-day', 1500);
		if (await password().isVisible()) {
			await answer(password(), options.password);
		}
		await until('the folder', async () => await files().count() > 0, 90_000);
		await until('the conversation', async () => /The file is fine/.test(await messages()));
		await picture('next-day-connected', 2000);
	},
	async 'a server without internet access'() {
		internet.refusing = true;
		internet.drop();
		await send('And the model?');
		await until('the reason is the server', async () => /server cannot reach Claude/.test(await messages()), 60_000);
		await picture('no-internet');
		await (await inChat('Run on This Computer')).click();
		await row('On This Computer').waitFor();
		await picture('no-internet-choice');
		await row('On This Computer').click();
		await until('new chat panel', async () => /Ask about this project/.test(await messages()), 90_000);
		await send('And the model?');
		await until('answer', async () => /not in this folder/.test(await messages()), 30_000);
		await picture('on-this-computer');
	},
	async 'back to the start'() {
		await command('Close Remote Connection');
		await page.locator('.gettingStartedContainer').getByText('Connect to Server...').waitFor({ timeout: 40_000 });
		await picture('recent', 3000);
		await page.locator('.gettingStartedContainer').getByText('Connect to Server...').click();
		await until('the server is offered', () => row(address).isVisible());
		await picture('recent-servers');
		await app.close();
	},
	async 'a server of the SSH configuration'() {
		const config = path.join(home, '.ssh', 'config');
		fs.mkdirSync(path.dirname(config), { recursive: true });
		fs.writeFileSync(config, [
			'Host github.com', '  User git',
			'Host test-server', '  HostName 127.0.0.1', `  Port ${options.port}`, `  User ${options.user}`, '  PreferredAuthentications password,keyboard-interactive',
			'Host gpu-*', '  User other',
		].join('\n'));
		try {
			await launch('server-tiles');
			const tiles = page.locator('.gettingStartedContainer .server');
			await until('one tile, for the server', async () => (await tiles.allInnerTexts()).map(text => text.trim().split(/\s+/).join(' ')).join() === `test-server ${address}`, 40_000);
			await picture('server-tiles');
			await tiles.click();
			await until('password prompt or question about the unknown server', async () => await password().isVisible() || await dialog().isVisible(), 60_000);
			if (await dialog().isVisible()) {
				await button('Connect').click();
			}
			await until('password prompt', () => password().isVisible());
			await answer(password(), options.password);
			await until('connected', async () => /test-server/.test(await status()) && !/Opening/.test(await status()), 150_000);
			await sleep(5000);
			await picture('connected-without-a-folder');
			if (await input().isVisible() || await files().count()) {
				throw new Error('It opened a folder or asks for one');
			}
			await until('the start page, which is no tab', async () => await tiles.isVisible() && !await page.locator('.part.editor .tab').count());
			await app.close();
		} finally {
			fs.rmSync(config);
		}
	},
	async 'no such server'() {
		await launch('no-server');
		await connectTo('me@no-such-server.invalid');
		await until('the reason', async () => /No server named "no-such-server\.invalid"/.test(await dialog().innerText()), 60_000);
		await picture('no-such-server');
		await button('Close').click();
		await until('back at the start', async () => await page.locator('.gettingStartedContainer').getByText('Connect to Server...').isVisible() && !await status(), 40_000);
		await connectTo(`${options.user}@127.0.0.1:1`);
		await until('the reason', async () => /refused the connection/.test(await dialog().innerText()), 60_000);
		await picture('refused');
		await app.close();
	},
	async 'a wrong password'() {
		await launch('wrong-password');
		await connectTo(address);
		let asked = 0;
		await until('the reason', async () => {
			if (await password().isVisible()) {
				asked++;
				await answer(password(), 'wrong');
				await sleep(1500);
			}
			return dialog().isVisible();
		}, 90_000);
		await picture('wrong-password');
		await app.close();
		if (asked > 4) {
			throw new Error(`It asked ${asked} times`);
		}
	},
};

let failed = false;
for (const [name, step] of Object.entries(steps)) {
	// The steps on the way build on each other; the last three stand alone.
	const isAlone = ['a server of the SSH configuration', 'no such server', 'a wrong password'].includes(name);
	if (options.part && isAlone !== (options.part === 'errors')) {
		continue;
	}
	if (failed && !isAlone) {
		console.log(`${name}: skipped`);
		continue;
	}
	console.log(name);
	try {
		await step();
	} catch (error) {
		failed = true;
		console.log(`  FAILED: ${error instanceof Error ? error.message.slice(0, 600) : error}`);
		await picture(`failed-${name.replace(/\W+/g, '-')}`, 0);
		await app!.close().catch(() => { });
	}
}
await app!.close().catch(() => { });
console.log(failed ? 'Failed' : 'All passed');
process.exit(failed ? 1 : 0);
