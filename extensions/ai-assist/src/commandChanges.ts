/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { FileChange, FolderSnapshot, FolderSnapshots } from './folderSnapshots';
import { PendingEdits, ReviewSnapshot } from './pendingEdits';

// What a command of the AI does to files waits for review like its edits. Nobody can see that from the command, so the
// files of the workspace are compared with what they were before it.

/** More files than this are not put up for review one by one. */
const maxReviewed = 200;
const maxNamed = 30;

/** What a command did to files, for the chat and for the model. */
export interface CommandChanges {
	/** The files that wait for review now. */
	readonly files: readonly { readonly uri: vscode.Uri; readonly kind: FileChange['kind'] }[];
	/** What the user has to know about changes that do not wait for review, a line each. */
	readonly notes: readonly string[];
}

/** A command that runs, with the state of the files from which its changes count. */
export interface WatchedCommand {
	readonly command: string;
	readonly by: string;
	since: State | undefined;
	problem: string | undefined;
}

interface State {
	readonly time: number;
	readonly folders: ReadonlyMap<FolderSnapshots, FolderSnapshot>;
	/** The files that waited for review then. */
	readonly pending: ReadonlyMap<string, ReviewSnapshot>;
}

/** What a file was when somebody other than a command changed it. */
interface Known {
	readonly time: number;
	/** Undefined for a folder, where nothing is known about the files in it. */
	readonly snapshot: Promise<ReviewSnapshot> | undefined;
}

export class CommandWatcher implements vscode.Disposable {

	private readonly folders = new Map<string, FolderSnapshots>();
	private readonly watched = new Set<WatchedCommand>();
	/** What the user and the AI changed in the editor while a command ran. That was not the command. */
	private readonly known = new Map<string, Known>();
	/** The files that wait for review, as they were when that was last looked at. */
	private readonly waiting = new Map<string, ReviewSnapshot>();
	private readonly listeners: vscode.Disposable[];

	constructor(
		private readonly pending: PendingEdits,
		private readonly display: (uri: vscode.Uri) => string,
	) {
		this.listeners = [
			pending.onDidChangeEdits(() => this.noteDecisions().catch(error => console.error('[ai-assist] could not look at the changes that wait', error))),
			vscode.workspace.onDidSaveTextDocument(({ uri }) => this.note(uri)),
			vscode.workspace.onDidCreateFiles(({ files }) => files.forEach(uri => this.note(uri))),
			vscode.workspace.onDidDeleteFiles(({ files }) => files.forEach(uri => this.note(uri))),
			vscode.workspace.onDidRenameFiles(({ files }) => files.forEach(({ oldUri, newUri }) => {
				this.note(oldUri);
				this.note(newUri);
			})),
		];
	}

	dispose(): void {
		this.listeners.forEach(listener => listener.dispose());
		for (const folder of this.folders.values()) {
			folder.dispose().catch(error => console.error('[ai-assist] could not remove the states of the files', error));
		}
	}

	private note(uri: vscode.Uri): void {
		if (!this.watched.size) {
			return;
		}
		const snapshot = Promise.resolve(vscode.workspace.fs.stat(uri)).then(({ type }) => type & vscode.FileType.Directory ? undefined : this.pending.snapshot(uri), () => this.pending.snapshot(uri));
		const known: Known = { time: Date.now(), snapshot: snapshot.then(found => found ?? Promise.reject(new Error('a folder'))) };
		known.snapshot!.catch(() => {
			if (this.known.get(uri.toString()) === known) {
				this.known.set(uri.toString(), { time: known.time, snapshot: undefined });
			}
		});
		this.known.set(uri.toString(), known);
	}

	/** Notes that the user decided about changes. That does not save the file. */
	private async noteDecisions(): Promise<void> {
		const time = Date.now();
		for (const [key, before] of this.watched.size ? this.waiting : []) {
			const snapshot = await this.pending.snapshot(vscode.Uri.parse(key));
			// With another text it can be a command that changed the file.
			if (snapshot.text === before.text && snapshot.original !== before.original && this.watched.size) {
				this.waiting.set(key, snapshot);
				this.known.set(key, { time, snapshot: Promise.resolve(snapshot) });
			}
		}
	}

	/** To be called before `command` starts. */
	async start(command: string, by: string): Promise<WatchedCommand> {
		const watched: WatchedCommand = { command, by, since: undefined, problem: undefined };
		// From here on, since somebody can save a file while the state is taken.
		this.watched.add(watched);
		try {
			watched.since = await this.state();
		} catch (error) {
			watched.problem = error instanceof Error ? error.message : String(error);
		}
		return watched;
	}

	end(watched: WatchedCommand): void {
		this.watched.delete(watched);
		if (!this.watched.size) {
			this.known.clear();
			this.waiting.clear();
		}
	}

