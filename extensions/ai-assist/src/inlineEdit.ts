/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { complete, friendly, isCancellation } from './model';
import { isNotebook } from './notebooks';
import { PendingEdits } from './pendingEdits';
import { editMessage, editPrompt } from './prompts';
import { ModelChoice, ModelPick, Settings } from './settings';
import { cleanOutput } from './textEdits';

const contextLines = 40;

/** The whole lines a selection touches. A selection that ends at the start of a line does not include that line. */
function selectedLines(editor: vscode.TextEditor): vscode.Range {
	const selection = editor.selection;
	let last = selection.end.line;
	if (!selection.isEmpty && selection.end.character === 0 && last > selection.start.line) {
		last--;
	}
	return new vscode.Range(selection.start.line, 0, last, editor.document.lineAt(last).text.length);
}

/** Follows the place of `range` in `document` while the user goes on typing elsewhere. */
class Place implements vscode.Disposable {

	private start: number;
	private end: number;
	/** Something was typed inside. */
	isTouched = false;

	private readonly listener = vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document !== this.document) {
			return;
		}
		for (const { rangeOffset, rangeLength, text } of event.contentChanges) {
			if (rangeOffset + rangeLength < this.start || (rangeOffset + rangeLength === this.start && text.endsWith('\n'))) {
				this.start += text.length - rangeLength;
				this.end += text.length - rangeLength;
			} else if (rangeOffset < this.end || (rangeOffset === this.end && !/^\r?\n/.test(text))) {
				this.isTouched = true;
				this.start = Math.min(this.start, rangeOffset);
				this.end = Math.max(this.end, rangeOffset + rangeLength) + text.length - rangeLength;
			}
		}
	});

	constructor(private readonly document: vscode.TextDocument, range: vscode.Range) {
		this.start = document.offsetAt(range.start);
		this.end = document.offsetAt(range.end);
	}

	get offset(): number {
		return this.start;
	}

	get length(): number {
		return this.end - this.start;
	}

	/** The lines as they are now. */
	get range(): vscode.Range {
		const last = this.document.positionAt(this.end).line;
		return new vscode.Range(this.document.positionAt(this.start).line, 0, last, this.document.lineAt(last).text.length);
	}

	/** Looks out for changes from now on, in the lines as they are now. */
	watch(): vscode.Range {
		const { range } = this;
		this.start = this.document.offsetAt(range.start);
		this.end = this.document.offsetAt(range.end);
		this.isTouched = false;
		return range;
	}

	dispose(): void {
		this.listener.dispose();
	}
}

/** The result of the last inline edit, so that asking again right after it is about the same lines. */
let last: { readonly document: vscode.TextDocument; readonly version: number; readonly range: vscode.Range } | undefined;

/**
 * Asks in the editor what should change (unless `given` says it) and has the model rewrite the
 * selected lines; the result waits for review. After a failure the box is there again with the
 * instruction and the reason.
 */
export async function inlineEdit(settings: Settings, pending: PendingEdits, given?: string): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return;
	}
	const document = editor.document;
	if (isNotebook(document.uri)) {
		vscode.window.showInformationMessage(vscode.l10n.t("AI Assist does not edit notebooks."));
		return;
	}
	const isFollowUp = editor.selection.isEmpty && last?.document === document && last.version === document.version && last.range.contains(editor.selection.active);
	// From now on: the user can go on in the file while the box is there, and after a failure it comes back.
	const place = new Place(document, isFollowUp ? last!.range : selectedLines(editor));
	try {
		await editPlace(settings, pending, document, place, given);
	} finally {
		place.dispose();
	}
}

async function editPlace(settings: Settings, pending: PendingEdits, document: vscode.TextDocument, place: Place, given: string | undefined): Promise<void> {
	let pick: ModelPick;
	try {
		pick = await settings.resolve('edit');
	} catch (err) {
		vscode.window.showErrorMessage(friendly(err));
		return;
	}
	if (typeof given === 'string') {
		try {
			await rewrite(pending, pick, document, place, given.trim(), new vscode.CancellationTokenSource().token);
		} catch (err) {
			vscode.window.showErrorMessage(friendly(err));
		}
		return;
	}

	let value: string | undefined;
	let error: string | undefined;
	for (; ;) {
		const { range } = place;
		const answer: { value: string; model: string } | undefined = await vscode.commands.executeCommand('_aiInlinePrompt.open', {
			range: { startLineNumber: range.start.line + 1, startColumn: 1, endLineNumber: range.end.line + 1, endColumn: 1 },
			model: { id: pick.id, label: pick.label },
			selectModelCommand: 'aiAssist.selectEditModel',
			value,
			error,
		});
		if (!answer) {
			return;
		}
		value = answer.value;
		const source = new vscode.CancellationTokenSource();
		vscode.commands.executeCommand('_aiInlinePrompt.cancelled').then(() => source.cancel());
		try {
			pick = await settings.resolve('edit', answer.model);
			await rewrite(pending, pick, document, place, value, source.token);
			await vscode.commands.executeCommand('_aiInlinePrompt.close');
			return;
		} catch (err) {
			if (isCancellation(err) || source.token.isCancellationRequested) {
				return;
			}
			if (vscode.window.activeTextEditor?.document !== document) {
				// The user went on elsewhere: no box there.
				await vscode.commands.executeCommand('_aiInlinePrompt.close');
				vscode.window.showErrorMessage(friendly(err));
				return;
			}
			error = friendly(err);
		}
	}
}

