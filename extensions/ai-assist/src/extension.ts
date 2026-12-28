/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as vscode from 'vscode';
import { BackgroundCommands } from './background';
import { ChatView } from './chatView';
import { generateCommitMessage } from './commitMessage';
import { Completion } from './completion';
import { FixWithAi } from './fixWithAi';
import { inlineEdit, selectModel } from './inlineEdit';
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

/** Conversations, earlier states of files and outputs of commands are kept there: not for other users of a server. */
async function keepStoragePrivate({ globalStorageUri }: vscode.ExtensionContext): Promise<void> {
	try {
		await fs.promises.mkdir(globalStorageUri.fsPath, { recursive: true });
		await fs.promises.chmod(globalStorageUri.fsPath, 0o700);
	} catch (error) {
		console.error('[ai-assist] could not make the storage private', error);
	}
}

export function activate(context: vscode.ExtensionContext): void {
	keepStoragePrivate(context);
	const settings = new Settings(context, listModels);
	const pending = new PendingEdits();
	const marks = new Marks();
	const background = new BackgroundCommands(context);
	const tools = new WorkspaceTools(pending, marks, background);
	const chat = new ChatView(context, settings, tools, pending, marks, background);

	const completion = new Completion(settings);

	context.subscriptions.push(
		pending, marks, background, chat, completion,
		vscode.languages.registerCodeActionsProvider({ pattern: '**' }, new FixWithAi(), FixWithAi.metadata),
		vscode.window.registerWebviewViewProvider(ChatView.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.commands.registerCommand('aiAssist.openChat', () => chat.show()),
		vscode.commands.registerCommand('aiAssist.newChat', () => chat.newChat()),
		vscode.commands.registerCommand('aiAssist.chatHistory', () => chat.pickChat()),
		vscode.commands.registerCommand('aiAssist.addTerminalSelectionToChat', () => chat.addTerminalSelection()),
		vscode.commands.registerCommand('aiAssist.addFileToChat', (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
			const active = vscode.window.activeTextEditor?.document.uri;
			return chat.addFiles(uris?.length ? uris : uri ? [uri] : active ? [active] : []);
		}),
		vscode.commands.registerCommand('aiAssist.stop', () => chat.stop()),
		vscode.commands.registerCommand('aiAssist.runWaitingCommand', () => chat.answerCommand('run')),
		vscode.commands.registerCommand('aiAssist.skipWaitingCommand', () => chat.answerCommand('skip')),
		vscode.commands.registerCommand('aiAssist.forgetAllowedCommands', () => chat.forgetAllowedCommands()),
		vscode.commands.registerCommand('_aiAssist.restore', (index: number) => chat.restore(index, true)),
		vscode.commands.registerCommand('aiAssist.fixProblems', async (uri: vscode.Uri, problems: { line: number; message: string }[]) => {
			await chat.show();
			await chat.ask(`${vscode.l10n.t("Fix this problem:")}\n${problems.map(({ line, message }) => `${tools.display(uri)}:${line}: ${message}`).join('\n')}`, 'edit');
		}),
		vscode.commands.registerCommand('aiAssist.toggleCompletion', async () => {
			const enable = !settings.completionEnabled;
			await settings.setCompletionEnabled(enable);
			if (enable) {
				const pick = await settings.resolve('completion').catch(() => undefined);
				vscode.window.showInformationMessage(pick
					? vscode.l10n.t("AI completion while typing is on, with {0}. Every pause in typing sends a request to it.", pick.model)
					: vscode.l10n.t("AI completion while typing is on, but no model is configured."));
			}
		}),
		vscode.commands.registerCommand('aiAssist.selectCompletionModel', () => selectModel(settings, 'completion')),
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
		vscode.commands.registerCommand('aiAssist.selectEditModel', () => selectModel(settings, 'edit')),
		vscode.commands.registerCommand('aiAssist.generateCommitMessage', (root?: vscode.Uri, _groups?: object, token?: vscode.CancellationToken) => generateCommitMessage(settings, root, token)),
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
				completion.update();
			}
		}),
	);
}
