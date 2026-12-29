/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { setApiKey } from './apiKey';
import { Attachments, Reference, referenceText } from './attachments';
import { ChatEntry, ChatStore, FileSnapshot } from './chatStore';
import { BackgroundCommands, describeBackground } from './background';
import { canRunCommands, describeShell } from './commands';
import { agentLoop, ChatImage, ChatTurn, describeProblem, friendly, ImageType, imageTypes, isCancellation, ProblemKind, ToolInput, ToolOutcome } from './model';
import { isRiskyCommand, Mode, toMode } from './modes';
import { fileOf, isNotebook } from './notebooks';
import { PendingEdits } from './pendingEdits';
import { choosePlace, runsOnServer } from './place';
import { chatPrompt } from './prompts';
import { projectRules } from './rules';
import { Provider, Settings } from './settings';
import { duration, keepEnds, plainOutput } from './textEdits';
import { SymbolMap } from './symbolMap';
import { Approval, Marks, Question, ToolLog, toolsFor, WorkspaceTools } from './tools';

// The chat panel: a webview that shows the conversation, and the code that runs a message.

interface MarkEntry {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly note: string;
}

/** One thing the assistant did. */
interface Step {
	readonly id: number;
	readonly tool: string;
	readonly label: string;
	path?: string;
	readonly line?: number;
	/** The command line, for a command. */
	command?: string;
	/** What the user is asked. Missing: to run the command and wait for it. */
	kind?: Approval['kind'];
	/** Why the user is asked about a change to a file, or what the important code does. */
	reason?: string;
	/** The new text of that change or the code to mark, while the user is asked. */
	text?: string;
	/** Where the command runs, when that is not the workspace folder. */
	folder?: string;
	/** Of a command: the end of what it printed. */
	output?: string;
	/** What the user is asked to decide for a plan, and their answer. */
	question?: Question;
	answer?: string;
	state: 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'stopped';
	/** Why it failed. */
	problem?: string;
}

/** An answer in the order it came: text, remarks between tool calls, and tool calls. */
type Part =
	| { readonly kind: 'text' | 'progress'; text: string }
	| { readonly kind: 'step'; readonly step: Step };

interface ChatMessage {
	readonly role: 'user' | 'assistant';
	content: string;
	/** User: names the state of the files before the message. */
	readonly id?: string;
	/** User: the mode the message was sent in. */
	readonly mode?: Mode;
	/** User: what was attached. */
	readonly references?: readonly Reference[];
	/** User: the files with project rules that went along, when they are others than before. */
	rules?: readonly string[];
	/** User: what the editor showed when the message was sent. */
	readonly context?: string;
	/** Assistant: the model that answered. */
	model?: string;
	/** Assistant: how the answer came about. Missing in conversations from before this was kept. */
	parts?: Part[];
	/** Assistant: files it changed. */
	edited?: string[];
	/** Assistant: places it marked. */
	marks?: MarkEntry[];
	/** Assistant: remarks from the app (cut off, stopped). */
	notices?: string[];
	/** Assistant: why the request failed. */
	error?: string;
	/** Assistant: what can be done about that. */
	problem?: { readonly kind: ProblemKind; readonly provider: Provider };
	/** Assistant: it ended before it was done, so it can go on. */
	unfinished?: boolean;
}

/** A message that is ready to be sent. */
interface Draft {
	readonly text: string;
	/** The mode it was sent in. */
	readonly mode: Mode;
	readonly references: readonly Reference[];
}

/** An answer that is being written. */
interface Run {
	readonly source: vscode.CancellationTokenSource;
	readonly history: ChatMessage[];
	readonly chat: string;
	/** The files as they were before the current user message. */
	snapshots: FileSnapshot[];
	messageId: string;
	answer: ChatMessage;
	log: ToolLog;
	/** Written while the answer was; goes to the model between two rounds. */
	queue: Draft[];
	/** The commands that wait for the user's answer. */
	readonly questions: Map<Step, (allowed: boolean) => void>;
	/** The open points of a plan that wait for the user's answer. */
	readonly choices: Map<Step, (answer: string | undefined) => void>;
}

const viewCommands = ['aiReview.acceptAll', 'aiReview.rejectAll', 'aiReview.reviewAll', 'aiAssist.setApiKey', 'aiAssist.openSettings', 'workbench.action.files.openFolder'] as const;
type ViewCommand = typeof viewCommands[number];

export type CommandAnswer = 'run' | 'always' | 'skip';

