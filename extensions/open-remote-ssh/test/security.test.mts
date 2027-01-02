/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import Module, { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? {} : load(request, ...rest);
const { generateBashInstallScript } = require('../out/serverSetup.js');
const { withoutToken } = require('../out/common/logger.js');
const { findOtherTypes, matchHostKey } = require('../out/ssh/knownHosts.js');

/** The command lines of all processes, which every user of a Linux machine can read. */
function commandLines() {
	return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(pid => {
		try {
			return fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1');
		} catch {
			return '';
		}
	});
}

test('the connection token is in no command line while the server starts', { skip: process.platform !== 'linux' }, async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-token-'));
	const commit = 'a'.repeat(40);
	const server = path.join(home, 'data', 'bin', commit);
	fs.mkdirSync(path.join(server, 'bin'), { recursive: true });
	fs.writeFileSync(path.join(server, 'product.json'), `{\n\t"commit": "${commit}",\n}`);
	fs.writeFileSync(path.join(server, 'bin', 'fake-server'), '#!/bin/sh\necho "Extension host agent listening on 12345"\nsleep 3\n', { mode: 0o755 });
	const script = generateBashInstallScript({
		id: 'test', quality: 'stable', version: '1.0.0', commit, extensionIds: [], envVariables: [], sendEnvVars: {}, useSocketPath: false,
		serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: 'https://localhost/none', customInstallPath: path.join(home, 'data'),
		serverValidation: 'strict', localServerDownload: 'off', serverPlatform: 'linux', serverArch: 'x64', scriptPreventExit: false,
	});
	try {
		// The way it gets to the server: see installCodeServer.
		const encoded = Buffer.from(script).toString('base64');
		const child = spawn('bash', ['-c', `echo ${encoded} | base64 -d | bash -l`], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home }, stdio: ['ignore', 'pipe', 'inherit'] });
		const seen = new Set<string>();
		const timer = setInterval(() => commandLines().forEach(line => seen.add(line)), 20);
		let output = '';
		child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
		await new Promise(resolve => child.on('exit', resolve));
		clearInterval(timer);
		const token = /connectionToken==(.*)==/.exec(output)?.[1];
		assert.ok(token && token.length >= 32, output);
		const readable = [...seen].map(line => line + (/echo ([A-Za-z0-9+/=]+) \| base64/.exec(line)?.[1] ?? '').replace(/.+/, text => Buffer.from(text, 'base64').toString()));
		assert.deepStrictEqual({ watched: readable.some(line => line.includes('base64 -d')), leaked: readable.some(line => line.includes(token)) }, { watched: true, leaked: false });
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('the variables of SendEnv arrive as they are', { skip: process.platform !== 'linux' }, () => {
	const sendEnvVars = { FIRST: 'p$HOME$$x', SECOND: 'C:\\folder\\', THIRD: '`echo run`', FOURTH: `it's "quoted"` };
	const script = generateBashInstallScript({
		id: 'test', quality: 'stable', version: '1.0.0', commit: 'c'.repeat(40), extensionIds: [], envVariables: [], sendEnvVars, useSocketPath: false,
		serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: 'https://localhost/none',
		serverValidation: 'strict', localServerDownload: 'off', serverPlatform: 'linux', serverArch: 'x64', scriptPreventExit: false,
	});
	const start = script.slice(0, script.indexOf('TMP_DIR='));
	const names = Object.keys(sendEnvVars);
	assert.deepStrictEqual(execFileSync('bash', ['-c', `${start}\nprintf '%s\\n' ${names.map(name => `"$${name}"`).join(' ')}`], { encoding: 'utf8' }).split('\n').slice(1, -1), Object.values(sendEnvVars));
});

test('of the servers of earlier versions the last three stay, and those that can still run', { skip: process.platform !== 'linux' }, async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-old-'));
	const data = path.join(home, 'my data');
	const commitOf = (digit: string) => digit.repeat(40);
	/** Makes the server of a version that was used `days` ago. */
	const addServer = (name: string, days: number) => {
		const folder = path.join(data, 'bin', name);
		fs.mkdirSync(path.join(folder, 'bin'), { recursive: true });
		fs.writeFileSync(path.join(folder, 'bin', 'fake-server'), '#!/bin/sh\necho "Extension host agent listening on 12345"\nsleep 5\n', { mode: 0o755 });
		fs.writeFileSync(path.join(folder, 'product.json'), '{}');
		const time = Date.now() / 1000 - days * 86400;
		fs.utimesSync(folder, time, time);
		return folder;
	};
	// The one that connects was installed first of all.
	['1', '2', '3', '4', '5', '6', '7'].forEach((digit, index) => addServer(commitOf(digit), digit === '1' ? 90 : index));
	addServer('my-own-server', 80);
	addServer(`.${commitOf('8')}.old`, 80);
	const state = (digit: string, host: string, days: number) => {
		const file = path.join(data, `.${commitOf(digit)}.${host}.pid`);
		fs.writeFileSync(file, '1');
		fs.utimesSync(file, Date.now() / 1000 - days * 86400, Date.now() / 1000 - days * 86400);
	};
	state('4', os.hostname(), 3);
	state('5', 'node-1', 3);
	state('6', 'node-1', 60);
	const running = spawn(path.join(data, 'bin', commitOf('7'), 'bin', 'fake-server'), { stdio: 'ignore' });
	const script = generateBashInstallScript({
		id: 'test', quality: 'stable', version: '1.0.0', commit: commitOf('1'), extensionIds: [], envVariables: [], sendEnvVars: {}, useSocketPath: false,
		serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: 'https://localhost/none', customInstallPath: data,
		serverValidation: 'strict', localServerDownload: 'off', serverPlatform: 'linux', serverArch: 'x64', scriptPreventExit: false,
	});
	try {
		const output = execFileSync('bash', ['-c', script], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
		// They are removed in the background.
		for (let attempt = 0; attempt < 50 && fs.readdirSync(path.join(data, 'bin')).some(name => name.endsWith('.old')); attempt++) {
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		assert.deepStrictEqual({
			exitCode: /exitCode==(.*)==/.exec(output)?.[1],
			servers: fs.readdirSync(path.join(data, 'bin')).sort(),
			state: fs.readdirSync(data).filter(name => /^\.[2-9]/.test(name)).map(name => name[1]),
		}, {
			exitCode: '0',
			servers: [...['1', '2', '3', '5', '7'].map(commitOf), 'my-own-server'],
			state: ['5'],
		});
	} finally {
		running.kill();
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('a folder for the server can have a space in its name, and the server that runs there is found again', { skip: process.platform !== 'linux' }, async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-space-'));
	const commit = 'd'.repeat(40);
	const data = path.join(home, 'my data');
	fs.mkdirSync(path.join(data, 'bin', commit, 'bin'), { recursive: true });
	fs.writeFileSync(path.join(data, 'bin', commit, 'bin', 'fake-server'), '#!/bin/sh\nfor argument; do echo "$argument" >> "$HOME/arguments"; done\necho "Extension host agent listening on 12345"\nsleep 5\n', { mode: 0o755 });
	const script = generateBashInstallScript({
		id: 'test', quality: 'stable', version: '1.0.0', commit, extensionIds: ['a.b', 'c.d'], envVariables: [], sendEnvVars: {}, useSocketPath: false,
		serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: 'https://localhost/none', customInstallPath: data,
		serverValidation: 'strict', localServerDownload: 'off', serverPlatform: 'linux', serverArch: 'x64', scriptPreventExit: false,
	});
	try {
		const run = () => /connectionToken==(.*)==/.exec(execFileSync('bash', ['-c', script], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1];
		const token = run();
		assert.deepStrictEqual({ isStarted: token?.length === 32, again: run() === token, arguments: fs.readFileSync(path.join(home, 'arguments'), 'utf8').split('\n').slice(0, -1) }, {
			isStarted: true, again: true, arguments: [
				'--start-server', '--host=127.0.0.1', '--port=0', `--server-data-dir=${data}`, '--install-extension', 'a.b', '--install-extension', 'c.d',
				'--connection-token-file', path.join(data, `.${commit}.${os.hostname()}.token`), '--telemetry-level', 'off', '--enable-remote-auto-shutdown', '--accept-server-license-terms',
			]
		});
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('a host that is recorded with keys of other types is told from one that is not recorded', () => {
	const entry = (hostsPattern: string, keyType: string, revoked = false) => ({ hostsPattern, keyType, keyBase64: 'AAAA', revoked, file: 'known_hosts', line: 0 });
	const entries = [entry('server', 'ssh-rsa'), entry('other', 'ssh-ed25519'), entry('server', 'ecdsa-sha2-nistp256', true)];
	const types = (host: string) => ({ verdict: matchHostKey(entries, host, 22, 'ssh-ed25519', 'BBBB').status, others: findOtherTypes(entries, host, 22, 'ssh-ed25519').map(({ keyType }: { keyType: string }) => keyType) });
	assert.deepStrictEqual({ server: types('server'), unknown: types('unknown') }, { server: { verdict: 'unknown', others: ['ssh-rsa'] }, unknown: { verdict: 'unknown', others: [] } });
});

test('a server that was not built with the editor or is incomplete is not installed', { skip: process.platform !== 'linux' }, async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-checksum-'));
	const commit = 'b'.repeat(40);
	const server = path.join(home, 'server');
	fs.mkdirSync(path.join(server, 'bin'), { recursive: true });
	fs.writeFileSync(path.join(server, 'product.json'), `{\n\t"commit": "${commit}",\n}`);
	fs.writeFileSync(path.join(server, 'bin', 'fake-server'), '#!/bin/sh\necho "Extension host agent listening on 12345"\nsleep 1\n', { mode: 0o755 });
	execFileSync('tar', ['-czf', 'server.tar.gz', 'server'], { cwd: home });
	const archive = fs.readFileSync(path.join(home, 'server.tar.gz'));
	const incomplete = archive.subarray(0, archive.length - 40);
	const downloads = http.createServer((request, response) => response.end(request.url === '/incomplete' ? incomplete : archive)).listen(0, '127.0.0.1');
	await new Promise(resolve => downloads.once('listening', resolve));
	const checksum = crypto.createHash('sha256').update(archive).digest('hex');
	// Counts how often the archive is unpacked
	const tools = path.join(home, 'tools');
	fs.mkdirSync(tools);
	const tar = execFileSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
	fs.writeFileSync(path.join(tools, 'tar'), `#!/bin/sh\necho tar >> "$HOME/tar-calls"\nexec ${tar} "$@"\n`, { mode: 0o755 });
	const install = async (name: string, serverChecksum: string | undefined, file = 'server', withoutChecksumTool = false) => {
		fs.writeFileSync(path.join(home, 'tar-calls'), '');
		const data = path.join(home, name);
		const script = generateBashInstallScript({
			id: 'test', quality: 'stable', version: '1.0.0', commit, extensionIds: [], envVariables: [], sendEnvVars: {}, useSocketPath: false,
			serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: `http://127.0.0.1:${(downloads.address() as AddressInfo).port}/${file}`, customInstallPath: data,
			serverValidation: 'strict', localServerDownload: 'off', serverPlatform: 'linux', serverArch: 'x64', serverChecksum, scriptPreventExit: false,
		});
		const hidden = withoutChecksumTool ? 'command() { case "$2" in sha256sum | shasum | openssl) return 1;; esac; builtin command "$@"; }\n' : '';
		const child = spawn('bash', ['-c', hidden + script], { env: { ...process.env, PATH: `${tools}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: home, no_proxy: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'ignore'] });
		let output = '';
		child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
		await new Promise(resolve => child.on('exit', resolve));
		return { exitCode: /exitCode==(.*)==/.exec(output)?.[1], refused: /^Error: the downloaded server is not the one that was built with this editor/m.test(output), corrupt: /^Error: the downloaded server archive is corrupt/m.test(output), unpacked: fs.readFileSync(path.join(home, 'tar-calls'), 'utf8').split('\n').length - 1, installed: fs.existsSync(path.join(data, 'bin', commit)) };
	};
	try {
		assert.deepStrictEqual({
			same: await install('same', checksum),
			other: await install('other', '0'.repeat(64)),
			unknown: await install('unknown', undefined),
			incomplete: await install('incomplete', checksum, 'incomplete'),
			noTool: await install('noTool', checksum, 'server', true),
			noToolIncomplete: await install('noToolIncomplete', checksum, 'incomplete', true),
		}, {
			same: { exitCode: '0', refused: false, corrupt: false, unpacked: 1, installed: true },
			other: { exitCode: '1', refused: true, corrupt: false, unpacked: 1, installed: false },
			unknown: { exitCode: '0', refused: false, corrupt: false, unpacked: 2, installed: true },
			incomplete: { exitCode: '1', refused: false, corrupt: true, unpacked: 1, installed: false },
			noTool: { exitCode: '0', refused: false, corrupt: false, unpacked: 2, installed: true },
			noToolIncomplete: { exitCode: '1', refused: false, corrupt: true, unpacked: 1, installed: false },
		});
	} finally {
		downloads.close();
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('an installation that waits for the server from this computer ends with the connection', { skip: process.platform !== 'linux', timeout: 20_000 }, async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-gone-'));
	const script = generateBashInstallScript({
		id: 'test', quality: 'stable', version: '1.0.0', commit: 'e'.repeat(40), extensionIds: [], envVariables: [], sendEnvVars: {}, useSocketPath: false,
		serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: 'https://localhost/none', customInstallPath: home,
		serverValidation: 'strict', localServerDownload: 'always', serverPlatform: 'linux', serverArch: 'x64', scriptPreventExit: false,
	});
	const child = spawn('bash', ['-c', script], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home }, stdio: ['ignore', 'pipe', 'ignore'] });
	try {
		const ended = new Promise(resolve => child.on('exit', resolve));
		let output = '';
		await new Promise<void>(resolve => child.stdout.setEncoding('utf8').on('data', chunk => (output += chunk).includes('local-download-request-end') && resolve()));
		child.stdout.destroy();
		await ended;
	} finally {
		child.kill();
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('the log does not have the connection token', () => {
	assert.deepStrictEqual(['exitCode==0==\nconnectionToken==0123abcd==\nlogFile==x==', '$ct="0f-1a"\n$x="1"'].map(withoutToken), ['exitCode==0==\nconnectionToken==***==\nlogFile==x==', '$ct="***"\n$x="1"']);
});