	private async state(): Promise<State> {
		const time = Date.now();
		const pending = new Map((await this.pending.snapshotPending()).map(({ uri, snapshot }) => [vscode.Uri.from(uri).toString(), snapshot]));
		pending.forEach((snapshot, key) => this.waiting.set(key, snapshot));
		const folders = new Map<FolderSnapshots, FolderSnapshot>();
		for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
			if (uri.scheme === 'file') {
				let folder = this.folders.get(uri.fsPath);
				if (!folder) {
					folder = new FolderSnapshots(uri.fsPath);
					this.folders.set(uri.fsPath, folder);
				}
				folders.set(folder, await folder.take());
			}
		}
		return { time, folders, pending };
	}

	/**
	 * Puts what changed since the command started, or since the last call, up for review. `willAdopt` gets each file that
	 * was there before with its state from before, for going back.
	 */
	async review(watched: WatchedCommand, willAdopt: (uri: vscode.Uri, before: ReviewSnapshot) => Promise<void>): Promise<CommandChanges> {
		const { since, by } = watched;
		if (!since) {
			return { files: [], notes: [vscode.l10n.t("It cannot be shown what this command changed in files. {0}", watched.problem ?? '')] };
		}
		let now: State;
		const changes: FileChange[] = [];
		let fromCommit = 0;
		try {
			now = await this.state();
			for (const [folder, before] of since.folders) {
				const after = now.folders.get(folder);
				const found = after && await folder.compare(before, after);
				changes.push(...found?.changes ?? []);
				fromCommit += found?.fromCommit ?? 0;
			}
		} catch (error) {
			return { files: [], notes: [vscode.l10n.t("It cannot be shown what this command changed in files. {0}", error instanceof Error ? error.message : String(error))] };
		}
		watched.since = now;

		const files: { uri: vscode.Uri; kind: FileChange['kind'] }[] = [];
		const opaque: string[] = [];
		const unsaved: string[] = [];
		const left: string[] = [];
		const reason = vscode.l10n.t("Changed while this command ran: {0}", oneLine(watched.command));
		for (const change of changes) {
			const uri = vscode.Uri.file(change.file);
			const before = await this.before(uri, change, since);
			if (!before) {
				continue;
			}
			const name = this.display(uri);
			if (change.isOpaque) {
				opaque.push(kindLabel(change.kind, name));
				continue;
			}
			if (files.length >= maxReviewed) {
				left.push(kindLabel(change.kind, name));
				continue;
			}
			if (change.kind !== 'created') {
				await willAdopt(uri, before);
			}
			const { ok } = await this.pending.adoptChange(uri, before, by, reason, since.time);
			if (ok) {
				files.push({ uri, kind: change.kind });
			} else {
				unsaved.push(name);
			}
			// For what comes after it, and for the other commands that run.
			this.known.set(uri.toString(), { time: Date.now(), snapshot: this.pending.snapshot(uri) });
		}

		const notes: string[] = [];
		if (opaque.length) {
			notes.push(vscode.l10n.t("Not text, or too large to review: {0}", named(opaque)));
		}
		if (unsaved.length) {
			notes.push(vscode.l10n.t("The command also changed these files on disk, which have unsaved changes in the editor. Save or revert them to choose: {0}", named(unsaved)));
		}
		if (left.length) {
			notes.push(vscode.l10n.t("Too many files to review. These changed as well: {0}", named(left)));
		}
		if (fromCommit) {
			notes.push(vscode.l10n.t("Files that git took from another commit, without uncommitted changes in them: {0}", fromCommit));
		}
		return { files, notes };
	}

	/** What the file was before the command changed it, and undefined when it did not. */
	private async before(uri: vscode.Uri, change: FileChange, { time, pending }: State): Promise<ReviewSnapshot | undefined> {
		const known = this.known.get(uri.toString());
		if (known && known.time >= time) {
			if (change.isOpaque) {
				return undefined;
			}
			const snapshot = await known.snapshot?.catch(() => undefined);
			if (snapshot) {
				return withLf(snapshot.text) === withLf(change.after) ? undefined : snapshot;
			}
		}
		for (let parent = vscode.Uri.joinPath(uri, '..'); parent.path !== '/' && parent.path.length > 1; parent = vscode.Uri.joinPath(parent, '..')) {
			const around = this.known.get(parent.toString());
			if (around && around.time >= time) {
				// The user renamed, created or deleted the folder.
				return undefined;
			}
			if (parent.path === vscode.Uri.joinPath(parent, '..').path) {
				break;
			}
		}
		const waited = pending.get(uri.toString());
		// A deletion that waited leaves no text.
		return waited ?? { text: change.before, original: undefined, isNew: false, by: '' };
	}
}

function withLf(text: string | undefined): string | undefined {
	return text?.replace(/\r\n?/g, '\n');
}

function oneLine(command: string): string {
	const line = command.replace(/\s+/g, ' ').trim();
	return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

function kindLabel(kind: FileChange['kind'], name: string): string {
	return kind === 'deleted' ? vscode.l10n.t("{0} (deleted)", name) : kind === 'created' ? vscode.l10n.t("{0} (new)", name) : name;
}

function named(names: readonly string[]): string {
	return names.slice(0, maxNamed).join(', ') + (names.length > maxNamed ? vscode.l10n.t(" and {0} more", names.length - maxNamed) : '');
}

/** The same for the model. */
export function describeChanges({ files, notes }: CommandChanges, display: (uri: vscode.Uri) => string): string {
	return [
		...(files.length ? [`Files that changed while this command ran. They wait for the user to accept or reject them: ${files.slice(0, 100).map(({ uri, kind }) => `${display(uri)} (${kind})`).join(', ')}${files.length > 100 ? `, and ${files.length - 100} more` : ''}`] : []),
		...notes,
	].map(line => `\n${line}`).join('');
}
