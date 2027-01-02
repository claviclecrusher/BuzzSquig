/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { environment, isWindows, powerShell, powerShellScript, shell } from './commands';
import { RunNode } from './runLocation';
import { moveOver } from './tempFiles';
import { duration, lastLines } from './textEdits';

// Commands that go on in the background, such as a training run or a dev server. They belong to the
// machine and not to the window: each writes to a file and leaves its exit code in another, so it goes on
// when the connection drops, the window closes or the extension host restarts, and the next window that
// opens the folder finds it again by these files.

export type BackgroundState =
	| 'running'
	/** It was told to end and did not yet. */
	| 'stopping'
	/** It ended by itself, with `exitCode`. */
	| 'ended'
	/** It was told to end. */
	| 'stopped'
	/** It is gone and left no exit code: killed from outside, or the machine restarted. */
	| 'lost';

export interface BackgroundCommand {
	/** The number the user and the model know it by. */
	readonly id: number;
	readonly command: string;
	/** Where it runs, when that is not the workspace folder. */
	readonly folder: string;
	/** The node of the cluster it runs on, when that is not the machine of the window. */
	readonly node?: string;
	readonly startedAt: number;
	readonly endedAt: number | undefined;
	readonly state: BackgroundState;
	readonly exitCode: number | undefined;
	/** The file with its output. */
	readonly log: string;
}

/** What is kept about a command, in `command.json` of its folder. */
interface Stored {
	readonly id: number;
	/** The folder that was open in the window. */
	readonly workspace: string;
	readonly command: string;
	readonly folder: string;
	readonly node?: string;
	/** On this machine. For a command on a node it is the ssh to it. */
	readonly pid: number;
	/** Tells the process from a later one with the same number. */
	readonly identity: string;
	readonly startedAt: number;
	stopRequested?: boolean;
	end?: { readonly state: 'ended' | 'stopped' | 'lost'; readonly exitCode?: number; readonly at: number };
}

const lastIdKey = 'aiAssist.background.lastId';
const day = 24 * 60 * 60 * 1000;
/** How long the output of an ended command is kept, unless the user removes it earlier. */
const keepEnded = 7 * day;
/** What is read of the end of an output. */
const maxTail = 512 * 1024;
/** When the output file gets longer than `max` bytes, only its last `keep` stay. */
const outputLimit = { max: 100 * 1024 * 1024, keep: 10 * 1024 * 1024, seconds: 5 };
/** Time to end by itself after each request, before a harder one. Training runs save their state then. */
const patience = 5000;

function run(file: string, args: string[], options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		let output = '';
		let errors = '';
		child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
		child.stderr.setEncoding('utf8').on('data', chunk => errors += chunk);
		child.on('error', reject);
		child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(errors.trim() || `${file} ended with ${code}`)));
	});
}

