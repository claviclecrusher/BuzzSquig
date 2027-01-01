/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { hasLink, protectedReason } from './protectedFiles';

// `.nazar/tmp`: the plans, and the scripts written in the modes Run and Auto. `.nazar/view/ai`: the log of decisions.
// These files are not part of the project, so they do not wait for review, and git leaves them out.

export const tempFolder = '.nazar/tmp';
const logFolder = '.nazar/view/ai';

/** Writes `text` to `relative`, a path from `tempPath`, in the temporary folder of `folder`. */
export async function writeTempFile(folder: vscode.Uri, relative: string, text: string): Promise<void> {
	await vscode.workspace.fs.writeFile(await ignoredFile(folder, tempFolder, relative), new TextEncoder().encode(text));
}

let appending: Promise<void> = Promise.resolve();

/** Adds `text` to the end of the file `name` of the log of decisions, one call after the other. */
export function appendToLog(folder: vscode.Uri, name: string, text: string): Promise<void> {
	const result = appending.then(async () => {
		const uri = await ignoredFile(folder, logFolder, name);
		if (uri.scheme === 'file') {
			// Another window can write to the same file.
			return fs.promises.appendFile(uri.fsPath, text);
		}
		const before = await exists(uri) ? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) : '';
		return vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(before + text));
	});
	appending = result.catch(() => { });
	return result;
}

/** The place of a file in `own`, a folder in `folder` that git leaves out, ready to be written to. */
async function ignoredFile(folder: vscode.Uri, own: string, relative: string): Promise<vscode.Uri> {
	const ignore = vscode.Uri.joinPath(folder, own, '.gitignore');
	if (!await exists(ignore)) {
		await checkPlace(folder, `${own}/.gitignore`);
		await vscode.workspace.fs.writeFile(ignore, new TextEncoder().encode('*\n'));
	}
	await checkPlace(folder, `${own}/${relative}`);
	return vscode.Uri.joinPath(folder, own, relative);
}

/** Throws when what is written there would arrive in another place, such as the code of the project. */
async function checkPlace(folder: vscode.Uri, relative: string): Promise<void> {
	if (await hasLink(folder, relative) || await protectedReason(vscode.Uri.joinPath(folder, relative))) {
		throw new Error(`${relative} cannot be written: it leads elsewhere through a symbolic link, or it is a settings file.`);
	}
}

/** Moves the file `from` over `to`. On Windows another program, such as a virus scanner, can have that open for a moment. */
export async function moveOver(from: string, to: string, rename: (from: string, to: string) => Promise<void> = fs.promises.rename): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await rename(from, to);
		} catch (error) {
			if (attempt === 10 || !['EACCES', 'EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
				throw error;
			}
			await new Promise(resolve => setTimeout(resolve, attempt * 20));
		}
	}
}

/** Writes a file so that it keeps its old text when that fails, and is not cut off: the disk can be full. */
export async function writeWhole(uri: vscode.Uri, text: string): Promise<void> {
	if (uri.scheme !== 'file') {
		return vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
	}
	const next = `${uri.fsPath}.new`;
	await fs.promises.mkdir(path.dirname(uri.fsPath), { recursive: true });
	// A project can come with a link of this name that leads elsewhere.
	await fs.promises.rm(next, { force: true });
	try {
		await fs.promises.writeFile(next, text, { flag: 'wx' });
		await moveOver(next, uri.fsPath);
	} catch (error) {
		await fs.promises.rm(next, { force: true });
		throw error;
	}
}

export async function exists(uri: vscode.Uri): Promise<boolean> {
	return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}
