/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { complete, friendly, isCancellation } from './model';
import { PendingEdits } from './pendingEdits';
import { editMessage, editPrompt } from './prompts';
import { Settings } from './settings';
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

/** Asks for an instruction (unless one is given) and has the model rewrite the selected lines; the result waits for review. */
export async function inlineEdit(settings: Settings, pending: PendingEdits, given?: string): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return;
	}
	const document = editor.document;
	const range = selectedLines(editor);
	let pick;
	try {
		pick = await settings.resolve('edit');
	} catch (err) {
		vscode.window.showErrorMessage(friendly(err));
		return;
	}
	const lines = range.start.line === range.end.line
		? vscode.l10n.t("line {0}", range.start.line + 1)
		: vscode.l10n.t("lines {0}–{1}", range.start.line + 1, range.end.line + 1);
	const instruction = typeof given === 'string' ? given : await vscode.window.showInputBox({
		title: vscode.l10n.t("Edit {0} with {1}", lines, pick.model),
		placeHolder: vscode.l10n.t("What should change? For example: handle the empty case"),
		ignoreFocusOut: true,
	});
	if (!instruction?.trim()) {
		return;
	}
	const version = document.version;
	const beforeStart = Math.max(0, range.start.line - contextLines);
	const afterEnd = Math.min(document.lineCount - 1, range.end.line + contextLines);
	const message = editMessage({
		fileName: vscode.workspace.asRelativePath(document.uri),
		languageId: document.languageId,
		before: document.getText(new vscode.Range(beforeStart, 0, range.start.line, 0)).replace(/\r?\n$/, ''),
		selection: document.getText(range),
		after: range.end.line < afterEnd ? document.getText(new vscode.Range(range.end.line + 1, 0, afterEnd, document.lineAt(afterEnd).text.length)) : '',
		instruction: instruction.trim(),
	});

	try {
		const answer = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("{0} is editing {1}…", pick.model, lines), cancellable: true },
			(_progress, token) => complete(pick, editPrompt, message, token),
		);
		const text = cleanOutput(answer);
		if (!text.trim()) {
			throw new Error(vscode.l10n.t("The model returned an empty answer."));
		}
		if (document.version !== version) {
			throw new Error(vscode.l10n.t("The file changed while the AI was writing. Nothing was applied; try again."));
		}
		const offset = document.offsetAt(range.start);
		const result = await pending.propose(document, offset, document.offsetAt(range.end) - offset, text, `AI (${pick.model})`);
		if (!result.ok) {
			throw new Error(result.message);
		}
		await pending.reveal(document.uri, false);
	} catch (err) {
		if (!isCancellation(err)) {
			vscode.window.showErrorMessage(friendly(err));
		}
	}
}

/** Lets the user pick the model for inline edits. */
export async function selectEditModel(settings: Settings): Promise<void> {
	settings.refresh();
	const choices = await settings.choices();
	if (!choices.length) {
		vscode.window.showWarningMessage(vscode.l10n.t("No AI model is configured. Add one in the AI Assist settings."));
		return;
	}
	const current = await settings.current('edit');
	const picked = await vscode.window.showQuickPick(
		choices.map(choice => ({ label: choice.label, description: choice.id === current ? vscode.l10n.t("current") : undefined, id: choice.id })),
		{ placeHolder: vscode.l10n.t("Model for inline edits") },
	);
	if (picked) {
		await settings.remember('edit', picked.id);
	}
}
