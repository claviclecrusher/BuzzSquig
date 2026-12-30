/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { hasLink, protectedReason } from './protectedFiles';

// `.nazar/tmp`: the plans, and the scripts written in the modes Run and Auto. `.nazar/view/ai`: the log of decisions.
// These files are not part of the project, so they do not wait for review, and git leaves them out.

export const tempFolder = '.nazar/tmp';
const logFolder = '.nazar/view/ai';

/** Writes `text` to `relative`, a path from `tempPath`, in the temporary folder of `folder`. */
export function writeTempFile(folder: vscode.Uri, relative: string, text: string): Promise<void> {
	return writeIgnored(folder, tempFolder, relative, text);
}

let appending: Promise<void> = Promise.resolve();

/** Adds `text` to the end of the file `name` of the log of decisions, one call after the other. */
export function appendToLog(folder: vscode.Uri, name: string, text: string): Promise<void> {
	const result = appending.then(async () => {
		const uri = vscode.Uri.joinPath(folder, logFolder, name);
		const before = await exists(uri) ? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) : '';
		await writeIgnored(folder, logFolder, name, before + text);
	});
	appending = result.catch(() => { });
	return result;
}

/** Writes a file into `own`, a folder in `folder` that git leaves out. */
async function writeIgnored(folder: vscode.Uri, own: string, relative: string, text: string): Promise<void> {
	const encoder = new TextEncoder();
	const ignore = vscode.Uri.joinPath(folder, own, '.gitignore');
	if (!await exists(ignore)) {
		await checkPlace(folder, `${own}/.gitignore`);
		await vscode.workspace.fs.writeFile(ignore, encoder.encode('*\n'));
	}
	await checkPlace(folder, `${own}/${relative}`);
	await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder, own, relative), encoder.encode(text));
}

/** Throws when what is written there would arrive in another place, such as the code of the project. */
async function checkPlace(folder: vscode.Uri, path: string): Promise<void> {
	if (await hasLink(folder, path) || await protectedReason(vscode.Uri.joinPath(folder, path))) {
		throw new Error(`${path} cannot be written: it leads elsewhere through a symbolic link, or it is a settings file.`);
	}
}

export async function exists(uri: vscode.Uri): Promise<boolean> {
	return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}
