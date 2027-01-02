/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import type { Draft } from './chatMessages';
import { writeWhole } from './tempFiles';

// Conversations and the state of files before each message, kept as files in the storage of the
// extension. The list of conversations is in the workspace state, so that it is there at once.

const indexKey = 'aiAssist.chats';
/** The name of the file with what the user has not sent. */
const draftKey = 'aiAssist.chat.draft';
const maxChats = 100;

export interface ChatEntry {
	readonly id: string;
	readonly title: string;
	/** Time of the last message. */
	readonly updated: number;
}

/** A file as it was, for going back to it. */
export interface FileSnapshot {
	readonly uri: string;
	/** What the review keeps about the file; see `_aiReview.snapshot`. */
	readonly state: object;
	/** When it was taken. Renames after that are followed. */
	readonly at?: number;
}

export class ChatStore {

	private readonly root: vscode.Uri;
	/** Writes come one after the other, so that the last one wins. */
	private writing: Promise<void> = Promise.resolve();

	constructor(private readonly context: vscode.ExtensionContext) {
		// Not in context.storageUri: over SSH the server can still hold the folder for the last window when the
		// next one opens, which then gets another, empty one. The ids are unique across workspaces.
		this.root = vscode.Uri.joinPath(context.globalStorageUri, 'chats');
	}

	/** The conversations, the latest first. */
	list(): ChatEntry[] {
		return this.context.workspaceState.get<ChatEntry[]>(indexKey, []).slice().sort((a, b) => b.updated - a.updated);
	}

	private folder(chat: string): vscode.Uri {
		return vscode.Uri.joinPath(this.root, chat);
	}

	private async read<T>(uri: vscode.Uri): Promise<T | undefined> {
		await this.writing;
		try {
			return JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
		} catch {
			return undefined;
		}
	}

	private queue(task: () => Promise<void>): Promise<void> {
		this.writing = this.writing.then(task).catch(error => console.error('[ai-assist] could not store the conversation', error));
		return this.writing;
	}

	private write(uri: vscode.Uri, value: unknown): Promise<void> {
		// Turned into text now: the value goes on changing.
		const text = JSON.stringify(value);
		return this.queue(async () => writeWhole(uri, text));
	}

	load<T>(chat: string): Promise<T[] | undefined> {
		return this.read<T[]>(vscode.Uri.joinPath(this.folder(chat), 'messages.json'));
	}

	async save(chat: string, title: string, messages: readonly unknown[]): Promise<void> {
		const others = this.list().filter(entry => entry.id !== chat);
		await this.context.workspaceState.update(indexKey, [{ id: chat, title, updated: Date.now() }, ...others.slice(0, maxChats - 1)]);
		await this.write(vscode.Uri.joinPath(this.folder(chat), 'messages.json'), messages);
		for (const old of others.slice(maxChats - 1)) {
			await this.deleteFolder(old.id);
		}
	}

	async delete(chat: string): Promise<void> {
		await this.context.workspaceState.update(indexKey, this.list().filter(entry => entry.id !== chat));
		await this.deleteFolder(chat);
	}

	private deleteFolder(chat: string): Promise<void> {
		return this.queue(async () => {
			try {
				await vscode.workspace.fs.delete(this.folder(chat), { recursive: true });
			} catch {
				// It was never written.
			}
		});
	}

	// --- what the user has not sent

	private draft(name: string): vscode.Uri {
		return vscode.Uri.joinPath(this.root, `draft-${name}.json`);
	}

	async loadDraft(): Promise<Draft | undefined> {
		const name = this.context.workspaceState.get<string>(draftKey);
		return name ? this.read<Draft>(this.draft(name)) : undefined;
	}

	/** Undefined when there is nothing. Not in the workspace state, because pictures are large. */
	async saveDraft(draft: Draft | undefined): Promise<void> {
		const known = this.context.workspaceState.get<string>(draftKey);
		if (draft) {
			const name = known ?? crypto.randomUUID();
			if (!known) {
				await this.context.workspaceState.update(draftKey, name);
			}
			await this.write(this.draft(name), draft);
		} else if (known) {
			await this.queue(async () => vscode.workspace.fs.delete(this.draft(known)).then(undefined, () => { /* It was never written. */ }));
		}
	}

	// --- files before a message

	private checkpoint(chat: string, message: string): vscode.Uri {
		return vscode.Uri.joinPath(this.folder(chat), `before-${message}.json`);
	}

	saveCheckpoint(chat: string, message: string, files: readonly FileSnapshot[]): Promise<void> {
		return this.write(this.checkpoint(chat, message), files);
	}

	async loadCheckpoint(chat: string, message: string): Promise<FileSnapshot[]> {
		return await this.read<FileSnapshot[]>(this.checkpoint(chat, message)) ?? [];
	}
}
