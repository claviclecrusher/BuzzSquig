/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of remote work over SSH: starts the built editor, connects to a real SSH server as a
// user would, and checks the terminal, dropped connections and the errors. A small relay in front of the
// SSH server breaks the connection on purpose.
//
//   node extensions/open-remote-ssh/test/e2e/run.mts --app <editor executable> --server <server .tar.gz>
//       --port <SSH port on 127.0.0.1> --user <user> --key <private key> --password <password>
//       --out <folder for logs and screenshots>
//
// The user needs a folder named proj with a file in it. Playwright has to be resolvable (NODE_PATH works).

import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { ElectronApplication, Page } from 'playwright-core';

const { _electron }: typeof import('playwright-core') = createRequire(import.meta.url)('playwright-core');
const { values } = parseArgs({
	options: {
		app: { type: 'string' },
		server: { type: 'string' },
		port: { type: 'string' },
		user: { type: 'string' },
		key: { type: 'string' },
		password: { type: 'string' },
		out: { type: 'string' }
	}
});
const options = values as Required<typeof values>;
const out = path.resolve(options.out);
fs.mkdirSync(out, { recursive: true });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Forwards connections to the SSH server, and can cut them, stop their data, or refuse new ones. */
class Relay {
	private readonly links = new Set<{ client: net.Socket; target: net.Socket; dead: boolean }>();
	port = 0;
	frozen = false;
	refusing = false;

