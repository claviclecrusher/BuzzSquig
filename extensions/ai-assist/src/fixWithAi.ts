/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { fileOf } from './notebooks';

// "Fix with AI" among the quick fixes of an error or warning.

export class FixWithAi implements vscode.CodeActionProvider {

	static readonly metadata: vscode.CodeActionProviderMetadata = { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] };

	provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
		const diagnostics = context.diagnostics.filter(diagnostic => diagnostic.severity <= vscode.DiagnosticSeverity.Warning);
		if (!diagnostics.length || !vscode.workspace.getWorkspaceFolder(fileOf(document.uri))) {
			return [];
		}
		const action = new vscode.CodeAction(vscode.l10n.t("Fix with AI"), vscode.CodeActionKind.QuickFix);
		action.diagnostics = diagnostics;
		action.command = {
			command: 'aiAssist.fixProblems',
			title: action.title,
			arguments: [document.uri, diagnostics.map(diagnostic => ({ line: diagnostic.range.start.line + 1, message: diagnostic.message }))],
		};
		return [action];
	}
}
