/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What tells projects apart by their addresses, and finds them in what a user wrote. Works without the editor.

export function isInFolder(file: string, folder: string): boolean {
	return file === folder || file.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
}

/** The innermost of `repositories` that `file` is in. */
export function ownerOf(file: string, repositories: ReadonlySet<string>): string | undefined {
	for (let folder = file; folder; folder = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))) {
		if (repositories.has(folder)) {
			return folder;
		}
	}
	return undefined;
}

/** Whether `text` has `name` as a word of its own. Korean goes on right after it: "nanotron\ucc98\ub7fc". */
export function mentions(text: string, name: string): boolean {
	return new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(text);
}

/** What looks like a path in `text`: it has a slash. What follows a line number is not part of it. */
export function pathsIn(text: string): string[] {
	return [...text.matchAll(/(?<![\w:/.@-])@?(?<path>(?:[a-zA-Z]:)?[\w.@~+-]*(?:[\\/][\w.@~+-]+)+)/g)].map(({ groups }) => groups!.path.replace(/\.+$/, ''));
}
