/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { agentLoop, ChatTurn, friendly, isCancellation } from './model';
import { PendingEdits } from './pendingEdits';
import { chatPrompt } from './prompts';
import { Settings } from './settings';
import { Marks, Mode, ToolLog, toolsFor, WorkspaceTools } from './tools';

// The chat panel: a webview that shows the conversation, and the code that runs a message.

/** A passage the user attached to a message. */
interface Reference {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly text: string;
}

interface MarkEntry {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly note: string;
}

interface ChatMessage {
	readonly role: 'user' | 'assistant';
	content: string;
	/** User: the mode the message was sent in. */
	readonly mode?: Mode;
	/** User: attached passages. */
	readonly references?: readonly Reference[];
	/** User: what the editor showed when the message was sent. */
	readonly context?: string;
	/** Assistant: the model that answered. */
	readonly model?: string;
	/** Assistant: files it edited. */
	edited?: string[];
	/** Assistant: places it marked. */
	marks?: MarkEntry[];
	/** Assistant: remarks from the app (cut off, stopped). */
	notices?: string[];
	/** Assistant: why the request failed. */
	error?: string;
}

const viewCommands = ['aiReview.acceptAll', 'aiReview.rejectAll', 'aiReview.reviewAll', 'aiAssist.setApiKey', 'aiAssist.openSettings'] as const;
type ViewCommand = typeof viewCommands[number];

/** Messages from the webview. */
type FromView =
	| { readonly type: 'ready' }
	| { readonly type: 'send'; readonly text: string }
	| { readonly type: 'stop' }
	| { readonly type: 'setModel'; readonly id: string }
	| { readonly type: 'setMode'; readonly mode: Mode }
	| { readonly type: 'removeReference'; readonly index: number }
	| { readonly type: 'open'; readonly path: string; readonly line?: number; readonly endLine?: number }
	| { readonly type: 'review'; readonly action: 'open' | 'accept' | 'reject'; readonly uri: string }
	| { readonly type: 'command'; readonly command: ViewCommand };

