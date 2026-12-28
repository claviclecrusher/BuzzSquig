/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isSettingsPath } from './textEdits';

// Files the AI only changes after the user agreed. An edit is saved before it is reviewed, and in these
// files that alone can start programs or reach outside the project.

/** The path with every symbolic link in it followed. What does not exist yet stays as it is. */
async function realPath(file: string): Promise<string> {
	try {
		return await fs.promises.realpath(file);
	} catch (error) {
		const parent = path.dirname(file);
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === file) {
			throw error;
		}
		// A link to a file that does not exist: writing to it creates that file.
		const target = await fs.promises.readlink(file).catch(() => undefined);
		return target === undefined ? path.join(await realPath(parent), path.basename(file)) : realPath(path.resolve(parent, target));
	}
}

/** The path of `file` in `folder`, and undefined when it is not in there. */
function within(folder: string, file: string): string | undefined {
	const relative = path.relative(folder, file);
	return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : relative;
}

/** Whether a part of the path below `folder` is a symbolic link, for files that are not on this computer. */
async function hasLink(folder: vscode.Uri, relative: string): Promise<boolean> {
	let uri = folder;
	for (const part of relative.split('/')) {
		uri = vscode.Uri.joinPath(uri, part);
		try {
			if ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.SymbolicLink) {
				return true;
			}
		} catch {
			return false;
		}
	}
	return false;
}

/** Why the user has to agree before `uri` is changed, and undefined when they do not have to. */
export async function protectedReason(uri: vscode.Uri): Promise<string | undefined> {
	const settings = vscode.l10n.t("Files like this one can make git or the editor start programs, and a change takes effect before you review it.");
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	const relative = folder ? path.posix.relative(folder.uri.path, uri.path) : uri.path;
	if (isSettingsPath(relative)) {
		return settings;
	}
	if (uri.scheme !== 'file') {
		return folder && await hasLink(folder.uri, relative) ? vscode.l10n.t("It is reached through a symbolic link and can be outside the open folder.") : undefined;
	}
	const target = await realPath(uri.fsPath);
	for (const { uri: { fsPath } } of vscode.workspace.workspaceFolders ?? []) {
		const inFolder = within(await realPath(fsPath), target);
		if (inFolder !== undefined) {
			return isSettingsPath(inFolder) ? settings : undefined;
		}
	}
	return vscode.l10n.t("It is a symbolic link to a file outside the open folder: {0}", target);
}
