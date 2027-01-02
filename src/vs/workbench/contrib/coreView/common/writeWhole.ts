/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { URI } from '../../../../base/common/uri.js';
import { FileSystemProviderCapabilities, IFileService } from '../../../../platform/files/common/files.js';

/** Writes a file so that it keeps its old text when that fails, and is not cut off: the disk can be full. */
export async function writeWhole(file: URI, text: string, fileService: IFileService): Promise<void> {
	const postfix = '.vsctmp';
	const isAtomic = fileService.hasCapability(file, FileSystemProviderCapabilities.FileAtomicWrite);
	if (isAtomic) {
		// A project can come with a link of this name that leads elsewhere.
		const next = file.with({ path: file.path + postfix });
		if ((await fileService.stat(next).catch(() => undefined))?.isSymbolicLink) {
			await fileService.del(next);
		}
	}
	await fileService.writeFile(file, VSBuffer.fromString(text), { atomic: isAtomic && { postfix } });
}
