/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ToolInput, ToolOutcome } from './model';
import { Scope } from './projects';
import { WorkspaceTools } from './tools';

/** What `agentLoop` tells and asks outside of the chat, where nobody writes in between: nothing. */
export const withoutChat = {
	takeMessage: () => undefined,
	takeNote: () => undefined,
	onText: () => { },
	onProgress: () => { },
	onStatus: () => { },
	onNotice: () => { },
	onUsage: () => { },
};

/** Looks things up for a model that reports lines of files, and knows what the files were when the model read them. */
export class ReadFiles {

	private readonly texts = new Map<string, string>();

	constructor(private readonly tools: WorkspaceTools, private readonly token: vscode.CancellationToken, private readonly scope: Scope) { }

	/** Runs one of the tools that only look. */
	async inspect(name: string, input: ToolInput): Promise<ToolOutcome> {
		const outcome = await this.tools.inspect(name, input, this.token, this.scope);
		if (name === 'read_file' && outcome?.ok) {
			const uri = this.tools.resolve(String(input.path));
			this.texts.set(uri.toString(), (await vscode.workspace.openTextDocument(uri)).getText());
		}
		return outcome ?? { ok: false, text: `Unknown tool: ${name}` };
	}

	/** The file that the model reports lines of, or what to tell it when it does not know the file as it is now. */
	async documentOf(path: string, endLine: number): Promise<vscode.TextDocument | string> {
		const uri = this.tools.resolve(path);
		const before = this.texts.get(uri.toString());
		if (before === undefined) {
			return `Read ${path} before you report code of it.`;
		}
		const document = await vscode.workspace.openTextDocument(uri);
		if (document.getText() !== before) {
			return `${path} changed since you read it. Read it again, then report its code.`;
		}
		return endLine > document.lineCount ? `${path} has only ${document.lineCount} lines.` : document;
	}
}
