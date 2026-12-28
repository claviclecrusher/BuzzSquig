/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// With a folder on a server AI Assist can run there or on the user's own computer.

const extensionId = 'vscode.ai-assist';

/** Whether requests to the model leave from a server and not from the user's computer. */
export function runsOnServer(): boolean {
	return !!vscode.env.remoteName && vscode.extensions.getExtension(extensionId)?.extensionKind === vscode.ExtensionKind.Workspace;
}

/** Lets the user move AI Assist between the server and their computer. The window loads again for that. */
export async function choosePlace(): Promise<void> {
	if (!vscode.env.remoteName) {
		vscode.window.showInformationMessage(vscode.l10n.t("This folder is on your computer, and so is AI Assist."));
		return;
	}
	const onServer = runsOnServer();
	const current = vscode.l10n.t("current");
	const picked = await vscode.window.showQuickPick([
		{ label: vscode.l10n.t("On the Server"), description: onServer ? current : undefined, detail: vscode.l10n.t("Can run commands. The server needs access to the AI service."), server: true },
		{ label: vscode.l10n.t("On This Computer"), description: onServer ? undefined : current, detail: vscode.l10n.t("For servers without internet access. Reads and changes files, but cannot run commands. Has its own list of chats."), server: false },
	], { title: vscode.l10n.t("Where AI Assist Runs"), placeHolder: vscode.l10n.t("Applies to all servers. The window loads again.") });
	if (!picked || picked.server === onServer) {
		return;
	}
	const remote = vscode.workspace.getConfiguration('remote');
	const { [extensionId]: _, ...kinds } = remote.inspect<Record<string, string[]>>('extensionKind')?.globalValue ?? {};
	await remote.update('extensionKind', picked.server ? (Object.keys(kinds).length ? kinds : undefined) : { ...kinds, [extensionId]: ['ui'] }, vscode.ConfigurationTarget.Global);
	await vscode.commands.executeCommand('workbench.action.reloadWindow');
}
