/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the tests with keys and clicks share: the SSH server, the folder that is worked on, and the chat panel.

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { startDownloads, until } from '../../../open-remote-ssh/test/e2e/editor.mts';

/** The SSH server on 127.0.0.1, as the options of the tests give it. */
export interface SshOptions {
	readonly port?: string;
	readonly user?: string;
	/** The file of the private key. */
	readonly key?: string;
}

/** Runs a command on the server and returns what it prints. */
export type Ssh = (command: string, input?: string) => string;

/** `out` is the folder of the test, for the key of the server. */
export function sshTo({ port, user, key }: SshOptions, out: string): Ssh {
	return (command, input = '') => execFileSync('ssh', ['-i', path.resolve(key!), '-p', port!, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${path.join(out, 'known_hosts_of_the_test')}`, '-o', 'LogLevel=ERROR',
		`${user}@127.0.0.1`, command], { input, encoding: 'utf8' });
}

/** The settings with which the editor connects to the server as `host`, and gets the remote server from `archive` into ~/.ssh-e2e/`name`. */
export async function sshSettings(host: string, name: string, { port, user, key }: SshOptions, archive: string, out: string): Promise<Record<string, unknown>> {
	const config = path.join(out, 'ssh_config');
	fs.writeFileSync(config, `Host ${host}\n  HostName 127.0.0.1\n  Port ${port}\n  User ${user}\n  IdentityFile ${path.resolve(key!)}\n  IdentitiesOnly yes\n`);
	return {
		'remote.SSH.configFile': config,
		'remote.SSH.serverDownloadUrlTemplate': `${await startDownloads(archive)}/server/\${commit}/\${os}-\${arch}.tar.gz`,
		'remote.SSH.verifyUnknownHosts': 'accept',
		'remote.SSH.serverInstallPath': { '*': `~/.ssh-e2e/${name}` },
	};
}

/** The folder that is worked on. */
export interface ProjectFolder {
	write(relative: string, text: string): void;
	/** What is on the disk, or undefined without a file. */
	read(relative: string): string | undefined;
	/** Runs git in the folder. */
	git(...args: string[]): string;
}

const gitIdentity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

/** The folder `root` of this computer, or of the server when there is an `ssh`. */
export function projectFolder(root: string, ssh?: Ssh): ProjectFolder {
	return ssh ? {
		write: (relative, text) => { ssh(`mkdir -p "$(dirname '${root}/${relative}')" && cat > '${root}/${relative}'`, text); },
		read: relative => {
			const text = ssh(`if [ -e '${root}/${relative}' ]; then echo -n x; cat '${root}/${relative}'; fi`);
			return text ? text.slice(1) : undefined;
		},
		git: (...args) => ssh(`cd '${root}' && git ${[...gitIdentity, ...args].map(arg => `'${arg}'`).join(' ')}`) ?? '',
	} : {
		write: (relative, text) => {
			const file = path.join(root, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
		},
		read: relative => {
			const file = path.join(root, relative);
			return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
		},
		git: (...args) => execFileSync('git', [...gitIdentity, ...args], { cwd: root, encoding: 'utf8' }),
	};
}

/** The page of the chat panel. */
export async function chatOf(page: Page): Promise<Frame> {
	for (const frame of page.frames()) {
		if (await frame.locator('.composer textarea').count().catch(() => 0)) {
			return frame;
		}
	}
	throw new Error('The chat panel is not there');
}

/** Runs a command of the command palette. */
export async function runCommand(page: Page, name: string): Promise<void> {
	const input = page.locator('.quick-input-widget input[type=text]');
	const row = page.locator('.quick-input-list .monaco-list-row', { hasText: name }).first();
	// Right after the start the command of an extension may not be there yet, and the open list does not get it by itself.
	await until(`command "${name}"`, async () => {
		await page.keyboard.press('F1');
		try {
			await input.waitFor({ timeout: 5000 });
			await input.fill(`>${name}`);
			await row.waitFor({ timeout: 5000 });
			return true;
		} catch (error) {
			await page.keyboard.press('Escape');
			await input.waitFor({ state: 'hidden', timeout: 5000 });
			throw error;
		}
	});
	await page.keyboard.press('Enter');
}

export function check(actual: unknown, expected: unknown, what: string): void {
	const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (a !== b) {
		throw new Error(`${what}\n    is        ${a}\n    should be ${b}`);
	}
	console.log(`  ${what}`);
}
