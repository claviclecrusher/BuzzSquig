/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import { join } from 'path';
import * as vscode from 'vscode';
import { nodeCommand, runLocation, RunNode } from './runLocation';
import { keepEnds, plainOutput } from './textEdits';

// Shell commands the model asks for. They run where the extension runs, which is the machine that
// has the workspace: over SSH that is the server. Nothing runs before the user agreed to it.

const defaultSeconds = 120;
export const maxCommandSeconds = 1800;
/** What the model gets to see of an output. */
const maxOutput = 30_000;
/** What is kept of an output while it comes. */
const maxCollected = 2_000_000;

export interface CommandResult {
	readonly output: string;
	/** Undefined when the command was ended before it finished by itself. */
	readonly exitCode: number | undefined;
	readonly timedOut: boolean;
}

export const isWindows = process.platform === 'win32';
/** With its folder: for a mere name Windows looks first in the folder that the command runs in. */
export const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** Without this, text outside ASCII comes in the code page of the console. */
const powerShellStart = '[Console]::OutputEncoding = [Text.Encoding]::UTF8';
/**
 * PowerShell itself ends with 0 also when a command was not found or a cmdlet failed. A program that only
 * wrote to a redirected error output (2>&1) counts as failed for `$?`, too, but is not.
 */
const powerShellEnd = `$aiFailed = -not $?
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if ($aiFailed -and -not ($LASTEXITCODE -eq 0 -and "$($Error[0].FullyQualifiedErrorId)" -like 'NativeCommandError*')) { exit 1 }`;

/** `command` as the text of a script for PowerShell. */
export function powerShellScript(command: string): string {
	return `${powerShellStart}\n${command}\n${powerShellEnd}`;
}

/** The shell that runs the commands, on a node of the cluster when one is given. */
export function shell(node?: RunNode): { readonly name: string; readonly path: string; args(command: string): string[] } {
	if (isWindows) {
		return {
			name: 'Windows PowerShell',
			path: powerShell,
			// Without the execution policy Windows refuses npm and other tools that are scripts. The user agreed to the command.
			args: command => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', powerShellScript(command)],
		};
	}
	if (node) {
		return { name: '/bin/bash', path: '/bin/bash', args: command => nodeCommand(node, command, commandVariables) };
	}
	const path = /\/(bash|zsh)$/.test(vscode.env.shell) ? vscode.env.shell : '/bin/sh';
	// Errors go where the output goes, so that the two stay in order.
	return { name: path, path, args: command => ['-c', `exec 2>&1\n${command}`] };
}

/** Where commands run, for the model. */
export function describeShell(): string {
	const { host, node } = runLocation() ?? {};
	return `Commands of run_command run with ${shell(node).name} on ${process.platform}.${node ? ` They run on ${node.name}, a node of a Slurm cluster, because the user chose that. The files are those of the host ${host}; the node sees them only where both share the folder. The user can change the place at any time.` : ''}`;
}

/** Whether commands can run next to the files. That is not so when the extension is made to run on this side of a remote connection. */
export function canRunCommands(context: vscode.ExtensionContext): boolean {
	return !!vscode.workspace.workspaceFolders?.length && !(vscode.env.remoteName && context.extension.extensionKind === vscode.ExtensionKind.UI);
}

/**
 * Nobody is there to page through an output or to type a password. Python keeps back what it prints when
 * that does not go to a terminal, so that a long run would show nothing for a long time.
 */
const commandVariables = { PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', TERM: 'dumb', PYTHONUNBUFFERED: '1' };

/** The environment of the user's shell, without what the editor put into it for itself. */
export function environment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (!/^(VSCODE_|ELECTRON_)/.test(name)) {
			env[name] = value;
		}
	}
	return { ...env, ...commandVariables };
}

/** Ends the command with everything it started. */
function kill(child: ChildProcess): void {
	if (child.pid === undefined) {
		return;
	}
	if (isWindows) {
		spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
		return;
	}
	const signal = (name: NodeJS.Signals) => {
		try {
			process.kill(-child.pid!, name);
		} catch {
			// It is gone.
		}
	};
	signal('SIGTERM');
	setTimeout(() => signal('SIGKILL'), 2000).unref();
}

/** Runs `command` in `folder`, on `node` or else on this machine. `onOutput` gets the output so far, as it grows. */
export function runCommand(command: string, folder: vscode.Uri, node: RunNode | undefined, seconds: number | undefined, token: vscode.CancellationToken, onOutput: (output: string) => void): Promise<CommandResult> {
	return new Promise((resolve, reject) => {
		const { path, args } = shell(node);
		const child = spawn(path, args(command), {
			cwd: folder.fsPath,
			env: environment(),
			stdio: ['ignore', 'pipe', 'pipe'],
			// A process group of its own, so that all of it can be ended.
			detached: !isWindows,
			windowsHide: true,
		});
		let output = '';
		let timedOut = false;
		const collect = (chunk: string) => {
			output += chunk;
			if (output.length > maxCollected) {
				output = keepEnds(output, maxCollected / 2);
			}
			onOutput(output);
		};
		child.stdout.setEncoding('utf8').on('data', collect);
		child.stderr.setEncoding('utf8').on('data', collect);

		const limit = Math.min(maxCommandSeconds, Math.max(1, seconds ?? defaultSeconds));
		const timer = setTimeout(() => {
			timedOut = true;
			kill(child);
		}, limit * 1000);
		const cancellation = token.onCancellationRequested(() => kill(child));
		const finish = () => {
			clearTimeout(timer);
			cancellation.dispose();
		};
		child.on('error', error => {
			finish();
			reject(error);
		});
		// 'exit' and not 'close': a process left in the background can hold the output open for ever.
		child.on('exit', code => setTimeout(() => {
			finish();
			child.stdout.destroy();
			child.stderr.destroy();
			resolve({ output: keepEnds(plainOutput(output).trimEnd(), maxOutput), exitCode: code ?? undefined, timedOut });
		}, 50));
	});
}