async function rewrite(pending: PendingEdits, pick: ModelPick, document: vscode.TextDocument, place: Place, instruction: string, token: vscode.CancellationToken): Promise<void> {
	if (!instruction) {
		return;
	}
	const range = place.watch();
	const beforeStart = Math.max(0, range.start.line - contextLines);
	const afterEnd = Math.min(document.lineCount - 1, range.end.line + contextLines);
	const selection = document.getText(range);
	const message = editMessage({
		fileName: vscode.workspace.asRelativePath(document.uri),
		languageId: document.languageId,
		before: document.getText(new vscode.Range(beforeStart, 0, range.start.line, 0)).replace(/\r?\n$/, ''),
		selection,
		after: range.end.line < afterEnd ? document.getText(new vscode.Range(range.end.line + 1, 0, afterEnd, document.lineAt(afterEnd).text.length)) : '',
		instruction,
	});
	const text = cleanOutput(await complete(pick, editPrompt, message, token), selection);
	if (!text.trim()) {
		throw new Error(vscode.l10n.t("The model returned an empty answer."));
	}
	if (token.isCancellationRequested) {
		return;
	}
	if (place.isTouched || document.isClosed) {
		throw new Error(vscode.l10n.t("The lines changed while the AI was writing. Nothing was applied; try again."));
	}
	const result = await pending.propose(document, place.offset, place.length, text, `AI (${pick.model})`);
	if (!result.ok) {
		throw new Error(result.message);
	}
	const lines = new vscode.Range(result.startLine - 1, 0, result.endLine - 1, document.lineAt(result.endLine - 1).text.length);
	last = { document, version: document.version, range: lines };
	// To this change, and not to another one that waits in the file. Who went on elsewhere in the file in the meantime stays there.
	const editor = vscode.window.activeTextEditor;
	if (editor?.document === document && editor.selection.intersection(lines)) {
		const before = selection.split(/\r?\n/);
		const firstChange = text.split(/\r?\n/).findIndex((line, index) => line !== before[index]);
		const cursor = new vscode.Position(Math.min(lines.start.line + Math.max(0, firstChange), lines.end.line), 0);
		editor.selection = new vscode.Selection(cursor, cursor);
		editor.revealRange(lines, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
	}
}

/** By the names that the makers give their small models. */
function isSmallModel(model: string): boolean {
	return /(^|[^a-z])(haiku|mini|nano|flash|lite|small)([^a-z]|$)/i.test(model);
}

/** Lets the user pick the model for `purpose`. Returns undefined when they do not. */
export async function selectModel(settings: Settings, purpose: 'edit' | 'completion' | 'summary'): Promise<ModelChoice | undefined> {
	settings.refresh();
	const choices = await settings.choices();
	if (!choices.length) {
		vscode.window.showWarningMessage(vscode.l10n.t("No AI model is configured. Add one in the AI Assist settings."));
		return undefined;
	}
	// The first one is selected when the list opens.
	const isRecommended = (choice: ModelChoice) => purpose === 'summary' && isSmallModel(choice.model);
	choices.sort((a, b) => Number(isRecommended(b)) - Number(isRecommended(a)));
	const current = purpose === 'summary' ? settings.summaryModel : await settings.current(purpose);
	const placeHolders = {
		edit: vscode.l10n.t("Model for inline edits and commit messages"),
		completion: vscode.l10n.t("Model for completion while typing. A small, fast one works best."),
		summary: vscode.l10n.t("Model that writes the code summaries and recommends important code. A small one is enough."),
	};
	const picked = await vscode.window.showQuickPick(
		choices.map(choice => ({ label: choice.label, description: choice.id === current ? vscode.l10n.t("current") : isRecommended(choice) ? vscode.l10n.t("recommended") : undefined, id: choice.id })),
		{ placeHolder: placeHolders[purpose] },
	);
	if (picked) {
		await (purpose === 'summary' ? settings.setSummaryModel(picked.id) : settings.remember(purpose, picked.id));
	}
	return choices.find(choice => choice.id === picked?.id);
}
