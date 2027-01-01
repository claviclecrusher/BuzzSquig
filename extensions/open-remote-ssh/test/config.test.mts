/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import * as fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-config-'));
after(() => fs.rmSync(home, { recursive: true }));
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.SSH_AUTH_SOCK;

/** Writes a file into the `.ssh` folder. */
function write(name: string, text: string): string {
	const file = path.join(home, '.ssh', name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	return file;
}

const settings: Record<string, unknown> = { verifyUnknownHosts: 'accept', connectTimeout: 10 };
const vscode = {
	EventEmitter: class { event = () => ({ dispose() { } }); fire() { } dispose() { } },
	ProgressLocation: {},
	// As in the editor, where the letter of a drive is in lower case.
	Uri: { file: (file: string) => ({ fsPath: file.replace(/^[A-Z]:/, drive => drive.toLowerCase()) }) },
	RemoteAuthorityResolverError: { NotAvailable: (message: string) => new Error(message) },
	commands: { executeCommand: async () => undefined },
	window: {
		withProgress: (_options: unknown, task: (progress: unknown) => unknown) => task({ report() { } }),
		showInputBox: async () => undefined,
		showErrorMessage: async () => undefined,
	},
	workspace: { getConfiguration: () => ({ get: (key: string, value: unknown) => settings[key] ?? value }) },
};
const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? vscode : load(request, ...rest);
const ssh2 = require('ssh2');
const { default: SSHConfiguration, isSSHConfigFile } = require('../out/ssh/sshConfig.js');
const { agentSocketOf } = require('../out/ssh/identityFiles.js');
const { default: SSHDestination } = require('../out/ssh/sshDestination.js');
const { RemoteSSHResolver } = require('../out/authResolver.js');
const { default: SSHConnection } = require('../out/ssh/sshConnection.js');

test('Include takes several files and patterns that also match folders', async () => {
	write('one', 'Host one\n');
	write('two', 'Host two\n');
	write('config.d/b', 'Host three\n  User b\n');
	write('config.d/a', 'Host three\n  User a\n');
	write('config.d/old/c', 'Host old\n');
	write('config', 'Include one two\nInclude config.d/*\nHost last\n');
	const config = await SSHConfiguration.loadFromFS();
	assert.deepStrictEqual({ hosts: config.getAllConfiguredHosts(), user: config.getHostConfiguration('three').User }, { hosts: ['one', 'two', 'three', 'last'], user: 'a' });
});

test('"none" turns off a jump host or program for all hosts', async () => {
	write('config', [
		'Host direct', '  ProxyJump none',
		'Host without', '  ProxyCommand none',
		'Host program', '  ProxyCommand nc %h %p',
		'Host *', '  ProxyJump jump', '  ProxyCommand other',
	].join('\n'));
	const config = await SSHConfiguration.loadFromFS();
	assert.deepStrictEqual(['direct', 'without', 'program', 'any'].map(host => {
		const { ProxyJump, ProxyCommand } = config.getHostConfiguration(host);
		return [ProxyJump, ProxyCommand];
	}), [[undefined, 'other'], [undefined, undefined], [undefined, 'nc %h %p'], ['jump', undefined]]);
});

test('a file that is included in a block counts only for the hosts of the block', async () => {
	write('work', 'User work\nPort 2222\nHost gpu*\n  IdentityFile gpu\nHost named\n  Port 1\n');
	write('config', 'Host *.work gpu1\n  Include work\n  User late\n  ServerAliveInterval 5\nHost *\n  User me\n');
	const config = await SSHConfiguration.loadFromFS();
	assert.deepStrictEqual(['a.work', 'gpu1', 'gpu2', 'named', 'home'].map(host => {
		const { User, Port, IdentityFile, ServerAliveInterval } = config.getHostConfiguration(host);
		return [User, Port, IdentityFile, ServerAliveInterval];
	}), [
		['work', '2222', undefined, '5'],
		['work', '2222', ['gpu'], '5'],
		['me', undefined, undefined, undefined],
		// It is named, so it can be connected to. OpenSSH does not find it.
		['me', '1', undefined, undefined],
		['me', undefined, undefined, undefined],
	]);
});

test('paths and the agent come from the environment as in OpenSSH', () => {
	process.env.NAZAR_TEST = '/from/%h';
	const inPath = (value: string) => SSHConfiguration.interpolatePath(value, { h: 'box' });
	const before = process.env.SSH_AUTH_SOCK;
	process.env.SSH_AUTH_SOCK = '/usual';
	const agents = [undefined, 'none', 'SSH_AUTH_SOCK', '$SSH_AUTH_SOCK', '$NAZAR_TEST', '$NAZAR_UNSET', '${NAZAR_TEST}/%h', '/own'].map(value => agentSocketOf(value, inPath));
	delete process.env.NAZAR_TEST;
	if (before === undefined) {
		delete process.env.SSH_AUTH_SOCK;
	} else {
		process.env.SSH_AUTH_SOCK = before;
	}
	assert.deepStrictEqual([...agents, inPath('${NAZAR_UNSET}/%h')],
		['/usual', undefined, '/usual', '/usual', '/from/%h', undefined, '/from/%h/box', '/own', '${NAZAR_UNSET}/box']);
});

test('addresses, also of IPv6', () => {
	assert.deepStrictEqual(['name@host:2222', 'host', 'name@[fe80::1]:2222', 'name@fe80::1', '[fe80::1]'].map(address => {
		const destination = SSHDestination.parse(address);
		return [destination.hostname, destination.user, destination.port, destination.toString()];
	}), [
		['host', 'name', 2222, 'name@host:2222'],
		['host', undefined, undefined, 'host'],
		['fe80::1', 'name', 2222, 'name@[fe80::1]:2222'],
		['fe80::1', 'name', undefined, 'name@fe80::1'],
		['fe80::1', undefined, undefined, 'fe80::1'],
	]);
});

test('the configuration file is known by its path, also on a drive of Windows', () => {
	settings.configFile = 'C:\\Users\\me\\.ssh\\config';
	try {
		assert.deepStrictEqual(['C:\\Users\\me\\.ssh\\config', 'C:\\Users\\me\\config'].map(file => isSSHConfigFile(vscode.Uri.file(file))), [true, false]);
	} finally {
		delete settings.configFile;
	}
});

const keys = new Map<string, string>();

/** Makes a key in the `.ssh` folder. With `hasPublicFile` it is read faster. */
function makeKey(name: string, hasPublicFile = false): void {
	const key = ssh2.utils.generateKeyPairSync('ed25519');
	write(name, key.private);
	if (hasPublicFile) {
		write(`${name}.pub`, key.public);
	}
	keys.set(ssh2.utils.parseKey(key.public).getPublicSSH().toString('base64'), name);
}

/** Connects to `address` with the configuration that `config` makes for the port of a server, which refuses everything. Returns what was tried there. */
async function attempts(config: (port: number) => string, address: (port: number) => string): Promise<string[]> {
	const seen: string[] = [];
	const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, (client: import('ssh2').Connection) => {
		client.on('error', () => { });
		client.on('authentication', context => {
			seen.push(context.method === 'publickey' ? keys.get(context.key.data.toString('base64'))! : `${context.method} ${context.username}`);
			context.reject(['publickey', 'password']);
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	try {
		const { port } = server.address() as AddressInfo;
		write('config', config(port));
		const resolver = new RemoteSSHResolver({ secrets: { get: async () => undefined, delete: async () => { } } }, { trace() { }, info() { }, error() { } }, {});
		await assert.rejects(resolver.resolve(`ssh-remote+${SSHDestination.parse(address(port)).toEncodedString()}`, { resolveAttempt: 1 }));
		return seen;
	} finally {
		server.close();
	}
}

test('the user and port of the address go before the configuration, and keys are tried in its order', { timeout: 20_000 }, async () => {
	makeKey('first');
	makeKey('second', true);
	const seen = await attempts(() => 'Host lab\n  HostName 127.0.0.1\n  Port 1\n  User song\n  IdentityFile ~/.ssh/first\n  IdentityFile ~/.ssh/second\n', port => `root@lab:${port}`);
	assert.deepStrictEqual(seen, ['none root', 'first', 'second']);
});

test('a jump host has its own keys and ways to log in', { timeout: 20_000 }, async () => {
	makeKey('jump-me');
	makeKey('lab-root');
	const seen = await attempts(port => [
		'Host jump', '  HostName 127.0.0.1', `  Port ${port}`, '  User me', '  PreferredAuthentications publickey',
		'Host lab', '  HostName 10.0.0.1', '  User root', '  ProxyJump jump', '  PreferredAuthentications password',
		'Host *', '  IdentityFile ~/.ssh/%n-%r',
	].join('\n'), () => 'lab');
	assert.deepStrictEqual(seen, ['none me', 'jump-me']);
});

test('a file for the key of each host is found', { timeout: 20_000 }, async () => {
	const { public: recorded } = ssh2.utils.generateKeyPairSync('ed25519');
	write('known/box', `box ${recorded.split(' ').slice(0, 2).join(' ')}\n`);
	const seen = await attempts(port => `Host lab\n  HostName 127.0.0.1\n  Port ${port}\n  HostKeyAlias box\n  UserKnownHostsFile ~/.ssh/known/%k\n`, () => 'lab');
	// The server has another key than the recorded one, so nothing is sent to it.
	assert.deepStrictEqual({ seen, files: fs.readdirSync(path.join(home, '.ssh', 'known')) }, { seen: [], files: ['box'] });
});

test('a character that the server sends in two pieces arrives as one', { timeout: 20_000 }, async () => {
	const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, (client: import('ssh2').Connection) => {
		client.on('error', () => { });
		client.on('authentication', context => context.accept());
		client.on('session', accept => accept().on('exec', acceptExec => {
			const channel = acceptExec();
			const text = Buffer.from('/home/가');
			channel.write(text.subarray(0, -1));
			channel.stderr.write(text.subarray(0, -1));
			setTimeout(() => {
				channel.stderr.write(text.subarray(-1));
				channel.write(text.subarray(-1));
				channel.exit(0);
				channel.end();
			}, 50);
		}));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const connection = new SSHConnection({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, username: 'me' });
	try {
		const expected = { stdout: '/home/가', stderr: '/home/가' };
		assert.deepStrictEqual([await connection.exec('pwd'), await connection.execPartial('pwd', () => false)], [expected, expected]);
	} finally {
		await connection.close();
		server.close();
	}
});
