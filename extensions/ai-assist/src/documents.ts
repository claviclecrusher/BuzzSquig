/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * Opens a file with the text that it has now. An open one otherwise keeps its text until the editor is told of
 * the change, which is too late right after a command that wrote it. Unsaved changes of the user stay.
 */
export async function openCurrent(uri: vscode.Uri): Promise<vscode.TextDocument> {
	const key = uri.toString();
	if (vscode.workspace.textDocuments.some(document => !document.isDirty && document.uri.toString() === key)) {
		await vscode.commands.executeCommand('_aiReview.refresh', uri);
	}
	return vscode.workspace.openTextDocument(uri);
}
