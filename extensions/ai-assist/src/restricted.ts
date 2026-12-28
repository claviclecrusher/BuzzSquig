/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// In a folder that is not trusted the assistant does nothing: it reads files, follows rules files and runs
// commands. The panel then says why (`viewsWelcome` in package.json), and the commands lead there.

const viewId = 'aiAssist.restricted';

/** Runs `start` as soon as the workspace is trusted. */
export function whenTrusted(context: vscode.ExtensionContext, start: () => void): void {
	const trust = () => vscode.workspace.requestWorkspaceTrust({ message: vscode.l10n.t("AI Assist reads and changes the files of this folder, and runs commands in it when you allow them.") });
	const commands = (context.extension.packageJSON.contributes.commands as { readonly command: string }[]).map(({ command }) => command).filter(command => command !== trustCommand);
	const placeholders = vscode.Disposable.from(
		vscode.window.registerTreeDataProvider(viewId, { getTreeItem: (item: vscode.TreeItem) => item, getChildren: () => [] }),
		vscode.commands.registerCommand(trustCommand, trust),
		...commands.map(command => vscode.commands.registerCommand(command, async () => {
			await vscode.commands.executeCommand(`${viewId}.focus`);
			await trust();
		})),
	);
	context.subscriptions.push(placeholders, vscode.workspace.onDidGrantWorkspaceTrust(() => {
		placeholders.dispose();
		start();
	}));
}

const trustCommand = 'aiAssist.trustFolder';
