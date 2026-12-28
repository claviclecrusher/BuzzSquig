/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Text helpers with no dependency on the editor, so they can be tested on their own.

/** A span of a document, as offsets into its text. `end` is exclusive. */
export interface Span {
	start: number;
	end: number;
}

/** One replacement in a document: `length` characters at `offset` became `inserted` characters. */
export interface Change {
	readonly offset: number;
	readonly length: number;
	readonly inserted: number;
}

/**
 * Moves a tracked span after a set of changes made to the same document state.
 *
 * A change before the span shifts it, a change after it leaves it alone, and a change that
 * touches it is taken to be part of it (the span grows or shrinks with the change).
 */
export function shiftSpan(span: Span, changes: readonly Change[]): Span {
	let { start, end } = span;
	// From the last change to the first, so that offsets of the changes still to come stay valid.
	const ordered = changes.slice().sort((a, b) => b.offset - a.offset);
	for (const change of ordered) {
		const changeEnd = change.offset + change.length;
		const delta = change.inserted - change.length;
		if (changeEnd <= start) {
			// Before the span (text typed right at its start stays outside).
			start += delta;
			end += delta;
		} else if (change.offset >= end) {
			// After the span.
		} else {
			start = Math.min(start, change.offset);
			end = Math.max(end + delta, start);
		}
	}
	return { start, end };
}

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

/** Replaces the line endings of `value` with `eol`. */
export function withEol(value: string, eol: string): string {
	return value.replace(/\r\n|\n/g, eol);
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