	async start(): Promise<void> {
		const server = net.createServer(client => {
			if (this.refusing) {
				client.destroy();
				return;
			}
			const target = net.connect(Number(options.port), '127.0.0.1');
			const link = { client, target, dead: this.frozen };
			this.links.add(link);
			for (const [from, to] of [[client, target], [target, client]]) {
				from.on('data', data => {
					if (!link.dead) {
						to.write(data);
					}
				});
			}
			for (const socket of [client, target]) {
				socket.on('error', () => { });
				socket.on('close', () => {
					this.links.delete(link);
					if (!link.dead) {
						client.destroy();
						target.destroy();
					}
				});
			}
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		this.port = (server.address() as net.AddressInfo).port;
	}

	/** The connection is cut, as when the server or a router resets it. */
	drop(): void {
		for (const { client, target } of this.links) {
			client.destroy();
			target.destroy();
		}
	}

	/** Nothing arrives any more and nobody says so, as after sleep or a change of network. */
	freeze(): void {
		this.frozen = true;
		for (const link of this.links) {
			link.dead = true;
		}
	}
}

/** Serves the server archive. Below /blocked, not to the download tools of the host; elsewhere 404. */
async function startDownloads(): Promise<string> {
	const server = http.createServer((request, response) => {
		if (request.url?.startsWith('/blocked/') && /curl|wget/i.test(request.headers['user-agent'] ?? '')) {
			request.socket.destroy();
		} else if (request.url?.startsWith('/server/') || request.url?.startsWith('/blocked/')) {
			response.writeHead(200, { 'content-length': fs.statSync(options.server).size });
			fs.createReadStream(options.server).pipe(response);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

const relay = new Relay();
await relay.start();
const downloads = await startDownloads();

const sshConfig = path.join(out, 'ssh_config');
fs.writeFileSync(sshConfig, ['with-key', 'with-password'].map(host => [
	`Host ${host}`,
	'  HostName 127.0.0.1',
	`  Port ${relay.port}`,
	`  User ${options.user}`,
	...(host === 'with-key' ? [`  IdentityFile ${path.resolve(options.key)}`, '  IdentitiesOnly yes'] : ['  PreferredAuthentications password,keyboard-interactive'])
].join('\n')).join('\n') + '\n');

class Editor {
	readonly name: string;
	readonly app: ElectronApplication;
	readonly page: Page;

	private constructor(name: string, app: ElectronApplication, page: Page) {
		this.name = name;
		this.app = app;
		this.page = page;
	}

	static async open(name: string, host: string, settings: Record<string, string | number>): Promise<Editor> {
		const profile = path.join(out, name);
		fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
		fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
			'remote.SSH.configFile': sshConfig,
			'remote.SSH.serverDownloadUrlTemplate': `${downloads}/server/\${commit}/\${os}-\${arch}.tar.gz`,
			'remote.SSH.verifyUnknownHosts': 'accept',
			'remote.SSH.serverInstallPath': { '*': `~/.ssh-e2e/${name === 'blocked' || name === 'missing' ? name : 'server'}` },
			'security.workspace.trust.enabled': false,
			'window.dialogStyle': 'custom',
			'workbench.startupEditor': 'none',
			'terminal.integrated.gpuAcceleration': 'off',
			...settings
		}));
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: out, USERPROFILE: out };
		delete env.SSH_AUTH_SOCK;
		delete env.ELECTRON_RUN_AS_NODE;
		const app = await _electron.launch({
			executablePath: options.app,
			args: ['--no-sandbox', '--disable-gpu', '--disable-updates', '--skip-welcome', `--user-data-dir=${profile}`, `--extensions-dir=${path.join(profile, 'extensions')}`,
				`--folder-uri=vscode-remote://ssh-remote+${host}/home/${options.user}/proj`],
			env: env as Record<string, string>,
			timeout: 60_000
		});
		return new Editor(name, app, await app.firstWindow());
	}

	async until(what: string, condition: () => Promise<boolean>, timeout = 60_000): Promise<void> {
		const start = Date.now();
		while (!await condition().catch(() => false)) {
			if (Date.now() - start > timeout) {
				throw new Error(`Not within ${timeout / 1000} s: ${what}`);
			}
			await sleep(250);
		}
		console.log(`  ${what} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
	}

	status(): Promise<string> {
		return this.page.locator('#status\\.host').innerText({ timeout: 2000 });
	}

	connected(): Promise<void> {
		return this.until('connected, with the files of the folder', async () => !/Opening|Reconnecting|Disconnected/i.test(await this.status()) && await this.page.locator('.explorer-folders-view .monaco-list-row').count() > 0, 150_000);
	}

	async terminalText(): Promise<string> {
		return (await this.page.locator('.terminal-wrapper.active .xterm-rows').innerText({ timeout: 2000 })).replace(/\u00a0/g, ' ');
	}

	async openTerminal(): Promise<void> {
		await this.page.keyboard.press('Control+Shift+Backquote');
		await this.until('terminal with a prompt', async () => /\$ *$/m.test(await this.terminalText()));
	}

	async typeInTerminal(text: string): Promise<void> {
		await this.page.keyboard.type(text);
		await this.page.keyboard.press('Enter');
	}

	async answerPrompt(text: string): Promise<void> {
		const input = this.page.locator('.quick-input-widget input[type=password]');
		await this.until('password prompt', () => input.isVisible());
		await input.fill(text);
		await this.page.keyboard.press('Enter');
		await sleep(1000);
	}

	async failure(): Promise<string> {
		const dialog = this.page.locator('.monaco-dialog-box');
		await this.until('error dialog', () => dialog.isVisible(), 90_000);
		const text = (await dialog.innerText()).replace(/\s+/g, ' ');
		console.log(`  "${text}"`);
		return text;
	}

	async close(failed: boolean): Promise<void> {
		if (failed) {
			await this.page.screenshot({ path: path.join(out, `${this.name}.png`) }).catch(() => { });
		}
		await this.app.close();
	}
}

function check(condition: boolean, message: string): void {
	if (!condition) {
		throw new Error(message);
	}
}

const tests: Record<string, [host: string, settings: Record<string, string | number>, run: (editor: Editor) => Promise<void>]> = {
	'key': ['with-key', {}, async editor => {
		await editor.connected();
		await editor.openTerminal();
		await editor.typeInTerminal('KEPT=42; echo start-$KEPT');
		await editor.until('terminal output', async () => /start-42/.test(await editor.terminalText()));

		console.log('  -- the connection is cut, and the host cannot be reached for 8 s');
		relay.refusing = true;
		relay.drop();
		await editor.until('reconnecting shown', async () => /Reconnecting|Disconnected/i.test(await editor.status()));
		await sleep(8000);
		relay.refusing = false;
		await editor.until('reconnected', async () => !/Reconnecting|Disconnected/i.test(await editor.status()));
		await editor.typeInTerminal('echo cut-$KEPT');
		await editor.until('same shell as before', async () => /cut-42/.test(await editor.terminalText()));
	}],
	'password': ['with-password', { 'remote.SSH.connectTimeout': 10 }, async editor => {
		await editor.answerPrompt('not-the-password');
		await editor.until('second prompt', () => editor.page.locator('.quick-input-widget input[type=password]').isVisible());
		await sleep(12_000); // longer than the connect timeout
		await editor.answerPrompt(options.password);
		await editor.connected();
		await editor.openTerminal();
		await editor.typeInTerminal('KEPT=43');

		console.log('  -- the connection goes silent');
		relay.freeze();
		await editor.until('reconnecting shown', async () => /Reconnecting|Disconnected/i.test(await editor.status()));
		relay.frozen = false;
		await editor.until('reconnected', async () => !/Reconnecting|Disconnected/i.test(await editor.status()));
		check(!await editor.page.locator('.quick-input-widget input[type=password]').isVisible(), 'The password was asked again');
		await editor.typeInTerminal('echo silent-$KEPT');
		await editor.until('same shell as before', async () => /silent-43/.test(await editor.terminalText()));
	}],
	'blocked': ['with-key', { 'remote.SSH.serverDownloadUrlTemplate': `${downloads}/blocked/\${commit}/\${os}-\${arch}.tar.gz` }, async editor => {
		await editor.connected();
	}],
	'missing': ['with-key', { 'remote.SSH.serverDownloadUrlTemplate': `${downloads}/missing/\${commit}/\${os}-\${arch}.tar.gz` }, async editor => {
		check(/There is no remote server for this version/.test(await editor.failure()), 'The dialog does not give the reason');
	}],
	'cancel': ['with-password', {}, async editor => {
		await editor.until('password prompt', () => editor.page.locator('.quick-input-widget input[type=password]').isVisible());
		await editor.page.keyboard.press('Escape');
		check(/cancelled/.test(await editor.failure()), 'The dialog does not give the reason');
	}],
};

let failures = 0;
for (const [name, [host, settings, run]] of Object.entries(tests)) {
	console.log(name);
	const editor = await Editor.open(name, host, settings);
	let failed = false;
	try {
		await run(editor);
	} catch (error) {
		failed = true;
		failures++;
		console.log(`  FAILED: ${error instanceof Error ? error.message : error}`);
	}
	await editor.close(failed);
}
console.log(failures ? `${failures} failed` : 'All passed');
process.exit(failures ? 1 : 0);
