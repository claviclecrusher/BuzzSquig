/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the update on Windows: installs the editor, makes it look like an older build, offers it the
// same installer as the latest release, clicks "Update", and waits for the restarted editor.
//
//   node test/update/run.mts --setup <BuzzSquigUserSetup .exe> --out <folder for the editor, logs and pictures>
//
// Not as administrator: the editor does not update itself then. Playwright has to be resolvable (NODE_PATH works).

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { _electron }: typeof import('playwright-core') = createRequire(import.meta.url)('playwright-core');

const { values } = parseArgs({ options: { setup: { type: 'string' }, out: { type: 'string' } } });
const setup = path.resolve(values.setup!);
const out = path.resolve(values.out!);
const editor = path.join(out, 'editor');
const executable = path.join(editor, 'BuzzSquig.exe');
const productFile = path.join(editor, 'resources', 'app', 'product.json');

function powershell(command: string): string {
	return execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
}

/** The windows of the installed editor, one `<process id> <title>` each. */
function editorWindows(): string[] {
	return powershell(`Get-Process | Where-Object { $_.Path -eq '${executable}' -and $_.MainWindowTitle } | ForEach-Object { "$($_.Id) $($_.MainWindowTitle)" }`).split(/\r?\n/).filter(line => line);
}

function readProduct(): { commit: string; date: string; latestReleaseUrl: string } {
	return JSON.parse(fs.readFileSync(productFile, 'utf8'));
}

async function waitFor<T>(what: string, seconds: number, get: () => T | undefined | false): Promise<T> {
	for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1000)) {
		try {
			const result = get();
			if (result) {
				return result;
			}
		} catch {
			// for example a file that is being replaced
		}
	}
	throw new Error(`Timed out: ${what}`);
}

fs.mkdirSync(out, { recursive: true });
console.log('Installing');
execFileSync(setup, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/MERGETASKS=!runcode', `/DIR=${editor}`, `/LOG=${path.join(out, 'install.log')}`]);
const built = readProduct();

const requests: string[] = [];
const server = http.createServer((request, response) => {
	requests.push(request.url!);
	if (request.url === '/latest') {
		response.end(JSON.stringify({
			tag_name: `build-${built.commit}`,
			created_at: built.date,
			assets: [{
				name: path.basename(setup),
				browser_download_url: `${address}/setup`,
				digest: `sha256:${createHash('sha256').update(fs.readFileSync(setup)).digest('hex')}`
			}]
		}));
	} else {
		response.writeHead(200, { 'content-length': fs.statSync(setup).size });
		fs.createReadStream(setup).pipe(response);
	}
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

fs.writeFileSync(productFile, JSON.stringify({ ...built, commit: '0'.repeat(40), date: '2020-01-01T00:00:00Z', latestReleaseUrl: `${address}/latest` }));

try {
	console.log('Starting the older build');
	const profile = path.join(out, 'profile');
	fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
	fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({ 'update.enableWindowsBackgroundUpdates': false }));
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	const app = await _electron.launch({
		executablePath: executable,
		args: ['--no-sandbox', '--disable-gpu', `--user-data-dir=${profile}`, `--extensions-dir=${path.join(profile, 'extensions')}`],
		env: env as Record<string, string>,
		timeout: 60_000
	});
	const page = await app.firstWindow();
	const prompt = page.locator('.notifications-toasts .notification-list-item', { hasText: 'A new version of BuzzSquig is available' });
	await prompt.waitFor({ timeout: 60_000 });
	await sleep(1000);
	console.log(`Offered: ${await prompt.locator('.notification-list-item-message').innerText()}`);
	await page.screenshot({ path: path.join(out, '1-offered.png') });
	assert.deepStrictEqual(requests, ['/latest'], 'nothing is downloaded before the click');

	const oldProcess = app.process().pid!;
	const closed = new Promise<void>(resolve => app.process().once('exit', () => resolve()));
	await prompt.getByRole('button', { name: 'Update' }).click();
	await sleep(3000);
	await page.screenshot({ path: path.join(out, '2-installing.png') }).catch(() => { });
	await Promise.race([closed, sleep(300_000, undefined, { ref: false }).then(() => { throw new Error('The editor did not quit to update'); })]);
	console.log('The editor quit for the update');

	await waitFor('the new build is in place', 180, () => readProduct().commit === built.commit);
	console.log(`Updated to ${built.commit}`);
	const windows = await waitFor('the editor is open again', 120, () => {
		const found = editorWindows();
		return found.length > 0 && found;
	});
	assert.ok(!windows.some(window => window.startsWith(`${oldProcess} `)));
	assert.deepStrictEqual(requests, ['/latest', '/setup']);
	console.log(`Restarted: ${windows.join(', ')}`);

	// The arguments of the first start are kept, so the new one logs to the same profile
	assert.ok(fs.readdirSync(path.join(profile, 'logs')).length >= 2, 'the profile is kept');
	console.log('PASSED');
} catch (error) {
	console.error(error);
	console.error('requests', requests);
	try {
		console.error('windows', editorWindows());
		const logs = path.join(out, 'profile', 'logs');
		for (const folder of fs.readdirSync(logs)) {
			console.error(folder, fs.readFileSync(path.join(logs, folder, 'main.log'), 'utf8'));
		}
	} catch (e) {
		console.error(e);
	}
	process.exitCode = 1;
} finally {
	server.close();
	try {
		powershell(`Get-Process | Where-Object { $_.Path -eq '${executable}' } | Stop-Process -Force`);
	} catch {
		// nothing to stop
	}
}
process.exit();
