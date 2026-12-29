/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/** A place the model highlighted for the user. */
export interface Mark {
	readonly uri: vscode.Uri;
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly note: string;
}

/** Yellow highlights of the places the model marked. */
export class Marks implements vscode.Disposable {

	private marks: Mark[] = [];
	private readonly decoration = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.findMatchForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Center,
	});
	private readonly subscription = vscode.window.onDidChangeVisibleTextEditors(() => this.render());

	dispose(): void {
		this.decoration.dispose();
		this.subscription.dispose();
	}

	add(mark: Mark): void {
		this.marks.push(mark);
		this.render();
	}

	clear(): void {
		this.marks = [];
		this.render();
	}

	private render(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			const key = editor.document.uri.toString();
			const last = editor.document.lineCount - 1;
			editor.setDecorations(this.decoration, this.marks.filter(mark => mark.uri.toString() === key).map(mark => ({
				range: new vscode.Range(Math.min(mark.startLine - 1, last), 0, Math.min(mark.endLine - 1, last), 0),
				hoverMessage: mark.note,
			})));
		}
	}
}
