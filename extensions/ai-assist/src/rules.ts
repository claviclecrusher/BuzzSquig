/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

// Files in which a project tells its assistants how to work on it.

const ruleFiles = ['AGENTS.md', 'CLAUDE.md', '.cursorrules'];
const ruleFolder = '.cursor/rules';
/** Longest text taken from one file. */
const maxLength = 40_000;

async function read(uri: vscode.Uri): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

/** A rule of Cursor's folder that holds for every request. Others hold for some files only and are left to the model to read. */
function alwaysApplies(text: string): boolean {
	const header = /^---\r?\n(?<body>[\s\S]*?)\r?\n---/.exec(text)?.groups?.body;
	return header === undefined || /^alwaysApply:\s*true\s*$/m.test(header);
}

/** The project rules of `folders` as the model gets them, or undefined when there are none. `display` names a file. */
export async function projectRules(folders: readonly vscode.WorkspaceFolder[], display: (uri: vscode.Uri) => string): Promise<{ readonly text: string; readonly files: readonly string[] } | undefined> {
	const found = new Map<string /* text */, string /* path */>();
	for (const folder of folders) {
		const uris = ruleFiles.map(name => vscode.Uri.joinPath(folder.uri, name));
		try {
			const rules = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(folder.uri, ruleFolder));
			uris.push(...rules.map(([name]) => name).filter(name => /\.mdc?$/.test(name)).sort().map(name => vscode.Uri.joinPath(folder.uri, ruleFolder, name)));
		} catch {
			// No such folder.
		}
		for (const [index, text] of (await Promise.all(uris.map(read))).entries()) {
			// Projects often keep the same text under two names.
			if (text?.trim() && alwaysApplies(text) && !found.has(text.trim())) {
				found.set(text.trim(), display(uris[index]));
			}
		}
	}
	if (!found.size) {
		return undefined;
	}
	return {
		text: [...found].map(([text, path]) => `<rules file="${path}">\n${text.length > maxLength ? `${text.slice(0, maxLength)}\n[… cut off; read the file for the rest]` : text}\n</rules>`).join('\n'),
		files: [...found.values()],
	};
}
