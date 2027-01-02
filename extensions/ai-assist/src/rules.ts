/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { posix } from 'path';
import * as vscode from 'vscode';
import { hasLink } from './protectedFiles';
import { exists } from './tempFiles';

// What the user wants the assistant to keep to: the files in which a project says how to work on it, and
// the setting with the rules for all projects.

/** The rules file of this editor. It goes before the files that are for other tools too. */
const ownFile = '.nazar/rules.md';
const ruleFiles = [ownFile, 'AGENTS.md', 'CLAUDE.md', '.cursorrules'];
const ruleFolder = '.cursor/rules';
/** What a new rules file says. Comments are not sent, so it has no rules yet. */
const newFile = `<!--
Rules for AI Assist in this project only, for example:

- Write comments in Korean.
- Do not change the files in data/.

Write them below this comment. AI Assist follows them in the chat and in commit messages.
They come before AGENTS.md, CLAUDE.md and the global rules in the settings.
Comments like this one are not sent.
-->

`;
/** Longest text taken from one file or from the setting. */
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

function shorten(text: string, rest: string): string {
	return text.length > maxLength ? `${text.slice(0, maxLength)}\n[… cut off${rest}]` : text;
}

/** The rules that go along with a request. */
export interface Rules {
	/** As the model gets them. */
	readonly text: string;
	/** The files with project rules, those that come first on a conflict first. */
	readonly files: readonly string[];
	/** Whether there are global rules. */
	readonly global: boolean;
}

/** Where project rules are. */
export interface RulesFolder {
	readonly uri: vscode.Uri;
	/** Only its file for this editor: the others are about a project that is not meant. */
	readonly isOwnOnly?: boolean;
}

/** Where the rules for the project `current` are, or for everything. It has its own; those of the opened folder are about everything in it, except what other tools read there. */
export function rulesFolders(current: vscode.Uri | undefined): RulesFolder[] {
	const folders = vscode.workspace.workspaceFolders ?? [];
	const around = current && vscode.workspace.getWorkspaceFolder(current);
	return !current || !around ? [...folders] : around.uri.path === current.path ? [around] : [{ uri: current }, { uri: around.uri, isOwnOnly: true }];
}

/** The project rules of `folders` and the global rules, or undefined when there are none. `display` names a file. */
export async function readRules(folders: readonly RulesFolder[], globalRules: string, display: (uri: vscode.Uri) => string): Promise<Rules | undefined> {
	const found = new Map<string /* text */, string /* path */>();
	for (const folder of folders) {
		const uris = (folder.isOwnOnly ? [ownFile] : ruleFiles).map(name => vscode.Uri.joinPath(folder.uri, name));
		try {
			const rules = folder.isOwnOnly ? [] : await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(folder.uri, ruleFolder));
			uris.push(...rules.map(([name]) => name).filter(name => /\.mdc?$/.test(name)).sort().map(name => vscode.Uri.joinPath(folder.uri, ruleFolder, name)));
		} catch {
			// No such folder.
		}
		const [own, ...others] = await Promise.all(uris.map(read));
		for (const [index, text] of [own?.replace(/<!--[\s\S]*?-->/g, ''), ...others].entries()) {
			// Projects often keep the same text under two names.
			if (text?.trim() && (!index || alwaysApplies(text)) && !found.has(text.trim())) {
				found.set(text.trim(), display(uris[index]));
			}
		}
	}
	if (!found.size && !globalRules) {
		return undefined;
	}
	return {
		text: [
			...[...found].map(([text, path]) => `<rules file="${path}">\n${shorten(text, '; read the file for the rest')}\n</rules>`),
			...(globalRules ? [`<global_rules>\n${shorten(globalRules, '')}\n</global_rules>`] : []),
		].join('\n'),
		files: [...found.values()],
		global: !!globalRules,
	};
}

async function pickFolder(folders: readonly RulesFolder[]): Promise<RulesFolder | undefined> {
	const items = folders.map(async folder => ({
		label: vscode.workspace.workspaceFolders?.find(({ uri }) => uri.toString() === folder.uri.toString())?.name ?? posix.basename(folder.uri.path),
		description: await exists(vscode.Uri.joinPath(folder.uri, ownFile)) ? ownFile : vscode.l10n.t("No rules yet"),
		folder,
	}));
	return (await vscode.window.showQuickPick(Promise.all(items), { placeHolder: vscode.l10n.t("The project whose rules you want to edit") }))?.folder;
}

/** Opens the rules file of the project `current`, and makes it first when there is none. With more than one that holds, the user chooses. */
export async function openProjectRules(current: vscode.Uri | undefined): Promise<void> {
	const folders = rulesFolders(current);
	if (!folders.length) {
		vscode.window.showInformationMessage(vscode.l10n.t("Open a folder first. Project rules are saved in it."));
		return;
	}
	const folder = folders.length === 1 ? folders[0] : await pickFolder(folders);
	if (!folder) {
		return;
	}
	const uri = vscode.Uri.joinPath(folder.uri, ownFile);
	const isNew = !await exists(uri);
	if (isNew) {
		if (await hasLink(folder.uri, ownFile)) {
			throw new Error(vscode.l10n.t("{0} cannot be made: it leads elsewhere through a symbolic link.", ownFile));
		}
		await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(newFile));
	}
	const editor = await vscode.window.showTextDocument(uri, { preview: false });
	if (isNew) {
		// Below the comment, where the rules go.
		const end = editor.document.lineAt(editor.document.lineCount - 1).range.end;
		editor.selection = new vscode.Selection(end, end);
	}
}