const historyKey = 'aiAssist.chat.history';
const modeKey = 'aiAssist.chat.mode';
const modes: readonly Mode[] = ['edit', 'read', 'search'];

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {

	static readonly viewId = 'aiAssist.chat';

	private view: vscode.WebviewView | undefined;
	private history: ChatMessage[];
	private references: Reference[] = [];
	private mode: Mode;
	private running: vscode.CancellationTokenSource | undefined;
	private readonly subscription: vscode.Disposable;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly settings: Settings,
		private readonly tools: WorkspaceTools,
		private readonly pending: PendingEdits,
		private readonly marks: Marks,
	) {
		this.history = context.workspaceState.get<ChatMessage[]>(historyKey, []);
		const mode = context.workspaceState.get<Mode>(modeKey, 'edit');
		this.mode = modes.includes(mode) ? mode : 'edit';
		this.subscription = pending.onDidChangeEdits(() => this.post({ type: 'pending', files: this.pendingFiles() }));
	}

	dispose(): void {
		this.running?.cancel();
		this.subscription.dispose();
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		const nonce = crypto.randomBytes(16).toString('base64');
		const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'));
		const style = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'));
		view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
		view.webview.onDidReceiveMessage((message: FromView) => this.onMessage(message));
		view.onDidDispose(() => {
			if (this.view === view) {
				this.view = undefined;
			}
		});
	}

	private post(message: object): void {
		this.view?.webview.postMessage(message);
	}

	private async postState(): Promise<void> {
		const [models, model] = await Promise.all([this.settings.choices(), this.settings.current('chat')]);
		this.post({
			type: 'state',
			history: this.history,
			references: this.references,
			models: models.map(choice => ({ id: choice.id, label: choice.label })),
			model,
			mode: this.mode,
			busy: !!this.running,
			pending: this.pendingFiles(),
			hasFolder: !!vscode.workspace.workspaceFolders?.length,
		});
	}

	/** The files that wait for review, as the webview shows them. */
	private pendingFiles() {
		return this.pending.list().map(file => ({
			uri: file.uri.toString(),
			path: this.tools.display(file.uri),
			isNew: file.isNew,
			linesAdded: file.linesAdded,
			linesRemoved: file.linesRemoved,
		}));
	}

	private save(): Thenable<void> {
		return this.context.workspaceState.update(historyKey, this.history);
	}

	/** Shows the panel and puts the cursor in its input box. */
	async show(): Promise<void> {
		await vscode.commands.executeCommand(`${ChatView.viewId}.focus`);
		this.post({ type: 'focus' });
	}

	/** Starts an empty conversation. */
	async newChat(): Promise<void> {
		this.running?.cancel();
		this.history = [];
		this.references = [];
		this.marks.clear();
		await this.save();
		await this.postState();
	}

	/** The model lists or keys changed. */
	async refresh(): Promise<void> {
		this.settings.refresh();
		await this.postState();
	}

	/** Attaches the selection of the active editor to the next message. */
	async addSelection(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) {
			return;
		}
		const selection = editor.selection;
		const endLine = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line - 1 : selection.end.line;
		const range = new vscode.Range(selection.start.line, 0, endLine, editor.document.lineAt(endLine).text.length);
		this.references.push({
			path: this.tools.display(editor.document.uri),
			startLine: selection.start.line + 1,
			endLine: endLine + 1,
			text: editor.document.getText(range),
		});
		await this.show();
		await this.postState();
	}

	private async onMessage(message: FromView): Promise<void> {
		switch (message.type) {
			case 'ready':
				await this.postState();
				break;
			case 'send':
				await this.send(message.text);
				break;
			case 'stop':
				this.running?.cancel();
				break;
			case 'setModel':
				await this.settings.remember('chat', message.id);
				break;
			case 'setMode':
				if (modes.includes(message.mode)) {
					this.mode = message.mode;
					await this.context.workspaceState.update(modeKey, this.mode);
				}
				break;
			case 'removeReference':
				this.references.splice(message.index, 1);
				await this.postState();
				break;
			case 'open':
				await this.open(message.path, message.line, message.endLine);
				break;
			case 'review': {
				const file = this.pending.list().find(file => file.uri.toString() === message.uri);
				if (file && message.action === 'open') {
					await this.pending.reveal(file.uri, false);
				} else if (file) {
					await this.pending.decideFile(message.action === 'accept' ? 'aiReview.acceptFile' : 'aiReview.rejectFile', file.uri);
				}
				break;
			}
			case 'command':
				if (viewCommands.includes(message.command)) {
					await vscode.commands.executeCommand(message.command);
				}
				break;
		}
	}

	private async open(path: string, line?: number, endLine?: number): Promise<void> {
		try {
			const document = await vscode.workspace.openTextDocument(this.tools.resolve(path));
			const editor = await vscode.window.showTextDocument(document, { preview: false });
			if (line) {
				const first = Math.min(document.lineCount, line) - 1;
				const last = Math.min(document.lineCount, endLine ?? line) - 1;
				editor.selection = new vscode.Selection(first, 0, first, 0);
				editor.revealRange(new vscode.Range(first, 0, last, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
			}
		} catch (err) {
			vscode.window.showWarningMessage(vscode.l10n.t("Could not open {0}: {1}", path, friendly(err)));
		}
	}

	/** What the editor shows, for the model: the active file and where the cursor is. */
	private editorContext(): string | undefined {
		const editor = vscode.window.activeTextEditor;
		if (!editor || !vscode.workspace.getWorkspaceFolder(editor.document.uri)) {
			return undefined;
		}
		const selection = editor.selection;
		const where = selection.isEmpty
			? `cursor at line ${selection.active.line + 1}`
			: `lines ${selection.start.line + 1}-${selection.end.line + 1} selected`;
		return `<editor file="${this.tools.display(editor.document.uri)}" language="${editor.document.languageId}">${where}</editor>`;
	}

	/** The conversation as the model gets it: text turns that alternate, starting with the user. */
	private turns(): ChatTurn[] {
		const out: { role: 'user' | 'assistant'; content: string }[] = [];
		for (const message of this.history) {
			let content = message.content;
			if (message.role === 'user') {
				const parts = [`[Mode: ${message.mode ?? 'edit'}]`];
				if (message.context) {
					parts.push(message.context);
				}
				for (const reference of message.references ?? []) {
					parts.push(`<reference file="${reference.path}" lines="${reference.startLine}-${reference.endLine}">\n${reference.text}\n</reference>`);
				}
				content = `${parts.join('\n')}\n\n${content}`;
			} else {
				if (message.edited?.length) {
					content += `\n[Edited: ${message.edited.join(', ')}]`;
				}
				if (message.marks?.length) {
					content += `\n[Marked: ${message.marks.map(mark => `${mark.path}:${mark.startLine}-${mark.endLine}`).join('; ')}]`;
				}
			}
			if (!content.trim()) {
				continue;
			}
			const last = out[out.length - 1];
			if (last?.role === message.role) {
				last.content += `\n\n${content}`;
			} else {
				out.push({ role: message.role, content });
			}
		}
		while (out.length && out[0].role !== 'user') {
			out.shift();
		}
		return out;
	}

	/** Sends a message as if the user typed it, in the current mode or in `mode`. Resolves when the answer is complete. */
	async ask(text: string, mode?: Mode): Promise<void> {
		if (mode && modes.includes(mode)) {
			this.mode = mode;
			await this.context.workspaceState.update(modeKey, mode);
		}
		await this.send(text);
	}

	private async send(text: string): Promise<void> {
		const content = text.trim();
		if (!content || this.running) {
			return;
		}
		const mode = this.mode;
		const history = this.history;
		this.history.push({ role: 'user', content, mode, references: this.references, context: this.editorContext() });
		this.references = [];
		const answer: ChatMessage = { role: 'assistant', content: '' };
		const source = new vscode.CancellationTokenSource();
		this.running = source;
		await this.postState();
		this.post({ type: 'begin' });

		const log: ToolLog = { edited: new Map(), marks: [] };
		const notices: string[] = [];
		let model: string | undefined;
		try {
			const pick = await this.settings.resolve('chat');
			model = pick.model;
			if (mode === 'search') {
				this.marks.clear();
			}
			const by = `AI (${pick.model})`;
			const turns = this.turns();
			const result = await agentLoop({
				pick,
				system: chatPrompt,
				workspace: await this.tools.describe(),
				turns,
				tools: toolsFor(mode),
				maxRounds: this.settings.maxToolRounds,
				runTool: (name, input) => this.tools.run(name, input, by, log),
				describeTool: (name, input) => this.tools.describeCall(name, input),
				onText: delta => {
					answer.content += delta;
					this.post({ type: 'delta', text: delta });
				},
				onStatus: status => this.post({ type: 'status', text: status }),
				onNotice: notice => notices.push(notice),
				onUsage: tokens => this.post({ type: 'usage', tokens }),
			}, source.token);
			answer.content = result.text;
		} catch (err) {
			if (isCancellation(err) || source.token.isCancellationRequested) {
				notices.push(vscode.l10n.t("Stopped."));
			} else {
				answer.error = friendly(err);
			}
		} finally {
			source.dispose();
			if (this.running === source) {
				this.running = undefined;
			}
		}
		const done: ChatMessage = {
			...answer,
			model,
			edited: [...log.edited.values()].map(uri => this.tools.display(uri)),
			marks: log.marks.map(mark => ({ path: mark.path, startLine: mark.startLine, endLine: mark.endLine, note: mark.note })),
			notices,
		};
		if (this.history !== history) {
			return; // A new chat was started meanwhile.
		}
		this.history.push(done);
		await this.save();
		await this.postState();
	}
}
