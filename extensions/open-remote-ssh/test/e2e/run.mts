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
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { Editor, Relay, sleep, startDownloads } from './editor.mts';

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

const relay = new Relay(Number(options.port));
await relay.start();
const downloads = await startDownloads(options.server);

const sshConfig = path.join(out, 'ssh_config');
fs.writeFileSync(sshConfig, ['with-key', 'with-password'].map(host => [
	`Host ${host}`,
	'  HostName 127.0.0.1',
	`  Port ${relay.port}`,
	`  User ${options.user}`,
	...(host === 'with-key' ? [`  IdentityFile ${path.resolve(options.key)}`, '  IdentitiesOnly yes'] : ['  PreferredAuthentications password,keyboard-interactive'])
].join('\n')).join('\n') + '\n');

function open(name: string, host: string, settings: Record<string, string | number>): Promise<Editor> {
	return Editor.open(name, {
		app: options.app,
		out,
		folder: `vscode-remote://ssh-remote+${host}/home/${options.user}/proj`,
		settings: {
			'remote.SSH.configFile': sshConfig,
			'remote.SSH.serverDownloadUrlTemplate': `${downloads}/server/\${commit}/\${os}-\${arch}.tar.gz`,
			'remote.SSH.verifyUnknownHosts': 'accept',
			'remote.SSH.serverInstallPath': { '*': `~/.ssh-e2e/${name === 'blocked' || name === 'missing' ? name : 'server'}` },
			...settings
		}
	});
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
		await editor.until('window without a connection', async () => await editor.page.locator('.monaco-dialog-box').count() === 0 && await editor.page.locator('#status\\.host').innerText({ timeout: 2000 }) === '');
	}],
};

let failures = 0;
for (const [name, [host, settings, run]] of Object.entries(tests)) {
	console.log(name);
	const editor = await open(name, host, settings);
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
