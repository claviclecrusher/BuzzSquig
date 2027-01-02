/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// On the host of a Slurm cluster the user can choose a node that commands run on. The built-in extension for SSH
// keeps the choice. Files stay with the host: a command only finds them when the node has the folder, too.

/** A node of the cluster, and where the host reaches it. */
export interface RunNode {
	readonly name: string;
	readonly address: string;
}

export interface RunLocation {
	/** What the user calls the machine of the window. */
	readonly host: string;
	/** Missing: commands run on the host. */
	readonly node?: RunNode;
}

let current: RunLocation | undefined;

/** Undefined when there is no cluster and so no choice. */
export function runLocation(): RunLocation | undefined {
	return current;
}

export function followRunLocation(onChange: () => void): vscode.Disposable {
	const set = (location: RunLocation | undefined) => {
		current = location;
		onChange();
	};
	if (vscode.env.remoteName === 'ssh-remote') {
		// Fails when the extension for SSH has not started, which then tells it itself
		vscode.commands.executeCommand<RunLocation | undefined>('_openremotessh.getRunLocation').then(location => location && set(location), () => { });
	}
	return vscode.commands.registerCommand('_aiAssist.setRunLocation', set);
}

function quote(text: string): string {
	return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The seconds after which a node that does not answer is given up, and one that answers but does not start the command is named. */
const maxSilence = 10;
/** The seconds that a command gets to end after each request, before a harder one. */
const patience = 5;

/**
 * The arguments for bash on the host that run `command` on `node`, in the folder that bash starts in. The command
 * is ended, with all it started, when `ssh` on the host ends: its input is then over.
 */
export function nodeCommand(node: RunNode, command: string, variables: Readonly<Record<string, string>>): string[] {
	const run = [
		// With job control the command gets a group of its own, and reacts to an interrupt
		'kill $nazar_waiting; unset nazar_waiting',
		'set -m; exec 3<&0',
		`bash -c ${quote(command)} </dev/null >&4 2>&4 3<&- 4>&- &`,
		'command=$!',
		`{ cat <&3 >/dev/null; for signal in INT TERM KILL; do kill -$signal -- -$command 2>/dev/null; sleep ${patience}; done; } 4>&- &`,
		'watcher=$!; exec 3<&-',
		'wait $command; code=$?',
		'kill -KILL -- -$watcher 2>/dev/null',
		'exit $code',
	].join('\n');
	const start = [
		// A folder or login files on a disk that hangs
		`{ sleep ${maxSilence} </dev/null >/dev/null 2>&1; echo ${quote(`[${node.name} has not started the command after ${maxSilence} seconds: its folder or its login files do not answer]`)}; } & export nazar_waiting=$!`,
		'cd -- "$1" 2>/dev/null || { kill $nazar_waiting; echo "The folder $1 is not on this node. Run the command on the host, or use a folder that both have."; exit 1; }',
		...Object.entries(variables).map(([name, value]) => `export ${name}=${quote(value)}`),
		// What the login files and the shell itself print is not part of the output
		`exec 4>&1 >/dev/null 2>&1; exec bash -lc ${quote(run)}`,
	].join('\n');
	return ['-c', [
		'printf -v folder %q "$PWD"',
		// The input stays open as long as ssh runs
		`exec ssh -o BatchMode=yes -o ConnectTimeout=${maxSilence} -o ServerAliveInterval=15 -- "$0" "bash -c $1 bash $folder" 2>&1 < <(while kill -0 $$; do sleep 1; done 2>/dev/null)`,
		// Encoded, because the user can have a shell such as csh there, which ends a text at a line break
	].join('\n'), node.address, `'eval "$(echo ${Buffer.from(start).toString('base64')} | base64 -d)"'`];
}
