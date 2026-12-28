/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { shiftSpan, Span, withEol } from './textEdits';

// Edits made by the AI that wait for review. The new text is already in the document (so the
// project builds and runs with it); the old text is kept here until the edit is accepted or
// rejected. Each edit is highlighted and carries Accept / Reject / Diff above it.

export interface PendingEdit {
	readonly id: number;
	readonly uri: vscode.Uri;
	/** Where the new text is now. Follows the document as it changes. */
	span: Span;
	/** What the new text replaced. */
	readonly oldText: string;
	/** Who made it, e.g. `AI (claude-opus-5-6)`. */
	readonly by: string;
	/** The edit created the file; rejecting it deletes the file. */
	readonly created: boolean;
}

const originalScheme = 'ai-assist-original';

export class PendingEdits implements vscode.CodeLensProvider, vscode.Disposable {

	private readonly edits: PendingEdit[] = [];
	private nextId = 1;
	private readonly disposables: vscode.Disposable[] = [];

	private readonly changed = new vscode.EventEmitter<void>();
	/** Fires when an edit is added, accepted, rejected or moved. */
	readonly onDidChangeEdits = this.changed.event;
	readonly onDidChangeCodeLenses = this.changed.event;

	private readonly addedDecoration = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Left,
	});
	private readonly removedDecoration = vscode.window.createTextEditorDecorationType({
		before: {
			contentText: '⌫',
			color: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
			margin: '0 4px 0 0',
		},
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Left,
	});
	private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);

	constructor() {
		this.status.command = 'aiAssist.reviewEdits';
		this.disposables.push(
			this.changed, this.addedDecoration, this.removedDecoration, this.status,
			vscode.languages.registerCodeLensProvider({ scheme: '*' }, this),
			vscode.workspace.registerTextDocumentContentProvider(originalScheme, { provideTextDocumentContent: uri => this.originalContent(uri) }),
			vscode.workspace.onDidChangeTextDocument(event => this.onDocumentChanged(event)),
			vscode.workspace.onDidCloseTextDocument(document => this.onDocumentClosed(document)),
			vscode.window.onDidChangeVisibleTextEditors(() => this.render()),
			vscode.window.onDidChangeActiveTextEditor(() => this.render()),
			vscode.commands.registerCommand('aiAssist.acceptEdit', (id: number) => this.accept(id)),
			vscode.commands.registerCommand('aiAssist.rejectEdit', (id: number) => this.reject(id)),
			vscode.commands.registerCommand('aiAssist.showEditDiff', (id: number) => this.showDiff(id)),
			vscode.commands.registerCommand('aiAssist.acceptAllEdits', () => this.acceptAll()),
			vscode.commands.registerCommand('aiAssist.rejectAllEdits', () => this.rejectAll()),
			vscode.commands.registerCommand('aiAssist.reviewEdits', () => this.review()),
		);
		this.render();
	}

	dispose(): void {
		vscode.Disposable.from(...this.disposables).dispose();
	}

	/** The edits waiting for review, in the order they were made. */
	list(): readonly PendingEdit[] {
		return this.edits;
	}

	private of(uri: vscode.Uri): PendingEdit[] {
		const key = uri.toString();
		return this.edits.filter(edit => edit.uri.toString() === key);
	}

	/**
	 * Replaces `length` characters at `offset` of `document` with `newText` and keeps the old text
	 * for review. Returns the edit, or a message when it cannot be made.
	 */
	async propose(document: vscode.TextDocument, offset: number, length: number, newText: string, by: string, reveal = true): Promise<PendingEdit | string> {
		const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
		const text = withEol(newText, eol);
		const end = offset + length;
		const range = new vscode.Range(document.positionAt(offset), document.positionAt(end));
		const oldText = document.getText(range);
		if (oldText === text) {
			return 'The replacement is the same as the text it replaces.';
		}

		// A change inside an edit that waits for review revises that edit; its old text stays the original.
		let revised: PendingEdit | undefined;
		for (const edit of this.of(document.uri)) {
			if (edit.span.start <= offset && end <= edit.span.end && edit.span.start < edit.span.end) {
				revised = edit;
			} else if (offset < edit.span.end && edit.span.start < end) {
				return 'This overlaps part of an edit that waits for review. Replace text that lies inside that edit, or text outside it.';
			}
		}

		const workspaceEdit = new vscode.WorkspaceEdit();
		workspaceEdit.replace(document.uri, range, text);
		if (!(await vscode.workspace.applyEdit(workspaceEdit))) {
			return 'The editor refused the edit (the file may be read-only).';
		}
		const edit = revised ?? { id: this.nextId++, uri: document.uri, span: { start: offset, end: offset + text.length }, oldText, by, created: false };
		if (!revised) {
			this.edits.push(edit);
		}
		this.changed.fire();
		this.render();
		if (reveal) {
			await this.reveal(edit, true);
		}
		return edit;
	}

	/** Creates a file with `content`; rejecting the edit deletes it again. */
	async proposeFile(uri: vscode.Uri, content: string, by: string): Promise<PendingEdit | string> {
		const workspaceEdit = new vscode.WorkspaceEdit();
		workspaceEdit.createFile(uri, { contents: new TextEncoder().encode(content), ignoreIfExists: false, overwrite: false });
		if (!(await vscode.workspace.applyEdit(workspaceEdit))) {
			return 'The file could not be created.';
		}
		const document = await vscode.workspace.openTextDocument(uri);
		const edit: PendingEdit = { id: this.nextId++, uri, span: { start: 0, end: document.getText().length }, oldText: '', by, created: true };
		this.edits.push(edit);
		this.changed.fire();
		this.render();
		await this.reveal(edit, true);
		return edit;
	}

	private remove(edit: PendingEdit): void {
		const index = this.edits.indexOf(edit);
		if (index >= 0) {
			this.edits.splice(index, 1);
		}
	}

	accept(id: number): void {
		const edit = this.edits.find(e => e.id === id);
		if (edit) {
			this.remove(edit);
			this.changed.fire();
			this.render();
		}
	}

	async reject(id: number): Promise<void> {
		const edit = this.edits.find(e => e.id === id);
		if (!edit) {
			return;
		}
		// Out of the list first, so that undoing it is not taken for a change to the edit.
		this.remove(edit);
		try {
			if (edit.created) {
				const workspaceEdit = new vscode.WorkspaceEdit();
				workspaceEdit.deleteFile(edit.uri, { ignoreIfNotExists: true });
				await vscode.workspace.applyEdit(workspaceEdit);
			} else {
				const document = await vscode.workspace.openTextDocument(edit.uri);
				const range = new vscode.Range(document.positionAt(edit.span.start), document.positionAt(edit.span.end));
				const workspaceEdit = new vscode.WorkspaceEdit();
				workspaceEdit.replace(edit.uri, range, edit.oldText);
				await vscode.workspace.applyEdit(workspaceEdit);
			}
		} finally {
			this.changed.fire();
			this.render();
		}
	}

	/** Accepts every edit, or only those of `uri`. Without an argument: those of the active editor if it has any, else all. */
	acceptAll(uri = this.scope()): void {
		for (const edit of uri ? this.of(uri) : this.edits.slice()) {
			this.remove(edit);
		}
		this.changed.fire();
		this.render();
	}

	async rejectAll(uri = this.scope()): Promise<void> {
		const edits = uri ? this.of(uri) : this.edits.slice();
		// Last edits of a file first: earlier ones keep their place.
		edits.sort((a, b) => b.span.start - a.span.start);
		for (const edit of edits) {
			await this.reject(edit.id);
		}
	}

	private scope(): vscode.Uri | undefined {
		const active = vscode.window.activeTextEditor?.document.uri;
		return active && this.of(active).length ? active : undefined;
	}

	private async reveal(edit: PendingEdit, preserveFocus: boolean): Promise<void> {
		try {
			const document = await vscode.workspace.openTextDocument(edit.uri);
			const range = new vscode.Range(document.positionAt(edit.span.start), document.positionAt(edit.span.end));
			const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus });
			editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
		} catch {
			// The file is gone; the edit goes with it when its document closes.
		}
	}

	private async review(): Promise<void> {
		if (!this.edits.length) {
			vscode.window.showInformationMessage(vscode.l10n.t("No AI edits are waiting for review."));
			return;
		}
		interface Item extends vscode.QuickPickItem { readonly run: () => unknown }
		const items: Item[] = [
			{ label: `$(check-all) ${vscode.l10n.t("Accept All")}`, run: () => this.acceptAll(undefined) },
			{ label: `$(discard) ${vscode.l10n.t("Reject All")}`, run: () => this.rejectAll(undefined) },
			{ label: '', kind: vscode.QuickPickItemKind.Separator, run: () => undefined },
		];
		for (const edit of this.edits) {
			const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === edit.uri.toString());
			const line = document ? document.positionAt(edit.span.start).line + 1 : 1;
			items.push({
				label: `${vscode.workspace.asRelativePath(edit.uri)}:${line}`,
				description: edit.created ? vscode.l10n.t("new file") : edit.by,
				run: () => this.reveal(edit, false),
			});
		}
		const picked = await vscode.window.showQuickPick(items, { placeHolder: vscode.l10n.t("AI edits waiting for review") });
		await picked?.run();
	}

	private async showDiff(id: number): Promise<void> {
		const edit = this.edits.find(e => e.id === id);
		if (!edit) {
			return;
		}
		const original = vscode.Uri.from({ scheme: originalScheme, path: edit.uri.path, query: String(edit.id) });
		const name = vscode.workspace.asRelativePath(edit.uri);
		await vscode.commands.executeCommand('vscode.diff', original, edit.uri, vscode.l10n.t("{0} (before AI edit ↔ now)", name));
	}

	/** The document of an edit as it was before that edit. */
	private originalContent(uri: vscode.Uri): string {
		const edit = this.edits.find(e => e.id === Number(uri.query));
		const document = edit && vscode.workspace.textDocuments.find(d => d.uri.toString() === edit.uri.toString());
		if (!edit || !document) {
			return '';
		}
		const text = document.getText();
		return text.slice(0, edit.span.start) + edit.oldText + text.slice(edit.span.end);
	}

	provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
		const lenses: vscode.CodeLens[] = [];
		for (const edit of this.of(document.uri)) {
			const line = document.positionAt(edit.span.start).line;
			const range = new vscode.Range(line, 0, line, 0);
			lenses.push(
				new vscode.CodeLens(range, { title: `$(check) ${vscode.l10n.t("Accept")}`, command: 'aiAssist.acceptEdit', arguments: [edit.id] }),
				new vscode.CodeLens(range, { title: `$(close) ${vscode.l10n.t("Reject")}`, command: 'aiAssist.rejectEdit', arguments: [edit.id] }),
			);
			if (!edit.created) {
				lenses.push(new vscode.CodeLens(range, { title: `$(diff) ${vscode.l10n.t("Diff")}`, command: 'aiAssist.showEditDiff', arguments: [edit.id] }));
			}
			lenses.push(new vscode.CodeLens(range, { title: edit.by, command: '' }));
		}
		return lenses;
	}

	private onDocumentChanged(event: vscode.TextDocumentChangeEvent): void {
		const edits = this.of(event.document.uri);
		if (!edits.length || !event.contentChanges.length) {
			return;
		}
		const changes = event.contentChanges.map(change => ({ offset: change.rangeOffset, length: change.rangeLength, inserted: change.text.length }));
		for (const edit of edits) {
			edit.span = shiftSpan(edit.span, changes);
		}
		this.changed.fire();
		this.render();
	}

	private onDocumentClosed(document: vscode.TextDocument): void {
		// A closed document is on disk as it was saved; its edits can no longer be followed.
		const edits = this.of(document.uri);
		if (edits.length) {
			for (const edit of edits) {
				this.remove(edit);
			}
			this.changed.fire();
			this.render();
		}
	}

	private render(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			const added: vscode.DecorationOptions[] = [];
			const removed: vscode.DecorationOptions[] = [];
			for (const edit of this.of(editor.document.uri)) {
				const start = editor.document.positionAt(edit.span.start);
				const end = editor.document.positionAt(edit.span.end);
				const hover = new vscode.MarkdownString();
				if (edit.created) {
					hover.appendText(vscode.l10n.t("New file by {0}", edit.by));
				} else {
					hover.appendText(vscode.l10n.t("{0} replaced:", edit.by));
					hover.appendCodeblock(edit.oldText || vscode.l10n.t("(nothing: this text was added)"), editor.document.languageId);
				}
				if (edit.span.start === edit.span.end) {
					removed.push({ range: new vscode.Range(start, start), hoverMessage: hover });
				} else {
					// A span that ends at the start of a line does not colour that line.
					const last = end.character === 0 && end.line > start.line ? editor.document.lineAt(end.line - 1).range.end : end;
					added.push({ range: new vscode.Range(start, last), hoverMessage: hover });
				}
			}
			editor.setDecorations(this.addedDecoration, added);
			editor.setDecorations(this.removedDecoration, removed);
		}
		const count = this.edits.length;
		if (count) {
			this.status.text = `$(sparkle) ${count === 1 ? vscode.l10n.t("1 AI edit") : vscode.l10n.t("{0} AI edits", count)}`;
			this.status.tooltip = vscode.l10n.t("Review the AI edits that wait to be accepted or rejected");
			this.status.show();
		} else {
			this.status.hide();
		}
		const active = vscode.window.activeTextEditor?.document.uri;
		vscode.commands.executeCommand('setContext', 'aiAssist.activeEditorHasEdits', !!active && this.of(active).length > 0);
	}
}