/** Something that is the same for a process as long as it lives, and undefined when there is none with this number. */
async function identify(pid: number): Promise<string | undefined> {
	try {
		if (process.platform === 'linux') {
			const [stat, boot] = await Promise.all([fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'), fs.promises.readFile('/proc/sys/kernel/random/boot_id', 'utf8')]);
			// The name comes in parentheses and can hold anything. After it: the state, and as the 20th field the start.
			const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
			return fields[0] === 'Z' ? undefined : `${boot.trim()} ${fields[19]}`;
		}
		return isWindows
			? await run(powerShell, ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`])
			: await run('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } });
	} catch {
		return undefined;
	}
}

/** Whether a process, or with a negative number any of a group, is there. */
function isThere(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

function signal(pid: number, name: NodeJS.Signals): void {
	try {
		process.kill(-pid, name);
	} catch {
		// It is gone.
	}
}

/** A command with the folder its files are in. */
class Entry {

	constructor(readonly root: string, readonly stored: Stored) { }

	get log(): string {
		return path.join(this.root, 'output.log');
	}

	get exitFile(): string {
		return path.join(this.root, 'exit-code');
	}

	get view(): BackgroundCommand {
		const { id, command, folder, node, startedAt, stopRequested, end } = this.stored;
		return { id, command, folder, node, startedAt, endedAt: end?.at, state: end?.state ?? (stopRequested ? 'stopping' : 'running'), exitCode: end?.exitCode, log: this.log };
	}

	private writing: Promise<void> = Promise.resolve();

	/** What another window wrote about the command. Undefined while nothing is written. */
	private async readStored(): Promise<Stored | undefined> {
		return fs.promises.readFile(path.join(this.root, 'command.json'), 'utf8').then(text => JSON.parse(text), () => undefined);
	}

	/** Takes over how the command ended by the word of another window. Returns true when that is news. */
	async readEnd(): Promise<boolean> {
		if (this.stored.end) {
			return false;
		}
		this.stored.end ??= (await this.readStored())?.end;
		return !!this.stored.end;
	}

	/** Whether another window took the command off the list. */
	async isRemoved(): Promise<boolean> {
		return fs.promises.stat(this.root).then(() => false, error => error.code === 'ENOENT');
	}

	/** Replaces the file as a whole, so that no other window reads half of it. */
	write(): Promise<void> {
		const file = path.join(this.root, 'command.json');
		this.writing = this.writing.catch(() => undefined).then(async () => {
			await fs.promises.writeFile(`${file}.new`, JSON.stringify(this.stored));
			await moveOver(`${file}.new`, file);
		});
		return this.writing;
	}

	/** Looks whether the command ended. Returns true when that is news. */
	async update(): Promise<boolean> {
		if (this.stored.end) {
			return false;
		}
		// In this order: a command that ends in between has left its exit code.
		const { pid, identity, stopRequested } = this.stored;
		const isRunning = process.platform === 'linux' ? await identify(pid) === identity : isThere(pid);
		const exit = await this.exit();
		if (this.stored.end) {
			// Someone else was looking at the same time.
			return false;
		}
		if (exit && !stopRequested) {
			this.stored.end = { state: 'ended', exitCode: exit.code, at: exit.at };
		} else if (!isRunning && !(stopRequested && !isWindows && isThere(-pid))) {
			// It can also have been stopped in another window.
			const isStopped = stopRequested || (await this.readStored())?.stopRequested;
			if (this.stored.end) {
				return false;
			}
			this.stored.end = { state: isStopped ? 'stopped' : 'lost', at: Date.now() };
		} else {
			return false;
		}
		await this.write();
		return true;
	}

	private async exit(): Promise<{ readonly code: number; readonly at: number } | undefined> {
		try {
			const [text, stat] = await Promise.all([fs.promises.readFile(this.exitFile, 'utf8'), fs.promises.stat(this.exitFile)]);
			return { code: Number(text.trim()), at: stat.mtimeMs };
		} catch {
			return undefined;
		}
	}

	/** The end of the output, as a terminal would show it. */
	async tail(lines: number): Promise<string> {
		const file = await fs.promises.open(this.log, 'r').catch(() => undefined);
		if (!file) {
			return '';
		}
		try {
			const { size } = await file.stat();
			const start = Math.max(0, size - maxTail);
			const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
			return lastLines(buffer.toString('utf8', 0, bytesRead), lines, start > 0);
		} finally {
			await file.close();
		}
	}
}

export class BackgroundCommands implements vscode.Disposable {

	private readonly root: string;
	private readonly workspace: string;
	private entries: Entry[] = [];
	private timer: NodeJS.Timeout | undefined;
	private readonly terminals = new Map<number, vscode.Terminal>();
	/** Commands someone waits for: their end needs no notification. */
	private readonly awaited = new Map<number, number>();
	private readonly changed = new vscode.EventEmitter<void>();
	/** Fires when a command starts, ends or is removed. */
	readonly onDidChange = this.changed.event;
	/** Resolves when the commands of earlier windows are known. */
	readonly ready: Promise<void>;
	private refreshing: Promise<void> | undefined;
	/** The folders of the commands that were taken off the list here. */
	private readonly removed = new Set<string>();

	constructor(private readonly context: vscode.ExtensionContext) {
		// Not in context.storageUri, for the reason given in chatStore.ts.
		this.root = path.join(context.globalStorageUri.fsPath, 'background');
		// The path, because the rest of the address is another one when the server gets another name.
		this.workspace = (vscode.workspace.workspaceFile ?? vscode.workspace.workspaceFolders?.[0].uri)?.path ?? '';
		this.ready = this.load().catch(error => console.error('[ai-assist] could not read the background commands', error));
	}

	/** The commands go on. */
	dispose(): void {
		clearInterval(this.timer);
		this.changed.dispose();
		for (const terminal of this.terminals.values()) {
			terminal.dispose();
		}
	}

	/** The commands of this workspace, in the order they were started. */
	list(): BackgroundCommand[] {
		return this.entries.map(entry => entry.view);
	}

	get(id: number): BackgroundCommand | undefined {
		return this.find(id)?.view;
	}

	private find(id: number): Entry | undefined {
		return this.entries.find(entry => entry.stored.id === id);
	}

	/** The commands on this computer, of all workspaces. */
	private async read(): Promise<Entry[]> {
		const names = await fs.promises.readdir(this.root).catch((): string[] => []);
		const entries = await Promise.all(names.map(async name => {
			const root = path.join(this.root, name);
			try {
				return new Entry(root, JSON.parse(await fs.promises.readFile(path.join(root, 'command.json'), 'utf8')));
			} catch {
				return undefined;
			}
		}));
		return entries.filter(entry => entry !== undefined);
	}

	/** Looks for commands that were started, ended or removed in another window, as on another computer that is connected to the same server. */
	async refresh(): Promise<void> {
		await this.ready;
		await (this.refreshing ??= this.load().catch(error => console.error('[ai-assist] could not read the background commands', error)).finally(() => this.refreshing = undefined));
	}

	private async load(): Promise<void> {
		const removed = await Promise.all(this.entries.map(async entry => await entry.isRemoved() ? entry : undefined));
		const news = await Promise.all(this.entries.map(entry => entry.readEnd()));
		this.entries = this.entries.filter(entry => !removed.includes(entry));
		const found: Entry[] = [];
		const ended: Entry[] = [];
		for (const entry of await this.read()) {
			const { root } = entry;
			if (this.removed.has(root) || this.entries.some(other => other.root === root)) {
				continue;
			}
			const { end, pid, identity } = entry.stored;
			if (end && Date.now() - end.at > keepEnded) {
				await fs.promises.rm(root, { recursive: true, force: true });
				continue;
			}
			if (entry.stored.workspace !== this.workspace) {
				continue;
			}
			if (!end && process.platform !== 'linux' && isThere(pid) && await identify(pid) !== identity) {
				// Another process has the number now. (On Linux `update` looks at this every time.)
				const code = await fs.promises.readFile(entry.exitFile, 'utf8').catch(() => undefined);
				entry.stored.end = code === undefined ? { state: entry.stored.stopRequested ? 'stopped' : 'lost', at: Date.now() } : { state: 'ended', exitCode: Number(code.trim()), at: Date.now() };
				await entry.write();
				ended.push(entry);
			} else if (await entry.update()) {
				ended.push(entry);
			}
			found.push(entry);
		}
		this.entries = [...found, ...this.entries].sort((a, b) => a.stored.id - b.stored.id);
		if (found.length || news.includes(true) || removed.some(entry => entry)) {
			this.changed.fire();
			this.watch();
		}
		for (const entry of ended) {
			this.tell(entry.view);
		}
		for (const { stored } of found) {
			if (stored.stopRequested && !stored.end) {
				// The window that was stopping it closed before it was gone.
				this.stop(stored.id).catch(error => console.error('[ai-assist] could not stop a background command', error));
			}
		}
	}

	/** Looks after the running commands once a second, as long as there are any. */
	private watch(): void {
		if (this.timer || !this.entries.some(entry => !entry.stored.end)) {
			return;
		}
		let busy = false;
		this.timer = setInterval(async () => {
			if (busy) {
				return;
			}
			busy = true;
			try {
				await this.look();
			} finally {
				busy = false;
			}
		}, 1000);
	}

	private async look(): Promise<void> {
		const running = this.entries.filter(entry => !entry.stored.end);
		if (!running.length) {
			clearInterval(this.timer);
			this.timer = undefined;
			return;
		}
		for (const entry of running) {
			try {
				if (await entry.update()) {
					this.changed.fire();
					this.tell(entry.view);
				}
			} catch (error) {
				console.error('[ai-assist] could not look after a background command', error);
			}
		}
	}

	/** Tells the user that a command ended, unless it was meant to. */
	private async tell(command: BackgroundCommand): Promise<void> {
		if (command.state === 'stopped' || this.awaited.has(command.id)) {
			return;
		}
		const name = command.command.replace(/\s+/g, ' ').slice(0, 80);
		const show = vscode.l10n.t("Show Output");
		const picked = command.exitCode === 0
			? await vscode.window.showInformationMessage(vscode.l10n.t("The background command finished: {0}", name), show)
			: await vscode.window.showWarningMessage(command.state === 'ended'
				? vscode.l10n.t("The background command failed with exit code {0}: {1}", command.exitCode ?? '', name)
				: vscode.l10n.t("The background command is gone, because something ended it or the computer restarted: {0}", name), show);
		if (picked) {
			this.show(command.id);
		}
	}

	/** Starts `command`, which the user agreed to. `label` is the folder as the user knows it. */
	async start(command: string, folder: vscode.Uri, label: string, node?: RunNode): Promise<BackgroundCommand> {
		await this.ready;
		const root = path.join(this.root, crypto.randomUUID());
		await fs.promises.mkdir(root, { recursive: true });
		const files = { log: path.join(root, 'output.log'), exit: path.join(root, 'exit-code'), script: path.join(root, 'command.ps1') };
		const startedAt = Date.now();
		let started: { readonly pid: number; readonly identity: string };
		try {
			started = isWindows ? await startOnWindows(command, folder.fsPath, files) : await startOnUnix(command, folder.fsPath, files, node);
		} catch (error) {
			await fs.promises.rm(root, { recursive: true, force: true });
			throw error;
		}
		// A number is not used again: the conversation can still speak of the command that had it.
		// Someone can have the folder open on another computer too, and start commands there.
		const others = (await this.read()).filter(({ stored }) => stored.workspace === this.workspace);
		const id = Math.max(this.context.workspaceState.get(lastIdKey, 0), ...[...this.entries, ...others].map(entry => entry.stored.id)) + 1;
		const entry = new Entry(root, { id, workspace: this.workspace, command, folder: label, node: node?.name, ...started, startedAt });
		this.entries.push(entry);
		await Promise.all([entry.write(), this.context.workspaceState.update(lastIdKey, id)]);
		this.changed.fire();
		this.watch();
		return entry.view;
	}

	/** Ends a command with everything it started. Resolves when it is gone. */
	async stop(id: number): Promise<BackgroundCommand | undefined> {
		const entry = this.find(id);
		if (!entry || entry.stored.end) {
			return entry?.view;
		}
		const { pid, identity } = entry.stored;
		if (!await entry.update() && await identify(pid) === identity) {
			entry.stored.stopRequested = true;
			await entry.write();
			this.changed.fire();
			// First what Ctrl+C does.
			for (const name of isWindows ? ['SIGKILL'] as const : ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) {
				if (isWindows) {
					await run('taskkill', ['/pid', String(pid), '/T', '/F']).catch(() => undefined);
				} else {
					signal(pid, name);
				}
				for (const end = Date.now() + patience; Date.now() < end && !entry.stored.end;) {
					await new Promise(resolve => setTimeout(resolve, 100));
					await entry.update();
				}
				if (entry.stored.end) {
					break;
				}
			}
			if (!entry.stored.end && await identify(pid) !== identity) {
				// What is left of its group are dead processes that nobody clears away.
				entry.stored.end = { state: 'stopped', at: Date.now() };
				await entry.write();
			} else if (!entry.stored.end) {
				// It could not be ended: it shows as running again, and can be stopped again.
				entry.stored.stopRequested = false;
				await entry.write();
			}
		}
		this.changed.fire();
		return entry.view;
	}

	/** Takes an ended command off the list, with its output. */
	async remove(id: number): Promise<void> {
		const entry = this.find(id);
		if (entry?.stored.end) {
			this.entries = this.entries.filter(other => other !== entry);
			this.removed.add(entry.root);
			this.terminals.get(id)?.dispose();
			this.changed.fire();
			await fs.promises.rm(entry.root, { recursive: true, force: true });
		}
	}

	async output(id: number, lines: number): Promise<string> {
		return await this.find(id)?.tail(lines) ?? '';
	}

	/** Waits until the command ended, `seconds` passed or `until` says so. Calls `onLook` about once a second. */
	async wait(id: number, seconds: number, until: () => boolean, onLook: () => Promise<void>): Promise<void> {
		this.awaited.set(id, (this.awaited.get(id) ?? 0) + 1);
		try {
			const end = Date.now() + seconds * 1000;
			for (let round = 0; Date.now() < end && !until() && this.find(id) && !this.find(id)!.stored.end; round++) {
				await new Promise(resolve => setTimeout(resolve, 200));
				if (await this.find(id)?.update()) {
					this.changed.fire();
				}
				if (round % 5 === 0) {
					await onLook();
				}
			}
		} finally {
			const others = this.awaited.get(id)! - 1;
			if (others) {
				this.awaited.set(id, others);
			} else {
				this.awaited.delete(id);
			}
		}
	}

	/** Shows the output in a terminal that follows it. Closing that does not end the command. */
	show(id: number): void {
		const entry = this.find(id);
		if (!entry) {
			return;
		}
		let terminal = this.terminals.get(id);
		if (!terminal) {
			terminal = vscode.window.createTerminal({
				name: vscode.l10n.t("AI: {0}", entry.stored.command.replace(/\s+/g, ' ').slice(0, 30)),
				iconPath: new vscode.ThemeIcon('output'),
				isTransient: true,
				pty: new OutputView(entry, () => this.terminals.delete(id)),
			});
			this.terminals.set(id, terminal);
		}
		terminal.show(true);
	}
}

/** Follows the output of a command in a terminal. */
class OutputView implements vscode.Pseudoterminal {

	private readonly written = new vscode.EventEmitter<string>();
	readonly onDidWrite = this.written.event;
	private readonly decoder = new TextDecoder();
	private position = 0;
	private closed = false;

	constructor(private readonly entry: Entry, private readonly onClose: () => void) { }

	open(): void {
		this.follow();
	}

	close(): void {
		this.closed = true;
		this.onClose();
	}

	private async follow(): Promise<void> {
		this.written.fire(`\x1b[2m${vscode.l10n.t("Output of a background command. Closing this terminal does not end it.")}\r\n$ ${this.entry.stored.command.replace(/\r?\n/g, '\r\n')}\x1b[0m\r\n`);
		const size = (await fs.promises.stat(this.entry.log).catch(() => undefined))?.size ?? 0;
		this.position = Math.max(0, size - maxTail);
		while (!this.closed) {
			// Before the reading: what came until the end is then read, too.
			const { state, exitCode } = this.entry.view;
			await this.read();
			if (state !== 'running' && state !== 'stopping') {
				const end = state === 'ended' ? vscode.l10n.t("Ended with exit code {0}.", exitCode ?? '') : state === 'stopped' ? vscode.l10n.t("Stopped.") : vscode.l10n.t("Gone without an exit code.");
				this.written.fire(`\r\n\x1b[2m${end}\x1b[0m\r\n`);
				return;
			}
			await new Promise(resolve => setTimeout(resolve, 300));
		}
	}

	private async read(): Promise<void> {
		const file = await fs.promises.open(this.entry.log, 'r').catch(() => undefined);
		if (!file) {
			return;
		}
		try {
			// It is shorter when the start was removed because it got too long. What is left was shown already.
			this.position = Math.min(this.position, (await file.stat()).size);
			const buffer = Buffer.alloc(64 * 1024);
			for (; ;) {
				const { bytesRead } = await file.read(buffer, 0, buffer.length, this.position);
				if (!bytesRead || this.closed) {
					return;
				}
				this.position += bytesRead;
				this.written.fire(this.decoder.decode(buffer.subarray(0, bytesRead), { stream: true }).replace(/\r?\n/g, '\r\n'));
			}
		} finally {
			await file.close();
		}
	}
}

interface Files {
	readonly log: string;
	readonly exit: string;
	readonly script: string;
}

async function startOnUnix(command: string, folder: string, files: Files, node: RunNode | undefined): Promise<{ readonly pid: number; readonly identity: string }> {
	const { path: shellPath, args } = shell(node);
	const log = await fs.promises.open(files.log, 'a');
	try {
		// A session of its own (detached): it gets no signal when the editor or the server ends.
		const child = spawn('/bin/sh', ['-c', 'exit_file=$1; shift; "$@"; echo $? > "$exit_file.new"; mv "$exit_file.new" "$exit_file"', 'sh', files.exit, shellPath, ...args(command)], {
			cwd: folder,
			env: environment(),
			stdio: ['ignore', log.fd, log.fd],
			detached: true,
		});
		await new Promise<void>((resolve, reject) => child.once('spawn', resolve).once('error', reject));
		child.unref();
		limitOutput(files.log, child.pid!, outputLimit);
		return { pid: child.pid!, identity: await identify(child.pid!) ?? 'ended' };
	} finally {
		await log.close();
	}
}

/**
 * Keeps the output file from filling the disk as long as the process runs, also when no window is open. The
 * command appends to the file, so it goes on at the new end. Not on Windows: there it would go on at the old
 * place. Not in the process group of the command: a signal to that would wait for this one, too.
 */
export function limitOutput(log: string, pid: number, limit: { readonly max: number; readonly keep: number; readonly seconds: number }): void {
	const script = 'while kill -0 "$2" 2>/dev/null; do sleep "$5"; if [ "$(wc -c < "$1")" -gt "$3" ]; then tail -c "$4" "$1" > "$1.end" && echo "[… the output got too long: only its end is kept …]" > "$1" && cat "$1.end" >> "$1"; rm -f "$1.end"; fi; done';
	spawn('/bin/sh', ['-c', script, 'sh', log, String(pid), String(limit.max), String(limit.keep), String(limit.seconds)], { stdio: 'ignore', detached: true })
		.on('error', error => console.error('[ai-assist] could not limit the output of a background command', error))
		.unref();
}

/**
 * Node ends the processes it started together with itself, unless they are detached, and then the programs
 * they start open console windows. So PowerShell starts the command, in a hidden console of its own.
 */
async function startOnWindows(command: string, folder: string, files: Files): Promise<{ readonly pid: number; readonly identity: string }> {
	// With the mark at the start: without it Windows PowerShell takes the file for one in the old code page.
	await fs.promises.writeFile(files.script, `\ufeff${powerShellScript(command)}\n`);
	const line = '/d /v:on /s /c ""!AI_ASSIST_POWERSHELL!" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "!AI_ASSIST_SCRIPT!" <nul >"!AI_ASSIST_LOG!" 2>&1 & (echo !errorlevel!)>"!AI_ASSIST_EXIT!.new" & move /y "!AI_ASSIST_EXIT!.new" "!AI_ASSIST_EXIT!" >nul"';
	const started = await run(powerShell, ['-NoProfile', '-NonInteractive', '-Command', '$p = Start-Process -FilePath $env:ComSpec -ArgumentList $env:AI_ASSIST_LINE -WindowStyle Hidden -PassThru -ErrorAction Stop; "$($p.Id) $($p.StartTime.ToFileTimeUtc())"'], {
		cwd: folder,
		env: { ...environment(), AI_ASSIST_LINE: line, AI_ASSIST_POWERSHELL: powerShell, AI_ASSIST_SCRIPT: files.script, AI_ASSIST_LOG: files.log, AI_ASSIST_EXIT: files.exit },
	});
	const [, pid, identity] = /^(\d+) (\d+)$/m.exec(started) ?? [];
	if (!pid) {
		throw new Error(`The command did not start. ${started}`);
	}
	return { pid: Number(pid), identity };
}

/** A command and how it is doing, for the model: two lines. */
export function describeBackground({ id, command, folder, node, state, exitCode, startedAt, endedAt }: BackgroundCommand): string {
	const ago = `${duration(Date.now() - (endedAt ?? 0))} ago`;
	const ran = `It ran for ${duration((endedAt ?? 0) - startedAt)}.`;
	const how = state === 'running' ? `running for ${duration(Date.now() - startedAt)}.`
		: state === 'stopping' ? 'being stopped.'
			: state === 'ended' ? `ended ${ago} with exit code ${exitCode}. ${ran}`
				: state === 'stopped' ? `stopped by request ${ago}. ${ran}`
					: 'gone without an exit code: something killed it, or the machine restarted.';
	return `Background command ${id}: ${how}\nCommand${node ? ` (on ${node})` : ''}${folder ? ` (in ${folder})` : ''}: ${command}`;
}
