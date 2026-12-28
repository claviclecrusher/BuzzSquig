/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Text helpers with no dependency on the editor, so they can be tested on their own.

/** The result of looking for the text an edit replaces. */
export type FindResult =
	| { readonly kind: 'found'; readonly offset: number }
	| { readonly kind: 'missing' }
	| { readonly kind: 'ambiguous'; readonly count: number };

/**
 * Finds `needle` in `text`, which must occur exactly once. Line endings are compared as `\n`,
 * and the offset returned is into `text` as given.
 */
export function findUnique(text: string, needle: string): FindResult {
	if (!needle) {
		return { kind: 'missing' };
	}
	const first = text.indexOf(needle);
	if (first >= 0) {
		const second = text.indexOf(needle, first + 1);
		if (second < 0) {
			return { kind: 'found', offset: first };
		}
		let count = 2;
		for (let at = text.indexOf(needle, second + 1); at >= 0; at = text.indexOf(needle, at + 1)) {
			count++;
		}
		return { kind: 'ambiguous', count };
	}
	if (text.includes('\r\n') && !needle.includes('\r\n')) {
		// The model writes \n; the file uses \r\n.
		return findUnique(text, needle.replace(/\n/g, '\r\n'));
	}
	return { kind: 'missing' };
}

/** Removes one enclosing code fence and leading or trailing blank lines from a model answer. */
export function cleanOutput(value: string): string {
	let text = value;
	const fence = text.match(/^\s*```[\w+#.-]*\n(?<body>[\s\S]*?)\n?```\s*$/);
	if (fence?.groups) {
		text = fence.groups.body;
	}
	return text.replace(/^\n+|\n+$/g, '');
}

/** Lines `first`..`last` (1-based, inclusive) of `text`, each prefixed with its line number. */
export function numberedLines(text: string, first: number, last: number): string {
	const lines = text.split(/\r\n|\n/);
	const from = Math.max(1, first);
	const to = Math.min(lines.length, last);
	const out: string[] = [];
	for (let line = from; line <= to; line++) {
		out.push(`${line}\t${lines[line - 1]}`);
	}
	return out.join('\n');
}
