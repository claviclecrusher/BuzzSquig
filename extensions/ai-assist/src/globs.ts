/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** `text` as a glob that matches nothing else. */
export function literalGlob(text: string): string {
	return text.replace(/[*?{}[\]]/g, '[$&]');
}

/** The globs of a list with commas. The commas in braces belong to a glob. */
export function splitGlobs(list: string): string[] {
	const globs = [''];
	let depth = 0;
	for (const character of list) {
		depth += character === '{' ? 1 : character === '}' ? -1 : 0;
		if (character === ',' && depth <= 0) {
			globs.push('');
		} else {
			globs[globs.length - 1] += character;
		}
	}
	return globs.map(glob => glob.trim()).filter(Boolean);
}

/**
 * What a model means by a glob, as globs of the editor, which only know paths from the top of the folder without
 * `./` and `/`. A folder stands for what is in it, a name for every file or folder with it, and brackets can
 * be a part of a name, such as `[id].tsx`. With `isAnywhere`, `*.py` is every such file and not only those at the top.
 */
export function editorGlobs(given: string, isAnywhere: boolean): string[] {
	const glob = given.replace(/\\/g, '/').replace(/^(?:\.?\/+)+/, '').replace(/\/+$/, '').replace(/^[A-Z]:/, drive => drive.toLowerCase());
	if (!glob || glob === '.') {
		return ['**'];
	}
	const hasWildcard = /[*?]/.test(glob.slice(glob.lastIndexOf('/') + 1));
	const globs = [glob, ...(!glob.includes('/') && (isAnywhere || !hasWildcard) ? [`**/${glob}`] : [])];
	return globs
		.flatMap(glob => glob.includes('[') ? [glob, glob.replace(/[[\]]/g, '[$&]')] : [glob])
		.flatMap(glob => hasWildcard ? [glob] : [glob, `${glob}/**`]);
}
