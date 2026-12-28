/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ChatView } from './chatView';
import { inlineEdit, selectEditModel } from './inlineEdit';
import { listModels } from './model';
import { PendingEdits } from './pendingEdits';
import { Provider, providerNames, providers, Settings } from './settings';
import { Marks, Mode, WorkspaceTools } from './tools';

/** Asks which connection, then for its key. An empty key removes the stored one. */
async function setApiKey(settings: Settings): Promise<boolean> {
	const picked = await vscode.window.showQuickPick(
		providers.map(provider => ({
			label: providerNames[provider],
			description: provider === 'local' ? vscode.l10n.t("optional: most local servers need no key") : undefined,
			provider,
		})),
		{ placeHolder: vscode.l10n.t("Which connection is the key for?") },
	);
	if (!picked) {
		return false;
	}
	const provider: Provider = picked.provider;
	const has = !!(await settings.key(provider));
	const key = await vscode.window.showInputBox({
		title: vscode.l10n.t("{0} API Key", providerNames[provider]),
		prompt: has
			? vscode.l10n.t("A key is stored. Enter a new one, or leave empty to remove it.")
			: vscode.l10n.t("The key is kept in this computer's secret storage."),
		password: true,
		ignoreFocusOut: true,
	});
	if (key === undefined) {
		return false;
	}
	await settings.setKey(provider, key.trim());
	return true;
}

export function activate(context: vscode.ExtensionContext): void {
	const settings = new Settings(context, listModels);
	const pending = new PendingEdits();
	const marks = new Marks();
	const tools = new WorkspaceTools(pending, marks);
	const chat = new ChatView(context, settings, tools, pending, marks);

	context.subscriptions.push(
		pending, marks, chat,
		vscode.window.registerWebviewViewProvider(ChatView.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.commands.registerCommand('aiAssist.openChat', () => chat.show()),
		vscode.commands.registerCommand('aiAssist.newChat', () => chat.newChat()),
		vscode.commands.registerCommand('aiAssist.ask', async (text?: string, mode?: Mode, model?: string) => {
			if (model) {
				await settings.remember('chat', model);
			}
			const question = text ?? await vscode.window.showInputBox({ title: vscode.l10n.t("Ask AI Assist"), ignoreFocusOut: true });
			if (question?.trim()) {
				await chat.show();
				await chat.ask(question, mode);
			}
		}),
		vscode.commands.registerCommand('aiAssist.addSelectionToChat', () => chat.addSelection()),
		vscode.commands.registerCommand('aiAssist.inlineEdit', (instruction?: string) => inlineEdit(settings, pending, instruction)),
		vscode.commands.registerCommand('aiAssist.selectEditModel', () => selectEditModel(settings)),
		vscode.commands.registerCommand('aiAssist.clearMarks', () => marks.clear()),
		vscode.commands.registerCommand('aiAssist.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', 'aiAssist')),
		vscode.commands.registerCommand('aiAssist.setApiKey', async () => {
			if (await setApiKey(settings)) {
				await chat.refresh();
			}
		}),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('aiAssist')) {
				chat.refresh();
			}
		}),
	);
}
