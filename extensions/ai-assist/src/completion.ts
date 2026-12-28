/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { completeCode, friendly, isCancellation } from './model';
import { completionMessage, completionPrompt } from './prompts';
import { Settings } from './settings';
import { fitCompletion } from './textEdits';

// Completion while the user types, shown as grey text that Tab takes over. Off unless the user turns
// it on: every pause in typing is a request that costs money.

const maxBefore = 8000;
const maxAfter = 3000;
/** Typing goes on for most keys; a request is worth it only after a pause. */
const pause = 300;
/** Files that hold secrets are not sent just because the user types in them. */
const secretFile = /(^|\/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)|\.netrc|\.npmrc|\.pypirc|credentials)$/i;

export class Completion implements vscode.InlineCompletionItemProvider, vscode.Disposable {

	private registration: vscode.Disposable | undefined;
	private readonly status = vscode.window.createStatusBarItem('aiAssist.completion', vscode.StatusBarAlignment.Right, 99);
	/** After a failure: when to try again. */
	private resumeAt = 0;
	private failures = 0;

	constructor(private readonly settings: Settings) {
		this.status.name = vscode.l10n.t("AI Completion");
		this.status.command = 'aiAssist.toggleCompletion';
		this.update();
	}

	dispose(): void {
		this.registration?.dispose();
		this.status.dispose();
	}

	/** Follows the setting. */
	update(): void {
		this.failures = 0;
		this.resumeAt = 0;
		if (!this.settings.completionEnabled) {
			this.registration?.dispose();
			this.registration = undefined;
			this.status.hide();
			return;
		}
		this.registration ??= vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, this);
		this.showStatus();
		this.status.show();
	}

	private showStatus(problem?: string): void {
		this.status.text = problem ? '$(warning) AI Tab' : '$(sparkle) AI Tab';
		this.status.tooltip = problem ?? vscode.l10n.t("AI completion while typing is on. Click to turn it off.");
	}

	async provideInlineCompletionItems(document: vscode.TextDocument, position: vscode.Position, context: vscode.InlineCompletionContext, token: vscode.CancellationToken): Promise<vscode.InlineCompletionItem[] | undefined> {
		const isAutomatic = context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic;
		if (!vscode.workspace.getWorkspaceFolder(document.uri) || secretFile.test(document.uri.path) || (isAutomatic && Date.now() < this.resumeAt)) {
			return undefined;
		}
		const line = document.lineAt(position.line).text;
		const linePrefix = line.slice(0, position.character);
		const lineSuffix = line.slice(position.character);
		// In the middle of a line only closing characters may follow, or the text would land inside other text.
		if (isAutomatic && !/^[\s)\]}>"'`;,:]*$/.test(lineSuffix)) {
			return undefined;
		}
		if (isAutomatic) {
			await new Promise(resolve => setTimeout(resolve, pause));
			if (token.isCancellationRequested) {
				return undefined;
			}
		}
		const offset = document.offsetAt(position);
		const before = document.getText(new vscode.Range(document.positionAt(offset - maxBefore), position));
		const after = document.getText(new vscode.Range(position, document.positionAt(offset + maxAfter)));
		if (!before.trim() && !after.trim()) {
			return undefined;
		}
		try {
			const pick = await this.settings.resolve('completion');
			if (token.isCancellationRequested) {
				return undefined;
			}
			const answer = await completeCode(pick, completionPrompt, completionMessage(vscode.workspace.asRelativePath(document.uri), document.languageId, before, after), token);
			if (this.failures) {
				this.failures = 0;
				this.showStatus();
			}
			const nextLine = after.slice(lineSuffix.length).split(/\r?\n/).find(text => text.trim()) ?? '';
			const text = fitCompletion(answer.text, linePrefix, lineSuffix, nextLine, answer.cutOff);
			return text ? [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))] : undefined;
		} catch (error) {
			if (!isCancellation(error) && !token.isCancellationRequested) {
				// Quiet, since nobody asked for this one, and less often each time.
				this.failures++;
				this.resumeAt = Date.now() + Math.min(300_000, 5000 * 2 ** this.failures);
				this.showStatus(vscode.l10n.t("AI completion failed: {0} Click to turn it off.", friendly(error)));
			}
			return undefined;
		}
	}
}
