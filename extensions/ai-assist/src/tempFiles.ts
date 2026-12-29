/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { hasLink, protectedReason } from './protectedFiles';

// `.nazar/tmp`: the plans, and the scripts written in the modes Run and Auto. These files are not part of the project, so
// they do not wait for review, and git leaves them out.

export const tempFolder = '.nazar/tmp';

/** Writes `text` to `relative`, a path from `tempPath`, in the temporary folder of `folder`. */
export async function writeTempFile(folder: vscode.Uri, relative: string, text: string): Promise<void> {
	const encoder = new TextEncoder();
	const ignore = vscode.Uri.joinPath(folder, tempFolder, '.gitignore');
	if (!await exists(ignore)) {
		await checkPlace(folder, '.gitignore');
		await vscode.workspace.fs.writeFile(ignore, encoder.encode('*\n'));
	}
	await checkPlace(folder, relative);
	await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder, tempFolder, relative), encoder.encode(text));
}

/** Throws when what is written there would arrive in another place, such as the code of the project. */
async function checkPlace(folder: vscode.Uri, relative: string): Promise<void> {
	const path = `${tempFolder}/${relative}`;
	if (await hasLink(folder, path) || await protectedReason(vscode.Uri.joinPath(folder, path))) {
		throw new Error(`${path} cannot be written: it leads elsewhere through a symbolic link, or it is a settings file.`);
	}
}

export async function exists(uri: vscode.Uri): Promise<boolean> {
	return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}
