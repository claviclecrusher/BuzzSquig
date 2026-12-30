/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { basename, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { FileChangesEvent, IFileService } from '../../../../platform/files/common/files.js';

/** How long after a file was made it can be the target of a move that is told later. */
const moveTime = 10_000;
const maxMoveTargets = 200;

/** Finds where another program, such as `git mv`, moved a file: that is told as a file that is gone and one that is new. */
export class MovedFiles {

	private _made: { readonly uri: URI; readonly time: number }[] = [];

	constructor(private readonly _fileService: IFileService) { }

	/** Remembers the files and folders that are new. */
	note(event: FileChangesEvent): void {
		if (event.rawAdded.length) {
			const time = Date.now();
			this._made = [...this._made.filter(made => time - made.time < moveTime), ...event.rawAdded.map(uri => ({ uri, time }))].slice(-maxMoveTargets);
		}
	}

	/** Where `uri` was moved, alone or with a folder around it. `isMoved` tells whether a new file is the one that is looked for. */
	async find(uri: URI, isMoved: (candidate: URI, size: number) => Promise<boolean>): Promise<URI | undefined> {
		const segments = uri.path.split('/').filter(Boolean);
		const made = this._made.map(({ uri }) => uri).sort((a, b) => Number(basename(b) === basename(uri)) - Number(basename(a) === basename(uri)));
		for (const candidate of made) {
			try {
				const { isDirectory } = await this._fileService.stat(candidate);
				const inside = isDirectory ? segments.map((_, index) => joinPath(candidate, ...segments.slice(index))) : [candidate];
				for (const target of inside) {
					if (await this._fileService.stat(target).then(({ size }) => isMoved(target, size)).catch(() => false)) {
						return target;
					}
				}
			} catch {
				// It is gone again.
			}
		}
		return undefined;
	}
}
