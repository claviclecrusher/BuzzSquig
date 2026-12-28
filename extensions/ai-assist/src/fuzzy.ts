/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Finding files by a few letters of their path, with no dependency on the editor.

/** How well `query` fits `path`; higher is better, undefined when it does not fit. */
function score(path: string, query: string): number | undefined {
	const lower = path.toLowerCase();
	const name = lower.slice(lower.replace(/\/$/, '').lastIndexOf('/') + 1);
	// Among equal fits the shorter path wins.
	const brevity = -path.length / 1000;
	if (name === query) {
		return 5 + brevity;
	}
	if (name.startsWith(query)) {
		return 4 + brevity;
	}
	if (name.includes(query)) {
		return 3 + brevity;
	}
	if (lower.includes(query)) {
		return 2 + brevity;
	}
	let at = 0;
	for (const char of query) {
		at = lower.indexOf(char, at) + 1;
		if (!at) {
			return undefined;
		}
	}
	return 1 + brevity;
}

/** The `count` paths that fit `query` best, the best first. */
export function bestMatches(paths: readonly string[], query: string, count: number): string[] {
	const wanted = query.trim().toLowerCase();
	const found: { path: string; score: number }[] = [];
	for (const path of paths) {
		const value = score(path, wanted);
		if (value !== undefined) {
			found.push({ path, score: value });
		}
	}
	return found.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, count).map(entry => entry.path);
}
