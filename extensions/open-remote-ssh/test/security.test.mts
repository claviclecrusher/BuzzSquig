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

test('a host that is recorded with keys of other types is told from one that is not recorded', () => {
	const entry = (hostsPattern: string, keyType: string, revoked = false) => ({ hostsPattern, keyType, keyBase64: 'AAAA', revoked, file: 'known_hosts', line: 0 });
	const entries = [entry('server', 'ssh-rsa'), entry('other', 'ssh-ed25519'), entry('server', 'ecdsa-sha2-nistp256', true)];
	const types = (host: string) => ({ verdict: matchHostKey(entries, host, 22, 'ssh-ed25519', 'BBBB').status, others: findOtherTypes(entries, host, 22, 'ssh-ed25519').map(({ keyType }: { keyType: string }) => keyType) });
	assert.deepStrictEqual({ server: types('server'), unknown: types('unknown') }, { server: { verdict: 'unknown', others: ['ssh-rsa'] }, unknown: { verdict: 'unknown', others: [] } });
});

test('a server that was not built with the editor is not installed', { skip: process.platform !== 'linux' }, async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-checksum-'));
	const commit = 'b'.repeat(40);
	const server = path.join(home, 'server');
	fs.mkdirSync(path.join(server, 'bin'), { recursive: true });
	fs.writeFileSync(path.join(server, 'product.json'), `{\n\t"commit": "${commit}",\n}`);
	fs.writeFileSync(path.join(server, 'bin', 'fake-server'), '#!/bin/sh\necho "Extension host agent listening on 12345"\nsleep 1\n', { mode: 0o755 });
	execFileSync('tar', ['-czf', 'server.tar.gz', 'server'], { cwd: home });
	const archive = fs.readFileSync(path.join(home, 'server.tar.gz'));
	const downloads = http.createServer((_request, response) => response.end(archive)).listen(0, '127.0.0.1');
	await new Promise(resolve => downloads.once('listening', resolve));
	const install = async (name: string, serverChecksum: string | undefined) => {
		const data = path.join(home, name);
		const script = generateBashInstallScript({
			id: 'test', quality: 'stable', version: '1.0.0', commit, extensionIds: [], envVariables: [], sendEnvVars: {}, useSocketPath: false,
			serverApplicationName: 'fake-server', serverDataFolderName: 'unused', serverDownloadUrlTemplate: `http://127.0.0.1:${(downloads.address() as AddressInfo).port}/server`, customInstallPath: data,
			serverValidation: 'strict', localServerDownload: 'off', serverPlatform: 'linux', serverArch: 'x64', serverChecksum, scriptPreventExit: false,
		});
		const child = spawn('bash', ['-c', script], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home, no_proxy: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'ignore'] });
		let output = '';
		child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
		await new Promise(resolve => child.on('exit', resolve));
		return { exitCode: /exitCode==(.*)==/.exec(output)?.[1], refused: /^Error: the downloaded server is not the one that was built with this editor/m.test(output), installed: fs.existsSync(path.join(data, 'bin', commit)) };
	};
	try {
		assert.deepStrictEqual({
			same: await install('same', crypto.createHash('sha256').update(archive).digest('hex')),
			other: await install('other', '0'.repeat(64)),
			unknown: await install('unknown', undefined),
		}, {
			same: { exitCode: '0', refused: false, installed: true },
			other: { exitCode: '1', refused: true, installed: false },
			unknown: { exitCode: '0', refused: false, installed: true },
		});
	} finally {
		downloads.close();
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('the log does not have the connection token', () => {
	assert.deepStrictEqual(['exitCode==0==\nconnectionToken==0123abcd==\nlogFile==x==', '$ct="0f-1a"\n$x="1"'].map(withoutToken), ['exitCode==0==\nconnectionToken==***==\nlogFile==x==', '$ct="***"\n$x="1"']);
});
