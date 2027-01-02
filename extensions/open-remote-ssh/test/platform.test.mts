/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
const vscode = {
	version: '1.0.0',
	env: { appRoot: path.join(import.meta.dirname, '../../..') },
	workspace: { getConfiguration: () => ({ get: (_key: string, value: unknown) => value }) },
};
loader._load = (request, ...rest) => request === 'vscode' ? vscode : load(request, ...rest);
const { detectPlatform, installCodeServer } = require('../out/serverSetup.js');
const { bashCommand } = require('../out/ssh/bashCommand.js');

/** What is found on a host where `exec` runs the commands, and how many it takes. */
async function detect(exec: (command: string) => { stdout: string; stderr: string }, platform?: string) {
	let commands = 0;
	const { detectedPlatform, detectedArch, detectedShell } = await detectPlatform({
		exec: async (command: string) => {
			commands++;
			return exec(command);
		}
	}, platform, { trace() { } });
	return `${detectedPlatform} ${detectedArch} ${detectedShell} ${commands}`;
}

const uname = (command: string, kernel: string, machine: string) => command.replace('$(uname -s)', kernel).replace('$(uname -m)', machine);

/** A POSIX shell, after `banner`, which a login file prints. */
const posix = (kernel: string, machine: string, banner = '') => (command: string) =>
	({ stdout: banner + /echo "(?<text>.*)"/.exec(uname(command, kernel, machine).replace('$PSHOME', ''))!.groups!.text + '\n', stderr: '' });

test('the platform of a host, with one command where the shell allows it', async () => {
	assert.deepStrictEqual({
		linux: await detect(posix('Linux', 'x86_64')),
		linuxGiven: await detect(posix('Linux', 'aarch64'), 'linux'),
		macos: await detect(posix('Darwin', 'arm64')),
		banner: await detect(posix('Linux', 'x86_64', '===== Welcome ~song =====\r\n')),
		bannerWithoutLineEnd: await detect(posix('Linux', 'x86_64', 'Welcome==')),
		gitBashOnWindows: await detect(posix('MINGW64_NT-10.0', 'x86_64')),
		cmd: await detect(command => ({ stdout: command.slice('echo '.length).replace('%COMSPEC%', 'C:\\Windows\\system32\\cmd.exe') + '\r\n', stderr: '' })),
		// `uname` is no command there, and then nothing is printed
		powershell: await detect(command => /uname/.test(command) ? { stdout: '', stderr: 'uname: not recognized' } : { stdout: command.slice('echo "'.length, -1).replace('$PSHOME', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0') + '\r\n', stderr: '' }),
	}, {
		linux: 'linux x64 bash 1',
		linuxGiven: 'linux arm64 bash 1',
		macos: 'darwin arm64 bash 1',
		banner: 'linux x64 bash 1',
		bannerWithoutLineEnd: 'linux x64 bash 1',
		gitBashOnWindows: 'windows x64 bash 1',
		cmd: 'windows x64 cmd 2',
		powershell: 'windows x64 powershell 2',
	});
});

for (const [shell, ...args] of [['sh'], ['bash'], ['dash'], ['zsh'], ['ksh'], ['fish'], ['busybox', 'sh'], ['tcsh'], ['bsd-csh']]) {
	test(`the platform of this computer, asked with ${shell}`, { skip: process.platform !== 'linux' || !!spawnSync(shell, [...args, '-c', 'true']).error }, async () => {
		const found = await detect(command => spawnSync(shell, [...args, '-c', command], { encoding: 'utf8' }));
		assert.match(found, /csh/.test(shell) ? /^linux (x64|arm64) bash 4$/ : /^linux (x64|arm64) bash 1$/);
		const command = bashCommand('for word; do\n\techo "$(echo "$word")!"\ndone', { args: `'a b' c` });
		assert.strictEqual(spawnSync(shell, [...args, '-c', command], { encoding: 'utf8' }).stdout, 'a b!\nc!\n');
	});
}

test('a login file that replaces bash with another shell does not keep the server from starting', async () => {
	const shells: (string | undefined)[] = [];
	const { listeningOn } = await installCodeServer({
		exec: async (command: string) => posix('Linux', 'x86_64')(command),
		execPartial: async (command: string) => {
			const { script, shell } = /^echo (?<script>.*) \| tr -d ' ' \| base64 -d \| (?<shell>.*)$/.exec(command)!.groups!;
			shells.push(shell);
			const id = /echo "(?<id>\w+): running"/.exec(Buffer.from(script.replaceAll(' ', ''), 'base64').toString())!.groups!.id;
			return { stdout: shell === 'bash' ? `${id}: running\n${id}: start\nexitCode==0==\nlisteningOn==1234==\n${id}: end\n` : '', stderr: '' };
		},
	}, { extensionIds: [], envVariables: [], sendEnvVars: {}, serverVersion: 'match', useSocketPath: false, localServerDownload: 'off' }, { trace() { }, info() { } }, () => { });
	assert.deepStrictEqual({ shells, listeningOn }, { shells: ['bash -l', 'bash'], listeningOn: 1234 });
});
