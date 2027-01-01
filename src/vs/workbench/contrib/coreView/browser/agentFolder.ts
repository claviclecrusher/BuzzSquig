/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { coreMarksPath, parseMarks } from '../common/coreMarks.js';

/** What the application writes into its folder of a project, and how to tell that it did. Other tools use `.agent` too. */
const ownEntries: readonly { readonly name: string; readonly proof: string; readonly isOwn: (text: string) => boolean }[] = [
	{ name: 'core.json', proof: 'core.json', isOwn: isMarksFile },
	{ name: 'tmp', proof: 'tmp/.gitignore', isOwn: text => text.trim() === '*' },
	{ name: 'symbols', proof: 'symbols/_overview.md', isOwn: text => text.startsWith('<!-- Written by AI Assist') },
	// The last one: it keeps the others out of git
	{ name: '.gitignore', proof: '.gitignore', isOwn: text => text.startsWith('# Written by AI Assist') },
];

/**
 * Until December 2026 `.nazar` was called `.agent`. Moves what the application wrote there, and removes the
 * folder when nothing else is in it. What `.nazar` has already is left where it is.
 */
export async function moveFromAgentFolder(folder: URI, fileService: IFileService): Promise<void> {
	const from = joinPath(folder, '.agent');
	const to = joinPath(folder, '.nazar');
	const [old, current] = await fileService.resolveAll([{ resource: from }, { resource: to }]);
	// A link leads to files that may belong to something else
	if (!old.success || !old.stat?.isDirectory || old.stat.isSymbolicLink || current.stat?.isSymbolicLink) {
		return;
	}
	for (const { name, proof, isOwn } of ownEntries) {
		const entry = old.stat.children?.find(child => child.name === name);
		if (!entry || entry.isSymbolicLink || current.stat?.children?.some(child => child.name === name)) {
			continue;
		}
		const text = await fileService.readFile(joinPath(from, proof)).then(content => content.value.toString(), () => undefined);
		if (text !== undefined && isOwn(text)) {
			await fileService.move(joinPath(from, name), joinPath(to, name));
		}
	}
	if (!(await fileService.resolve(from)).children?.length) {
		await fileService.del(from);
	}
}

/** Whether a part of `path` below `folder` is a symbolic link. A project can have one that leads to any file of the user. */
export async function hasLink(folder: URI, path: string, fileService: IFileService): Promise<boolean> {
	const parts = path.split('/');
	// At once: on a server each takes a round trip.
	const stats = await Promise.all(parts.map((_, index) => fileService.stat(joinPath(folder, ...parts.slice(0, index + 1))).catch(() => undefined)));
	return stats.some(stat => stat?.isSymbolicLink);
}

/** Until the end of December 2026 the marks were in `.nazar/core.json`. Moves them, unless there are newer ones. */
export async function moveMarks(folder: URI, fileService: IFileService): Promise<void> {
	const oldPath = '.nazar/core.json';
	const from = joinPath(folder, oldPath);
	const to = joinPath(folder, coreMarksPath);
	const text = await fileService.readFile(from).then(content => content.value.toString(), () => undefined);
	if (text !== undefined && isMarksFile(text) && !await fileService.exists(to) && !await hasLink(folder, oldPath, fileService) && !await hasLink(folder, coreMarksPath, fileService)) {
		await fileService.move(from, to);
	}
}

function isMarksFile(text: string): boolean {
	try {
		parseMarks(text, () => '');
		return true;
	} catch {
		return false;
	}
}