/** Messages from the webview. */
type FromView =
	| { readonly type: 'ready' }
	| { readonly type: 'send'; readonly text: string }
	| { readonly type: 'stop' }
	| { readonly type: 'continue' }
	| { readonly type: 'sendQueued' }
	| { readonly type: 'removeQueued'; readonly index: number }
	| { readonly type: 'answerCommand'; readonly id: number; readonly answer: CommandAnswer }
	| { readonly type: 'answerQuestion'; readonly id: number; readonly answer: string }
	| { readonly type: 'restore'; readonly index: number }
	| { readonly type: 'suggest'; readonly query: string }
	| { readonly type: 'attach'; readonly kind: 'file' | 'folder' | 'problems' | 'changes'; readonly path: string }
	| { readonly type: 'attachImage'; readonly mediaType: string; readonly data: string }
	| { readonly type: 'useActiveFile'; readonly use: boolean }
	| { readonly type: 'copy'; readonly text: string }
	| { readonly type: 'insert'; readonly text: string }
	| { readonly type: 'setModel'; readonly id: string }
	| { readonly type: 'setMode'; readonly mode: Mode }
	| { readonly type: 'removeReference'; readonly index: number }
	| { readonly type: 'open'; readonly path: string; readonly line?: number; readonly endLine?: number }
	| { readonly type: 'review'; readonly action: 'open' | 'accept' | 'reject'; readonly uri: string }
	| { readonly type: 'background'; readonly action: 'show' | 'stop' | 'remove'; readonly id: number }
	| { readonly type: 'setKey'; readonly provider: Provider }
	| { readonly type: 'choosePlace' }
	| { readonly type: 'command'; readonly command: ViewCommand };

