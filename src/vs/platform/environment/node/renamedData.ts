/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* eslint-disable local/code-no-sync-fs -- Runs once, before the first folder of the application is read, which is synchronous itself. */
import { cpSync, existsSync, renameSync, rmSync } from 'fs';
import { homedir } from 'os';
// eslint-disable-next-line local/code-import-patterns
import { dirname, join } from 'path';
import { NativeParsedArgs } from '../common/argv.js';
import { getDefaultUserDataPath } from './userDataPath.js';

// Until December 2026 the application was called BuzzSquig. Its data moves to the folders of the new name
// at the first start: settings, API keys and chats, the extensions, and what the windows share.

interface IProductFolders {
	readonly nameShort: string;
	readonly dataFolderName: string;
	readonly sharedDataFolderName: string;
}

const before: IProductFolders = { nameShort: 'BuzzSquig', dataFolderName: '.buzzsquig', sharedDataFolderName: '.buzzsquig-shared' };

/**
 * Has to run before anything creates one of the new folders: a folder that exists is left alone.
 * Returns the old folders that could not be moved. They are as they were.
 */
export function moveDataFromOldName(args: NativeParsedArgs, product: Partial<IProductFolders>): string[] {
	const { nameShort, dataFolderName, sharedDataFolderName } = product;
	if (process.env['VSCODE_DEV'] || process.env['VSCODE_PORTABLE'] || !nameShort || !dataFolderName || !sharedDataFolderName) {
		return [];
	}
	const folders: [from: string, to: string][] = [
		[join(homedir(), before.dataFolderName), join(homedir(), dataFolderName)],
		[join(homedir(), before.sharedDataFolderName), join(homedir(), sharedDataFolderName)],
	];
	if (!process.env['VSCODE_APPDATA'] && !args['user-data-dir']) {
		folders.push([getDefaultUserDataPath(before.nameShort), getDefaultUserDataPath(nameShort)]);
	}
	return folders.filter(([from, to]) => !moveFolder(from, to)).map(([from]) => from);
}

/**
 * Windows does not rename a folder with an open file in it. After an update that is the installer: BuzzSquig started it,
 * so it has the log files of BuzzSquig open, and it ends just after it started this application.
 */
function renameWhenFree(from: string, to: string): boolean {
	for (const end = Date.now() + 5000; ;) {
		try {
			renameSync(from, to);
			return true;
		} catch (error) {
			if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || process.platform !== 'win32' || Date.now() > end) {
				return false;
			}
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	}
}

/** Returns whether there is nothing left to do. */
export function moveFolder(from: string, to: string): boolean {
	if (!existsSync(from) || existsSync(to)) {
		return true;
	}
	if (renameWhenFree(from, to)) {
		return true;
	}
	// Some other program keeps a file of it open, or it is on another disk. A copy is possible then.
	// Only a complete copy gets the name, so that a part of the data is never taken for all of it.
	const copy = join(dirname(to), `.${process.pid}.nazar-copy`);
	try {
		cpSync(from, copy, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
		renameSync(copy, to);
		return true;
	} catch {
		rmSync(copy, { recursive: true, force: true });
		return existsSync(to); // another process was faster
	}
}
