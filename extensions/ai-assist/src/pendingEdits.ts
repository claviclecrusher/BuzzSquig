/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// Edits made by the AI that wait for review. The workbench keeps them, shows them in the editor and
// carries out Accept and Reject (src/vs/workbench/contrib/aiReview); this is the way to it.

/** A file with changes that wait for review. */
export interface PendingFile {
	readonly uri: vscode.Uri;
	readonly isNew: boolean;
	readonly isDeleted: boolean;
	readonly by: string;
	readonly hunks: number;
	readonly linesAdded: number;
	readonly linesRemoved: number;
}

/** A file at one time, with what waited for review in it. See `IAiReviewSnapshot` in the workbench. */
export interface ReviewSnapshot {
	/** Undefined when the file did not exist. */
	readonly text: string | undefined;
	readonly original: string | undefined;
	readonly isNew: boolean;
	readonly by: string;
}

/** The lines of the new text (1-based, inclusive), or why the edit was not made. */
export type EditResult =
	| { readonly ok: true; readonly startLine: number; readonly endLine: number }
	| { readonly ok: false; readonly message: string };

type ReviewCommand = 'aiReview.acceptFile' | 'aiReview.rejectFile';

export class PendingEdits implements vscode.Disposable {

	private files: readonly PendingFile[] = [];
	private readonly changed = new vscode.EventEmitter<void>();
	/** Fires when the files that wait for review, or their changes, are different. */
	readonly onDidChangeEdits = this.changed.event;
	private readonly listener = vscode.commands.registerCommand('_aiAssist.onDidChangeReview', (files: readonly PendingFile[]) => this.update(files));

	constructor() {
		vscode.commands.executeCommand<readonly PendingFile[]>('_aiReview.summary').then(files => this.update(files));
	}

	dispose(): void {
		this.listener.dispose();
		this.changed.dispose();
	}

	private update(files: readonly PendingFile[]): void {
		this.files = files.map(file => ({ ...file, uri: vscode.Uri.from(file.uri) }));
		this.changed.fire();
	}

	/** The files with changes that wait for review. */
	list(): readonly PendingFile[] {
		return this.files;
	}

	/** Replaces `length` characters at `offset` of `document` with `newText`; the change waits for review, with `reason` next to it. */
	async propose(document: vscode.TextDocument, offset: number, length: number, newText: string, by: string, reason?: string): Promise<EditResult> {
		const start = document.positionAt(offset);
		const end = document.positionAt(offset + length);
		return vscode.commands.executeCommand<EditResult>('_aiReview.applyEdit', document.uri, {
			range: { startLineNumber: start.line + 1, startColumn: start.character + 1, endLineNumber: end.line + 1, endColumn: end.character + 1 },
			oldText: document.getText(new vscode.Range(start, end)),
			newText,
			by,
			reason,
		});
	}

	/** Creates a file with `content`. Rejecting it deletes it again. */
	async proposeFile(uri: vscode.Uri, content: string, by: string, reason?: string): Promise<EditResult> {
		return vscode.commands.executeCommand<EditResult>('_aiReview.createFile', uri, content, by, reason);
	}

	/** The file and what waits for review in it, for going back to it with `restore`. */
	async snapshot(uri: vscode.Uri): Promise<ReviewSnapshot> {
		return await vscode.commands.executeCommand<ReviewSnapshot>('_aiReview.snapshot', uri);
	}

	/** The same for all files that wait for review. */
	async snapshotPending(): Promise<readonly { readonly uri: vscode.Uri; readonly snapshot: ReviewSnapshot }[]> {
		return await vscode.commands.executeCommand('_aiReview.snapshotPending');
	}

	/** Lets what a command made of `uri` wait for review. `before` is the file before the command, which started at `since`. Not `ok` when it has unsaved changes. */
	async adoptChange(uri: vscode.Uri, before: ReviewSnapshot, by: string, reason: string, since: number): Promise<{ readonly ok: boolean }> {
		return await vscode.commands.executeCommand('_aiReview.adoptChange', uri, before, by, reason, since);
	}

	async restore(uri: vscode.Uri, snapshot: object): Promise<void> {
		await vscode.commands.executeCommand('_aiReview.restore', uri, snapshot);
	}

	/** Shows the first change of `uri`. */
	async reveal(uri: vscode.Uri, preserveFocus: boolean): Promise<void> {
		await vscode.commands.executeCommand('_aiReview.reveal', uri, preserveFocus);
	}

	/** Accepts or rejects every change of one file. */
	async decideFile(command: ReviewCommand, uri: vscode.Uri): Promise<void> {
		await vscode.commands.executeCommand(command, uri);
	}
}
