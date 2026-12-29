/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the update from BuzzSquig, the name until December 2026, to Nazar on Windows: installs a released
// BuzzSquig, offers it this build in the way a release does, clicks "Update", and checks that Nazar took its place, with
// the settings, the keys and the extensions.
//
//   node test/update/rename.mts --old <BuzzSquigUserSetup .exe> --setup <NazarUserSetup .exe> --commit <commit of the setup>
//       --out <folder for the editor, logs and pictures>
//
// It uses the default folders of the user, so run it as a user made for the test, and not as administrator.
// Playwright has to be resolvable (NODE_PATH works).

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const { _electron }: typeof import('playwright-core') = createRequire(import.meta.url)('playwright-core');

const { values } = parseArgs({ options: { old: { type: 'string' }, setup: { type: 'string' }, commit: { type: 'string' }, out: { type: 'string' } } });
const setup = path.resolve(values.setup!);
const out = path.resolve(values.out!);
const editor = path.join(out, 'editor');
const productFile = path.join(editor, 'resources', 'app', 'product.json');
const roaming = process.env.APPDATA!;

function powershell(command: string): string {
	return execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
}

function readProduct(): { commit: string; nameShort: string } {
	return JSON.parse(fs.readFileSync(productFile, 'utf8'));
}

async function waitFor(what: string, seconds: number, isDone: () => boolean): Promise<void> {
	for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1000)) {
		try {
			if (isDone()) {
				console.log(what);
				return;
			}
		} catch {
			// for example a file that is being replaced
		}
	}
	throw new Error(`Timed out: ${what}`);
}

function launch(name: string) {
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	return _electron.launch({ executablePath: path.join(editor, name), args: ['--no-sandbox', '--disable-gpu'], env: env as Record<string, string>, timeout: 60_000 });
}

function stopEditors(): void {
	powershell(`Get-Process | Where-Object { $_.Path -like '${editor}\\*' } | Stop-Process -Force`);
}

fs.mkdirSync(out, { recursive: true });
console.log('Installing BuzzSquig');
execFileSync(path.resolve(values.old!), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/MERGETASKS=!runcode,desktopicon', `/DIR=${editor}`]);
const desktop = powershell(`[Environment]::GetFolderPath('Desktop')`);
const programs = powershell(`[Environment]::GetFolderPath('Programs')`);
assert.ok(fs.existsSync(path.join(desktop, 'BuzzSquig.lnk')), 'BuzzSquig has a desktop icon');

const server = http.createServer((request, response) => {
	if (request.url === '/latest') {
		const digest = `sha256:${createHash('sha256').update(fs.readFileSync(setup)).digest('hex')}`;
		response.end(JSON.stringify({
			tag_name: `build-${values.commit}`,
			created_at: new Date().toISOString(),
			// Both names of the one installer, as the build workflow publishes them
			assets: ['BuzzSquig', 'Nazar'].map(name => ({ name: path.basename(setup).replace('Nazar', name), browser_download_url: `${address}/${name}`, digest }))
		}));
	} else {
		response.writeHead(200, { 'content-length': fs.statSync(setup).size });
		fs.createReadStream(setup).pipe(response);
	}
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
fs.writeFileSync(productFile, JSON.stringify({ ...readProduct(), commit: '0'.repeat(40), date: '2020-01-01T00:00:00Z', latestReleaseUrl: `${address}/latest` }));

try {
	const settings = '{ "workbench.startupEditor": "none", "editor.fontSize": 17 }';
	fs.mkdirSync(path.join(roaming, 'BuzzSquig', 'User'), { recursive: true });
	fs.writeFileSync(path.join(roaming, 'BuzzSquig', 'User', 'settings.json'), settings);
	fs.mkdirSync(path.join(os.homedir(), '.buzzsquig', 'extensions'), { recursive: true });
	fs.writeFileSync(path.join(os.homedir(), '.buzzsquig', 'extensions', 'of-the-user.txt'), 'kept');

	console.log('Starting BuzzSquig');
	const before = await launch('BuzzSquig.exe');
	const page = await before.firstWindow();
	const prompt = page.locator('.notifications-toasts .notification-list-item', { hasText: 'A new version of BuzzSquig is available' });
	await prompt.waitFor({ timeout: 90_000 });
	const encrypted = await before.evaluate(({ safeStorage }) => safeStorage.encryptString('an API key').toString('base64'));
	await page.screenshot({ path: path.join(out, 'rename-1-offered.png') });
	const closed = new Promise<void>(resolve => before.process().once('exit', () => resolve()));
	await prompt.getByRole('button', { name: 'Update' }).click();
	await Promise.race([closed, sleep(300_000, undefined, { ref: false }).then(() => { throw new Error('The editor did not quit to update'); })]);

	await waitFor('Nazar is in place', 180, () => readProduct().commit === values.commit && readProduct().nameShort === 'Nazar');
	await waitFor('Nazar is open', 120, () => !!powershell(`Get-Process | Where-Object { $_.Path -eq '${path.join(editor, 'Nazar.exe')}' -and $_.MainWindowTitle } | ForEach-Object { $_.Id }`));
	const find = () => ({
		editor: fs.readdirSync(editor).filter(name => /buzzsquig/i.test(name)),
		bin: fs.readdirSync(path.join(editor, 'bin')).sort(),
		desktop: fs.readdirSync(desktop).filter(name => name.endsWith('.lnk') && /buzzsquig|nazar/i.test(name)),
		programs: fs.readdirSync(programs, { recursive: true }).map(String).filter(name => /buzzsquig|nazar/i.test(name)).sort(),
		roaming: fs.readdirSync(roaming).filter(name => /buzzsquig|nazar/i.test(name)),
		home: fs.readdirSync(os.homedir()).filter(name => /buzzsquig|nazar/i.test(name)).sort(),
		settings: fs.readFileSync(path.join(roaming, 'Nazar', 'User', 'settings.json'), 'utf8'),
		extension: fs.readFileSync(path.join(os.homedir(), '.nazar', 'extensions', 'of-the-user.txt'), 'utf8'),
	});
	const expected = {
		editor: [],
		bin: ['nazar', 'nazar.cmd'],
		desktop: ['Nazar.lnk'],
		programs: ['Nazar', path.join('Nazar', 'Nazar.lnk')],
		roaming: ['Nazar'],
		home: ['.nazar', '.nazar-shared'],
		settings,
		extension: 'kept',
	};
	// Nazar takes the data over while it starts. Without an end to that the comparison below says what is different.
	await waitFor('Nazar has taken over the data', 60, () => isDeepStrictEqual(find(), expected)).catch(error => console.error(error));
	await sleep(2000);
	stopEditors();
	await sleep(3000);
	const left = find();
	console.log(left);
	assert.deepStrictEqual(left, expected);

	const after = await launch('Nazar.exe');
	const window = await after.firstWindow();
	await window.locator('.monaco-workbench .part.statusbar').waitFor({ timeout: 60_000 });
	const decrypted = await after.evaluate(({ safeStorage }, text) => safeStorage.decryptString(Buffer.from(text, 'base64')), encrypted);
	assert.strictEqual(decrypted, 'an API key', 'the keys can still be read');
	await window.screenshot({ path: path.join(out, 'rename-2-nazar.png') });
	console.log('PASSED');
} catch (error) {
	console.error(error);
	process.exitCode = 1;
} finally {
	server.close();
	try {
		stopEditors();
	} catch {
		// nothing to stop
	}
}
process.exit();
