/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the end-to-end tests share: the built editor driven by Playwright, and an SSH connection that breaks on purpose.
// Playwright has to be resolvable (NODE_PATH works).

import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as path from 'node:path';
import type { ElectronApplication, Page } from 'playwright-core';

const { _electron }: typeof import('playwright-core') = createRequire(import.meta.url)('playwright-core');

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits until `condition` holds; an error in it counts as not yet. */
export async function until(what: string, condition: () => Promise<boolean>, timeout = 30_000): Promise<void> {
	const start = Date.now();
	while (!await condition().catch(() => false)) {
		if (Date.now() - start > timeout) {
			throw new Error(`Not within ${timeout / 1000} s: ${what}`);
		}
		await sleep(250);
	}
	console.log(`  ${what} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}

/** Forwards connections to the SSH server, and can cut them, stop their data, or refuse new ones. */
export class Relay {
	private readonly links = new Set<{ client: net.Socket; target: net.Socket; dead: boolean }>();
	port = 0;
	frozen = false;
	refusing = false;
	private readonly target: number;

	/** `target` is the port of the SSH server. */
	constructor(target: number) {
		this.target = target;
	}

	async start(): Promise<void> {
		const server = net.createServer(client => {
			if (this.refusing) {
				client.destroy();
				return;
			}
			const target = net.connect(this.target, '127.0.0.1');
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
export async function startDownloads(archive: string): Promise<string> {
	const server = http.createServer((request, response) => {
		if (request.url?.startsWith('/blocked/') && /curl|wget/i.test(request.headers['user-agent'] ?? '')) {
			request.socket.destroy();
		} else if (request.url?.startsWith('/server/') || request.url?.startsWith('/blocked/')) {
			response.writeHead(200, { 'content-length': fs.statSync(archive).size });
			fs.createReadStream(archive).pipe(response);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

export interface EditorOptions {
	/** The editor executable. */
	readonly app: string;
	/** The folder for profiles and screenshots; the home folder of the editor. */
	readonly out: string;
	/** The folder to open. */
	readonly folder: string;
	readonly settings: Record<string, unknown>;
	readonly env?: Record<string, string>;
}

/** The built editor with a profile named `name`. Opening the same name again continues with that profile. */
export class Editor {
	readonly name: string;
	private readonly out: string;
	readonly app: ElectronApplication;
	readonly page: Page;

	private constructor(name: string, out: string, app: ElectronApplication, page: Page) {
		this.name = name;
		this.out = out;
		this.app = app;
		this.page = page;
	}

	static async open(name: string, options: EditorOptions): Promise<Editor> {
		const profile = path.join(options.out, name);
		fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
		fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
			'security.workspace.trust.enabled': false,
			'window.dialogStyle': 'custom',
			'workbench.startupEditor': 'none',
			'terminal.integrated.gpuAcceleration': 'off',
			...options.settings
		}));
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: options.out, USERPROFILE: options.out, ...options.env };
		delete env.SSH_AUTH_SOCK;
		delete env.ELECTRON_RUN_AS_NODE;
		const app = await _electron.launch({
			executablePath: options.app,
			args: ['--no-sandbox', '--disable-gpu', '--disable-updates', '--skip-welcome', `--user-data-dir=${profile}`, `--extensions-dir=${path.join(profile, 'extensions')}`,
				// A test machine has no keyring.
				...(process.platform === 'linux' ? ['--password-store=basic'] : []),
				`--folder-uri=${options.folder}`],
			env: env as Record<string, string>,
			timeout: 60_000
		});
		return new Editor(name, options.out, app, await app.firstWindow());
	}

	until(what: string, condition: () => Promise<boolean>, timeout = 60_000): Promise<void> {
		return until(what, condition, timeout);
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
			await this.page.screenshot({ path: path.join(this.out, `${this.name}.png`) }).catch(() => { });
		}
		await this.app.close();
	}
}