/** Where the one conversation was kept before there were several. */
const historyKey = 'aiAssist.chat.history';
const currentKey = 'aiAssist.chat.current';
const allowedCommandsKey = 'aiAssist.allowedCommands';
/** Largest picture the models take, base64 encoded. */
const maxImageLength = 5_000_000;
/** What the chat shows of the output of a command. */
const maxShownOutput = 8000;
/** A background command that ran longer than this is not stopped by a single click. */
const askBeforeStopping = 10 * 60 * 1000;
const modeKey = 'aiAssist.chat.mode';

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {

	static readonly viewId = 'aiAssist.chat';

	private view: vscode.WebviewView | undefined;
	private chat: string;
	private history: ChatMessage[] = [];
	private readonly loaded: Promise<void>;
	private references: Reference[] = [];
	private useActiveFile = true;
	private mode: Mode;
	private running: Run | undefined;
	private lastStep = 0;
	private readonly store: ChatStore;
	private readonly attachments: Attachments;
	private readonly subscription: vscode.Disposable;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly settings: Settings,
		private readonly tools: WorkspaceTools,
		private readonly pending: PendingEdits,
		private readonly marks: Marks,
		private readonly background: BackgroundCommands,
		private readonly symbols: SymbolMap,
	) {
		this.store = new ChatStore(context);
		this.attachments = new Attachments(tools);
		this.chat = context.workspaceState.get<string>(currentKey) ?? crypto.randomUUID();
		this.loaded = this.load();
		this.mode = toMode(context.workspaceState.get(modeKey));
		this.subscription = vscode.Disposable.from(
			pending.onDidChangeEdits(() => this.post({ type: 'pending', files: this.pendingFiles() })),
			background.onDidChange(() => this.post({ type: 'background', commands: this.backgroundCommands() })),
			vscode.window.onDidChangeActiveTextEditor(() => this.post({ type: 'activeFile', path: this.activeFile() })),
			vscode.window.onDidChangeActiveNotebookEditor(() => this.post({ type: 'activeFile', path: this.activeFile() })),
		);
	}

	private async load(): Promise<void> {
		const old = this.context.workspaceState.get<ChatMessage[]>(historyKey);
		if (old?.length) {
			this.history = old;
			await this.save();
		} else {
			this.history = await this.store.load<ChatMessage>(this.chat) ?? [];
		}
		await this.context.workspaceState.update(historyKey, undefined);
	}

	dispose(): void {
		this.running?.source.cancel();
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; img-src data:; script-src 'nonce-${nonce}';">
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

	/** The messages the webview has. */
	private shown: readonly ChatMessage[] = [];

	private async postState(): Promise<void> {
		await this.loaded;
		const [models, model, missingKey] = await Promise.all([this.settings.choices(), this.settings.current('chat'), this.settings.missingKey()]);
		// Only what is new: a long conversation has megabytes, and over SSH they come from the server.
		const history = this.history.slice();
		const changed = history.findIndex((message, index) => message !== this.shown[index]);
		const kept = changed < 0 ? history.length : changed;
		this.shown = history;
		this.post({
			type: 'state',
			kept,
			history: history.slice(kept).map(forWebview),
			live: this.running?.answer,
			queue: this.running?.queue.map(draft => draft.text) ?? [],
			activeFile: this.activeFile(),
			useActiveFile: this.useActiveFile,
			references: this.references,
			models: models.map(choice => ({ id: choice.id, label: choice.label })),
			model,
			missingKey,
			onServer: runsOnServer(),
			mode: this.mode,
			busy: !!this.running,
			pending: this.pendingFiles(),
			background: this.backgroundCommands(),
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

	/** The background commands, as the webview shows them. */
	private backgroundCommands() {
		return this.background.list().map(({ id, command, folder, state, exitCode, startedAt, endedAt }) => ({
			// How long and not since when: the clock of a server can differ.
			id, command, folder, state, exitCode, elapsed: (endedAt ?? Date.now()) - startedAt,
		}));
	}

	private async actOnBackground(action: 'show' | 'stop' | 'remove', id: number): Promise<void> {
		const command = this.background.get(id);
		if (!command) {
			return;
		}
		if (action === 'show') {
			this.background.show(id);
		} else if (action === 'remove') {
			await this.background.remove(id);
		} else {
			if (Date.now() - command.startedAt > askBeforeStopping) {
				const stop = vscode.l10n.t("Stop");
				const picked = await vscode.window.showWarningMessage(vscode.l10n.t("Stop this command? It has been running for {0}.", duration(Date.now() - command.startedAt)), { modal: true, detail: command.command }, stop);
				if (picked !== stop) {
					return;
				}
			}
			await this.background.stop(id);
		}
	}

	private async save(chat = this.chat, history = this.history): Promise<void> {
		if (!history.length) {
			return;
		}
		if (chat === this.chat && this.context.workspaceState.get(currentKey) !== chat) {
			// The first conversation of a workspace: the next start shows it again.
			await this.context.workspaceState.update(currentKey, chat);
		}
		const first = history.find(message => message.role === 'user');
		await this.store.save(chat, (first?.content ?? '').replace(/\s+/g, ' ').slice(0, 80), history);
	}

	/** Shows the panel and puts the cursor in its input box. */
	async show(): Promise<void> {
		await vscode.commands.executeCommand(`${ChatView.viewId}.focus`);
		this.post({ type: 'focus' });
	}

	/** Starts an empty conversation. The current one stays in the list. */
	newChat(): Promise<void> {
		return this.switchTo(crypto.randomUUID(), []);
	}

	private async switchTo(chat: string, history: ChatMessage[]): Promise<void> {
		await this.loaded;
		this.running?.source.cancel();
		this.running = undefined;
		this.updateBadge();
		this.chat = chat;
		this.history = history;
		this.references = [];
		this.marks.clear();
		await this.context.workspaceState.update(currentKey, chat);
		await this.postState();
	}

	/** Lets the user pick an earlier conversation, or delete some. */
	async pickChat(): Promise<void> {
		await this.loaded;
		type Item = vscode.QuickPickItem & { readonly entry: ChatEntry };
		const remove: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: vscode.l10n.t("Delete") };
		const items = () => this.store.list().map((entry): Item => ({
			label: entry.title || vscode.l10n.t("(no title)"),
			description: `${new Date(entry.updated).toLocaleString()}${entry.id === this.chat ? ` · ${vscode.l10n.t("current")}` : ''}`,
			buttons: entry.id === this.chat ? [] : [remove],
			entry,
		}));
		const picker = vscode.window.createQuickPick<Item>();
		picker.placeholder = vscode.l10n.t("Earlier chats in this workspace");
		picker.items = items();
		picker.onDidTriggerItemButton(async ({ item }) => {
			await this.store.delete(item.entry.id);
			picker.items = items();
		});
		picker.onDidAccept(async () => {
			const entry = picker.selectedItems[0]?.entry;
			picker.hide();
			if (entry && entry.id !== this.chat) {
				await this.switchTo(entry.id, await this.store.load<ChatMessage>(entry.id) ?? []);
				await this.show();
			}
		});
		picker.onDidHide(() => picker.dispose());
		picker.show();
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
		await this.attach({
			kind: 'lines',
			path: this.tools.display(editor.document.uri),
			startLine: selection.start.line + 1,
			endLine: endLine + 1,
			text: editor.document.getText(range),
		});
		await this.show();
	}

	/** Attaches what is selected in the terminal to the next message. */
	async addTerminalSelection(): Promise<void> {
		const terminal = vscode.window.activeTerminal;
		const text = terminal?.selection?.trim();
		if (text) {
			await this.attach({ kind: 'terminal', path: terminal!.name, text: keepEnds(text, 60_000) });
			await this.show();
		}
	}

	/** Attaches files or folders to the next message. */
	async addFiles(uris: readonly vscode.Uri[]): Promise<void> {
		for (const uri of uris.filter(uri => vscode.workspace.getWorkspaceFolder(uri))) {
			const isFolder = !!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory);
			await this.attach({ kind: isFolder ? 'folder' : 'file', path: `${this.tools.display(uri)}${isFolder ? '/' : ''}` });
		}
		await this.show();
	}

	private async attach(reference: Reference): Promise<void> {
		const isSame = (other: Reference) => other.kind === reference.kind && other.path === reference.path && other.startLine === reference.startLine && other.endLine === reference.endLine;
		if (reference.kind === 'image' || reference.kind === 'terminal' || !this.references.some(isSame)) {
			this.references.push(reference);
		}
		this.post({ type: 'references', references: this.references });
	}

	private async onMessage(message: FromView): Promise<void> {
		switch (message.type) {
			case 'ready':
				this.shown = [];
				await this.postState();
				break;
			case 'send':
				await this.send(message.text);
				break;
			case 'stop':
				this.stop();
				break;
			case 'continue':
				await this.continue();
				break;
			case 'sendQueued': {
				// Stops the work and starts again with what was written meanwhile.
				const run = this.running;
				const drafts = run?.queue.splice(0) ?? [];
				if (run && drafts.length) {
					run.source.cancel();
					await this.finished(run);
					await this.start(joinDrafts(drafts));
				}
				break;
			}
			case 'removeQueued':
				this.running?.queue.splice(message.index, 1);
				this.postQueue();
				break;
			case 'answerCommand':
				await this.answerCommand(message.answer, message.id);
				break;
			case 'answerQuestion':
				this.answerQuestion(message.answer, message.id);
				break;
			case 'restore':
				await this.restore(message.index);
				break;
			case 'suggest':
				this.post({ type: 'suggestions', query: message.query, items: await this.attachments.suggest(message.query) });
				break;
			case 'attach':
				await this.attach({ kind: message.kind, path: message.path });
				break;
			case 'attachImage':
				if (!imageTypes.includes(message.mediaType as ImageType) || message.data.length > maxImageLength) {
					vscode.window.showWarningMessage(vscode.l10n.t("The picture cannot be attached: it has to be PNG, JPEG, GIF or WebP and smaller than 3.5 MB."));
				} else {
					await this.attach({ kind: 'image', path: vscode.l10n.t("Picture"), image: { mediaType: message.mediaType as ImageType, data: message.data } });
				}
				break;
			case 'useActiveFile':
				this.useActiveFile = message.use;
				break;
			case 'copy':
				await vscode.env.clipboard.writeText(message.text);
				break;
			case 'insert':
				await this.insert(message.text);
				break;
			case 'setModel':
				await this.settings.remember('chat', message.id);
				this.post({ type: 'missingKey', provider: await this.settings.missingKey() });
				break;
			case 'setMode':
				this.mode = toMode(message.mode);
				await this.context.workspaceState.update(modeKey, this.mode);
				break;
			case 'removeReference':
				this.references.splice(message.index, 1);
				this.post({ type: 'references', references: this.references });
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
			case 'background':
				await this.actOnBackground(message.action, message.id);
				break;
			case 'setKey':
				if (await setApiKey(this.settings, message.provider)) {
					await this.refresh();
					const last = this.history[this.history.length - 1];
					if ((last?.problem?.kind === 'noKey' || last?.problem?.kind === 'badKey') && await this.settings.key(message.provider)) {
						// What was asked could not be sent for lack of the key.
						await this.continue();
					}
				}
				break;
			case 'choosePlace':
				await choosePlace();
				break;
			case 'command':
				if (viewCommands.includes(message.command)) {
					await vscode.commands.executeCommand(message.command);
				}
				break;
		}
	}

	private async open(path: string, line?: number, endLine?: number): Promise<void> {
		try {
			// A cell is named "path cell 3".
			const [, file, cell] = /^(.*?)(?: cell (\d+))?$/.exec(path)!;
			const uri = this.tools.resolve(file);
			if (isNotebook(uri)) {
				const notebook = await vscode.workspace.openNotebookDocument(uri);
				const index = Math.min(notebook.cellCount, Number(cell ?? 1)) - 1;
				await vscode.window.showNotebookDocument(notebook, { preview: false, ...(cell && index >= 0 ? { selections: [new vscode.NotebookRange(index, index + 1)] } : {}) });
				return;
			}
			const document = await vscode.workspace.openTextDocument(uri);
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

	/** Puts code from an answer at the cursor of the active editor. */
	private async insert(text: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showWarningMessage(vscode.l10n.t("Open a file to insert the code into."));
			return;
		}
		await editor.edit(edit => edit.replace(editor.selection, text));
		await vscode.window.showTextDocument(editor.document, editor.viewColumn);
	}

	/** The file in the active editor, when it belongs to the workspace. */
	private activeFile(): string | undefined {
		const uri = vscode.window.activeNotebookEditor?.notebook.uri ?? vscode.window.activeTextEditor?.document.uri;
		return uri && vscode.workspace.getWorkspaceFolder(uri) ? this.tools.display(uri) : undefined;
	}

	/** What the editor shows, for the model: the active file and where the cursor is. */
	private editorContext(): string | undefined {
		const editor = vscode.window.activeTextEditor;
		const notebook = vscode.window.activeNotebookEditor;
		if (this.useActiveFile && notebook && !(editor && fileOf(editor.document.uri).toString() === notebook.notebook.uri.toString()) && vscode.workspace.getWorkspaceFolder(notebook.notebook.uri)) {
			return `<editor file="${this.tools.display(notebook.notebook.uri)}">cell ${notebook.selection.start + 1} selected</editor>`;
		}
		if (!this.useActiveFile || !editor || !vscode.workspace.getWorkspaceFolder(fileOf(editor.document.uri))) {
			return undefined;
		}
		const selection = editor.selection;
		const where = selection.isEmpty
			? `cursor at line ${selection.active.line + 1}`
			: `lines ${selection.start.line + 1}-${selection.end.line + 1} selected`;
		return `<editor file="${this.tools.display(editor.document.uri)}" language="${editor.document.languageId}">${where}</editor>`;
	}

	/** A user message as the model gets it. `before` is what the assistant did since the last one. */
	private userTurn(message: ChatMessage, before = ''): ChatTurn {
		const parts = [
			`[Mode: ${toMode(message.mode)}]`,
			before,
			message.context ?? '',
			...(message.references ?? []).map(referenceText),
		];
		return {
			role: 'user',
			content: `${parts.filter(part => part).join('\n')}\n\n${message.content}`,
			images: message.references?.flatMap(reference => reference.image ?? []),
		};
	}

	/** The conversation as the model gets it: text turns that alternate, starting with the user. */
	private turns(): ChatTurn[] {
		const out: { role: 'user' | 'assistant'; content: string; images?: readonly ChatImage[] }[] = [];
		let done: string[] = [];
		for (const message of this.history) {
			let turn: ChatTurn;
			if (message.role === 'user') {
				turn = this.userTurn(message, done.length ? `<your_work_so_far>\n${done.join('\n')}\n</your_work_so_far>` : '');
				done = [];
			} else {
				done.push(...describeWork(message));
				turn = { role: 'assistant', content: message.content };
			}
			if (!turn.content.trim()) {
				continue;
			}
			const last = out[out.length - 1];
			if (last?.role === turn.role) {
				last.content += `\n\n${turn.content}`;
				last.images = [...last.images ?? [], ...turn.images ?? []];
			} else {
				out.push({ ...turn });
			}
		}
		while (out.length && out[0].role !== 'user') {
			out.shift();
		}
		return out;
	}

	/** Sends a message as if the user typed it, in the current mode or in `mode`. Resolves when the answer is complete. */
	async ask(text: string, mode?: Mode): Promise<void> {
		if (mode) {
			this.mode = toMode(mode);
			await this.context.workspaceState.update(modeKey, this.mode);
		}
		await this.send(text);
	}

	/** Sends a message, or lines it up when an answer is being written. */
	private async send(text: string): Promise<void> {
		await this.loaded;
		if (!text.trim() && !this.references.some(reference => reference.kind === 'image')) {
			return;
		}
		const draft = { text: text.trim(), references: this.references, mode: this.mode };
		this.references = [];
		this.post({ type: 'references', references: [] });
		if (this.running) {
			const { queue, choices } = this.running;
			queue.push(draft);
			this.postQueue();
			// It takes the place of an answer to what the assistant asks.
			choices.forEach(resolve => resolve(undefined));
			return;
		}
		await this.start(draft);
	}

	/** Ends the answer that is being written. */
	stop(): void {
		this.running?.source.cancel();
	}

	private postQueue(): void {
		this.post({ type: 'queue', queue: this.running?.queue.map(draft => draft.text) ?? [] });
	}

	/** Goes on after an answer that ended early. */
	private async continue(): Promise<void> {
		const last = this.history[this.history.length - 1];
		if (this.running || last?.role !== 'assistant') {
			return;
		}
		const question = this.history[this.history.length - 2];
		if (!last.content.trim() && !last.parts?.length && question?.role === 'user') {
			// Nothing came of it: the same again.
			this.history.pop();
			await this.run(question);
		} else {
			await this.start({ text: vscode.l10n.t("Continue from where you stopped."), references: [], mode: question?.role === 'user' ? toMode(question.mode) : this.mode });
		}
	}

	private async userMessage(draft: Draft): Promise<ChatMessage> {
		return { role: 'user', id: crypto.randomUUID(), content: draft.text, mode: draft.mode, references: await this.attachments.resolve(draft.references), context: await this.messageContext() };
	}

	/** What the editor adds to a message by itself. */
	private async messageContext(): Promise<string | undefined> {
		const editor = this.editorContext();
		await this.background.ready;
		const commands = this.background.list().map(command => describeBackground({ ...command, command: command.command.replace(/\s+/g, ' ').slice(0, 300) }).replace('\n', ' '));
		return [...(editor ? [editor] : []), ...(commands.length ? [`<background_commands>\n${commands.join('\n')}\n</background_commands>`] : [])].join('\n') || undefined;
	}

	private async start(draft: Draft): Promise<void> {
		const chat = this.chat;
		const message = await this.userMessage(draft);
		if (this.chat !== chat) {
			return;
		}
		if (this.running) {
			// Another message was faster.
			this.running.queue.push(draft);
			this.postQueue();
			return;
		}
		this.history.push(message);
		await this.run(message);
	}

	/** Runs that ended, for who waits for that. */
	private readonly ends = new WeakMap<Run, Promise<void>>();

	private async finished(run: Run): Promise<void> {
		await this.ends.get(run);
	}

	/** Has the model answer `question`, the last message of the conversation. */
	private async run(question: ChatMessage): Promise<void> {
		const run: Run = {
			source: new vscode.CancellationTokenSource(),
			history: this.history,
			chat: this.chat,
			snapshots: [],
			messageId: question.id ?? '',
			answer: newAnswer(),
			log: newLog(),
			queue: [],
			questions: new Map(),
			choices: new Map(),
		};
		this.running = run;
		const end = this.answer(run, toMode(question.mode));
		this.ends.set(run, end);
		await end;
		// Written after the model asked for messages for the last time. After a stop it goes back to the
		// input: a stop is not a reason to start again.
		if (this.chat === run.chat && !this.running && run.queue.length) {
			const draft = joinDrafts(run.queue);
			if (run.answer.unfinished) {
				this.references = [...draft.references, ...this.references];
				this.post({ type: 'references', references: this.references });
				this.post({ type: 'draft', text: draft.text });
			} else {
				await this.start(draft);
			}
		}
	}

	private async answer(run: Run, mode: Mode): Promise<void> {
		await Promise.all([this.save(), this.postState()]);
		const isCurrent = () => this.running === run;
		const post = (message: object) => {
			if (isCurrent()) {
				this.post(message);
			}
		};
		const add = (kind: 'text' | 'progress', delta: string) => {
			const parts = run.answer.parts!;
			const last = parts[parts.length - 1];
			if (last?.kind === kind) {
				last.text += delta;
			} else {
				parts.push({ kind, text: delta });
			}
			post({ type: 'delta', kind, text: delta });
		};
		let provider: Provider = 'claude';
		try {
			const pick = await this.settings.resolve('chat');
			provider = pick.provider;
			run.answer.model = pick.model;
			const withCommands = canRunCommands(this.context);
			const folders = vscode.workspace.workspaceFolders ?? [];
			const [workspace, rules, symbolMap] = await Promise.all([this.tools.describe(), projectRules(folders, uri => this.tools.display(uri)), this.symbols.forMessage()]);
			this.showRules(run, rules?.files ?? []);
			await agentLoop({
				pick,
				system: chatPrompt,
				workspace: [workspace, ...(withCommands && (mode === 'run' || mode === 'auto') ? [describeShell()] : []), ...(rules ? [rules.text] : []), ...(symbolMap ? [symbolMap] : [])].join('\n\n'),
				turns: this.turns(),
				tools: toolsFor(mode, withCommands),
				maxRounds: this.settings.maxToolRounds,
				runTool: (name, input) => this.runTool(run, mode, name, input, `AI (${pick.model})`, post),
				takeMessage: () => this.takeQueued(run, mode, pick.model),
				onText: delta => {
					run.answer.content += delta;
					add('text', delta);
				},
				onProgress: delta => add('progress', delta),
				onStatus: status => post({ type: 'status', text: status }),
				onNotice: notice => {
					run.answer.notices!.push(notice);
					run.answer.unfinished = true;
				},
				onUsage: tokens => post({ type: 'usage', tokens }),
			}, run.source.token);
		} catch (err) {
			run.answer.unfinished = true;
			if (isCancellation(err) || run.source.token.isCancellationRequested) {
				run.answer.notices!.push(vscode.l10n.t("Stopped."));
			} else {
				const { kind, message } = describeProblem(err, provider);
				run.answer.error = message;
				run.answer.problem = { kind, provider };
			}
		} finally {
			run.source.dispose();
		}
		this.complete(run);
		run.history.push(run.answer);
		await this.save(run.chat, run.history);
		if (isCurrent()) {
			this.running = undefined;
			await this.postState();
		}
	}

	/** Shows which files with project rules go along: they come from the project, and the assistant follows them. */
	private showRules(run: Run, files: readonly string[]): void {
		const shown = run.history.findLast(message => message.rules)?.rules ?? [];
		const question = run.history[run.history.length - 1];
		if (question?.role === 'user' && files.join('\n') !== shown.join('\n')) {
			// A new object: the webview has the old one.
			run.history[run.history.length - 1] = { ...question, rules: files };
			this.postState();
		}
	}

	/** Writes down what the current answer did. */
	private complete(run: Run): void {
		const { answer, log } = run;
		answer.edited = [...log.edited.values()].map(uri => this.tools.display(uri));
		answer.marks = log.marks.map(mark => ({ path: mark.path, startLine: mark.startLine, endLine: mark.endLine, note: mark.note }));
		for (const part of answer.parts!) {
			if (part.kind === 'step' && (part.step.state === 'running' || part.step.state === 'waiting')) {
				part.step.state = 'stopped';
			}
		}
	}

	/** What the user wrote meanwhile, as the next message of the conversation; what follows is a new answer. */
	private takeQueued(run: Run, mode: Mode, model: string): ChatTurn | undefined {
		// What was sent in another mode has other tools, so it is for an answer of its own after this one.
		if (!run.queue.length || this.running !== run || run.queue.some(draft => draft.mode !== mode)) {
			return undefined;
		}
		const draft = joinDrafts(run.queue.splice(0));
		this.complete(run);
		// Files attached now are only named: the model is at work and can read them.
		const references = draft.references.filter(reference => reference.text !== undefined || reference.image);
		const named = draft.references.filter(reference => !references.includes(reference)).map(reference => reference.path);
		const message: ChatMessage = {
			role: 'user',
			id: crypto.randomUUID(),
			content: named.length ? `${draft.text}\n\n(${named.map(name => `@${name}`).join(' ')})` : draft.text,
			mode,
			references,
		};
		run.history.push(run.answer, message);
		run.answer = { ...newAnswer(), model };
		run.log = newLog();
		run.snapshots = [];
		run.messageId = message.id!;
		this.save();
		this.postState();
		return this.userTurn(message);
	}

	private async runTool(run: Run, mode: Mode, name: string, input: ToolInput, by: string, post: (message: object) => void): Promise<ToolOutcome> {
		const step: Step = {
			id: ++this.lastStep,
			tool: name,
			...this.tools.describeCall(name, input),
			...(name === 'run_command' ? { command: String(input.command).trim(), ...(input.background ? { kind: 'background' } : {}) } : {}),
			state: 'running',
		};
		run.answer.parts!.push({ kind: 'step', step });
		const update = () => post({ type: 'step', step });
		update();
		let lastOutput = 0;
		const outcome = await this.tools.run(name, input, {
			by,
			log: run.log,
			token: run.source.token,
			willChange: uri => this.keepSnapshot(run, uri),
			approve: async ({ kind, command, folder, reason, text }) => {
				step.command = command;
				step.kind = kind;
				step.folder = folder;
				step.reason = reason;
				step.text = text;
				const allowed = await this.approve(run, mode, step, update);
				step.text = undefined;
				update();
				return allowed;
			},
			ask: async question => {
				step.question = question;
				const answer = await this.choose(run, step, update);
				step.answer = answer;
				return answer;
			},
			plan: currentPlan([...run.history, run.answer]),
			hasMessage: () => run.queue.length > 0,
			onOutput: output => {
				step.output = plainOutput(output.slice(-maxShownOutput));
				if (Date.now() - lastOutput > 150) {
					lastOutput = Date.now();
					update();
				}
			},
		}).catch((error): ToolOutcome => ({ ok: false, text: `Tool failed: ${error instanceof Error ? error.message : String(error)}` }));
		step.path ??= outcome.path;
		if (step.state === 'running') {
			step.state = run.source.token.isCancellationRequested && step.kind !== 'background' ? 'stopped' : outcome.ok ? 'done' : 'failed';
		}
		if (step.command && step.state !== 'skipped') {
			// The first line says how it ended.
			step.problem = outcome.ok ? undefined : outcome.text.split('\n')[0];
		} else if (!outcome.ok) {
			step.problem = outcome.text.slice(0, 300);
		}
		update();
		return outcome;
	}

	/**
	 * Keeps `uri` as it is before the first change that comes from the current user message. Returns how to
	 * forget it when the change was not made: going back would take away what the user does in the file.
	 */
	private async keepSnapshot(run: Run, uri: vscode.Uri): Promise<() => Promise<void>> {
		const { messageId, snapshots } = run;
		if (!messageId || snapshots.some(snapshot => snapshot.uri === uri.toString())) {
			return async () => { };
		}
		const snapshot: FileSnapshot = { uri: uri.toString(), state: await this.pending.snapshot(uri) };
		snapshots.push(snapshot);
		await this.store.saveCheckpoint(run.chat, messageId, snapshots);
		return async () => {
			snapshots.splice(snapshots.indexOf(snapshot), 1);
			await this.store.saveCheckpoint(run.chat, messageId, snapshots);
		};
	}

	// --- commands and changes that need the user's word

	private async approve(run: Run, mode: Mode, step: Step, update: () => void): Promise<boolean> {
		if (mode === 'auto' && canAlwaysRun(step) && !isRiskyCommand(step.command ?? '')) {
			return true;
		}
		// The folder counts too: the same command does something else elsewhere.
		if (canAlwaysRun(step) && this.context.workspaceState.get<string[]>(allowedCommandsKey, []).includes(commandKey(step))) {
			return true;
		}
		step.state = 'waiting';
		update();
		const allowed = await new Promise<boolean>(resolve => {
			const cancellation = run.source.token.onCancellationRequested(() => resolve(false));
			run.questions.set(step, allowed => {
				cancellation.dispose();
				resolve(allowed);
			});
			this.updateBadge();
		});
		run.questions.delete(step);
		this.updateBadge();
		step.state = allowed ? 'running' : 'skipped';
		update();
		return allowed;
	}

	/** Answers the command `id`, or the one that waits when none is given. Returns whether there was one. */
	async answerCommand(answer: CommandAnswer, id?: number): Promise<boolean> {
		for (const [step, resolve] of this.running?.questions ?? []) {
			if (id === undefined || step.id === id) {
				if (answer === 'always' && canAlwaysRun(step)) {
					const allowed = this.context.workspaceState.get<string[]>(allowedCommandsKey, []);
					await this.context.workspaceState.update(allowedCommandsKey, [...allowed, commandKey(step)]);
				}
				resolve(answer !== 'skip');
				return true;
			}
		}
		return false;
	}

	/** Has the user decide a point of a plan. */
	private async choose(run: Run, step: Step, update: () => void): Promise<string | undefined> {
		step.state = 'waiting';
		update();
		const answer = await new Promise<string | undefined>(resolve => {
			const cancellation = run.source.token.onCancellationRequested(() => resolve(undefined));
			run.choices.set(step, answer => {
				cancellation.dispose();
				resolve(answer);
			});
			this.updateBadge();
		});
		run.choices.delete(step);
		this.updateBadge();
		step.state = answer !== undefined || run.source.token.isCancellationRequested ? 'running' : 'skipped';
		return answer;
	}

	/** Whether a question of a plan waits for the user. */
	get isAsking(): boolean {
		return !!this.running?.choices.size;
	}

	/** Answers the question `id` of a plan, or the one that waits when none is given. Returns whether there was one. */
	answerQuestion(answer: string, id?: number): boolean {
		for (const [step, resolve] of this.running?.choices ?? []) {
			if ((id === undefined || step.id === id) && answer.trim()) {
				resolve(answer.trim());
				return true;
			}
		}
		return false;
	}

	/** Forgets the commands that run without a question. */
	async forgetAllowedCommands(): Promise<void> {
		await this.context.workspaceState.update(allowedCommandsKey, undefined);
		vscode.window.showInformationMessage(vscode.l10n.t("AI Assist asks again before every command in this workspace."));
	}

	/** Tells on the icon of the panel that a question waits, for when the panel is not visible. */
	private updateBadge(): void {
		if (this.view) {
			const waiting = (this.running?.questions.size ?? 0) + (this.running?.choices.size ?? 0);
			this.view.badge = waiting ? { value: waiting, tooltip: vscode.l10n.t("The assistant waits for your answer") } : undefined;
		}
		vscode.commands.executeCommand('setContext', 'aiAssist.commandWaiting', !!this.running?.questions.size);
	}

	// --- going back

	/** Puts files and conversation back to before the user message at `index` and returns the message to the input. */
	async restore(index: number, confirmed = false): Promise<void> {
		await this.loaded;
		const message = this.history[index];
		if (message?.role !== 'user' || this.running) {
			return;
		}
		// Of each file, the state before the first message that changed it.
		const files = new Map<string, FileSnapshot>();
		for (const { role, id } of this.history.slice(index)) {
			for (const file of role === 'user' && id ? await this.store.loadCheckpoint(this.chat, id) : []) {
				if (!files.has(file.uri)) {
					files.set(file.uri, file);
				}
			}
		}
		if (!confirmed) {
			const names = [...files.keys()].map(uri => this.tools.display(vscode.Uri.parse(uri)));
			const go = vscode.l10n.t("Go Back");
			const picked = await vscode.window.showWarningMessage(vscode.l10n.t("Go back to before this message?"), {
				modal: true,
				detail: names.length
					? vscode.l10n.t("These files become what they were before it. Changes you made in them since are lost, too:\n{0}\n\nWhat commands did is not undone. The message returns to the input box.", names.slice(0, 15).join('\n') + (names.length > 15 ? '\n…' : ''))
					: vscode.l10n.t("The assistant changed no files since. The message returns to the input box."),
			}, go);
			if (picked !== go || this.running || this.history[index] !== message) {
				return;
			}
		}
		const failed: string[] = [];
		for (const file of files.values()) {
			const uri = vscode.Uri.parse(file.uri);
			try {
				await this.pending.restore(uri, file.state);
			} catch (error) {
				failed.push(`${this.tools.display(uri)}: ${friendly(error)}`);
			}
		}
		if (failed.length) {
			// The conversation stays, so that it can be tried again.
			vscode.window.showErrorMessage(vscode.l10n.t("Some files could not be put back: {0}", failed.join('; ')));
			return;
		}
		this.history.length = index;
		this.references = [...message.references ?? [], ...this.references];
		await (index ? this.save() : this.store.delete(this.chat));
		await this.postState();
		this.post({ type: 'draft', text: message.content });
	}
}

/** A message without what the webview does not show: the text of the attached files. */
function forWebview(message: ChatMessage): ChatMessage {
	return message.references?.some(reference => reference.text !== undefined && reference.kind !== 'terminal')
		? { ...message, references: message.references.map(reference => reference.kind === 'terminal' ? reference : { ...reference, text: undefined }) }
		: message;
}

function newAnswer(): ChatMessage {
	return { role: 'assistant', content: '', parts: [], notices: [] };
}

function newLog(): ToolLog {
	return { edited: new Map(), marks: [], started: new Set() };
}

function canAlwaysRun({ kind }: Step): boolean {
	return kind !== 'stop' && kind !== 'change' && kind !== 'important';
}

/** What Always Run allows. In the background a command has no time limit, so that is allowed on its own. */
function commandKey(step: Step): string {
	return JSON.stringify([step.command, step.folder ?? '', ...(step.kind === 'background' ? ['background'] : [])]);
}

function joinDrafts(drafts: readonly Draft[]): Draft {
	return { text: drafts.map(draft => draft.text).join('\n\n'), references: drafts.flatMap(draft => draft.references), mode: drafts[drafts.length - 1].mode };
}

/** The path of the plan that was saved last. */
function currentPlan(history: readonly ChatMessage[]): string | undefined {
	return history.flatMap(message => message.parts ?? []).flatMap(part => part.kind === 'step' ? [part.step] : []).findLast(step => step.tool === 'save_plan' && step.state === 'done')?.path;
}

/** What an answer did, for the model: later requests hold its text but not its tool calls. */
function describeWork(message: ChatMessage): string[] {
	const out: string[] = [];
	const read = new Set<string>();
	for (const part of message.parts ?? []) {
		if (part.kind !== 'step') {
			continue;
		}
		const { tool, command, kind, label, state, problem, path, question, answer } = part.step;
		if (question) {
			out.push(`Asked: ${question.text} ${answer === undefined ? '(not answered)' : `The user decided: ${answer}`}`);
		} else if (kind === 'background' || tool === 'stop_command') {
			out.push(`${label}${command ? ` \`${command}\`` : ''}: ${kind === 'background' && state === 'done' ? 'started' : problem ?? state}`);
		} else if (command) {
			out.push(`Ran \`${command}\`: ${state === 'done' ? 'exit code 0' : problem ?? state}`);
		} else if (tool === 'save_plan' && state === 'done') {
			out.push(`Saved the plan in ${path}`);
		} else if (tool === 'write_temp_file' && state === 'done') {
			out.push(`Wrote the temporary file ${path}`);
		} else if (tool === 'read_file' && path) {
			read.add(path);
		}
	}
	if (read.size) {
		out.unshift(`Read: ${[...read].join(', ')}`);
	}
	if (message.edited?.length) {
		out.push(`Edited: ${message.edited.join(', ')}`);
	}
	if (message.marks?.length) {
		out.push(`Marked: ${message.marks.map(mark => `${mark.path}:${mark.startLine}-${mark.endLine}`).join('; ')}`);
	}
	if (message.unfinished) {
		out.push('This answer was ended before you were done.');
	}
	return out;
}
