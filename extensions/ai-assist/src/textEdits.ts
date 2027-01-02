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
	if (text.includes('\r\n') && needle.includes('\n') && !needle.includes('\r\n')) {
		// The model writes \n; the file uses \r\n.
		return findUnique(text, needle.replace(/\n/g, '\r\n'));
	}
	return { kind: 'missing' };
}

/** How many lines `before` and `after` have in common at their start. */
export function sameLinesAtStart(before: string, after: string): number {
	const lines = before.split('\n');
	const different = after.split('\n').findIndex((line, index) => line !== lines[index]);
	return different < 0 ? 0 : different;
}

/**
 * Removes one enclosing code fence and leading or trailing blank lines from a model answer. A fence that `original`
 * has as well stays, and so do the blank lines around `original`, which models leave out.
 */
export function cleanOutput(value: string, original = ''): string {
	let text = value;
	const fenced = /^\s*```[\w+#.-]*\n(?<body>[\s\S]*?)\n?```\s*$/;
	const fence = text.match(fenced);
	if (fence?.groups && (!fenced.test(original.replace(/\r\n/g, '\n')) || fenced.test(fence.groups.body))) {
		text = fence.groups.body;
	}
	text = text.replace(/^\n+|\n+$/g, '');
	if (!text || !original.trim()) {
		return text;
	}
	return original.match(/^(?:[ \t]*\r?\n)*/)![0] + text + original.slice(original.trimEnd().length).replace(/^[^\r\n]+/, '');
}

/**
 * Shortens the output of `git diff` to about `maxLength` characters. Small files stay whole and the big
 * ones, often generated, share what is left. Lines are cut at `maxLineLength`.
 */
export function shortenDiff(diff: string, maxLength: number, maxLineLength = 500): string {
	const files = diff.split(/^(?=diff --git )/m).filter(file => file).map((text, index) => ({
		index,
		text: text.split('\n').map(line => line.length > maxLineLength ? `${line.slice(0, maxLineLength)}…` : line).join('\n'),
	}));
	let left = maxLength;
	const out: string[] = [];
	for (const [done, { index, text }] of [...files].sort((a, b) => a.text.length - b.text.length).entries()) {
		const share = Math.floor(left / (files.length - done));
		if (text.length <= share) {
			out[index] = text;
		} else {
			// At least the line that names the file.
			const end = Math.max(text.lastIndexOf('\n', share), text.indexOf('\n')) + 1;
			out[index] = `${text.slice(0, end)}[… ${text.slice(end).split('\n').length - 1} more lines of this file left out …]\n`;
		}
		left = Math.max(0, left - out[index].length);
	}
	return out.join('');
}

/**
 * Lines `first`..`last` (1-based, inclusive) of `text`, each prefixed with its line number. Stops
 * before `maxLength` characters, though not before one line, and cuts lines at `maxLineLength`.
 */
export function numberedLines(text: string, first: number, last: number, maxLength = Infinity, maxLineLength = Infinity): { readonly text: string; readonly lastLine: number; readonly cutLines: number } {
	const lines = text.split(/\r\n|\n/);
	const from = Math.max(1, first);
	const to = Math.min(lines.length, last);
	const out: string[] = [];
	let length = 0;
	let cutLines = 0;
	let line = from;
	for (; line <= to; line++) {
		let content = lines[line - 1];
		const isCut = content.length > maxLineLength;
		if (isCut) {
			content = `${content.slice(0, maxLineLength)}…`;
		}
		length += content.length;
		if (length > maxLength && out.length) {
			break;
		}
		cutLines += isCut ? 1 : 0;
		out.push(`${line}\t${content}`);
	}
	return { text: out.join('\n'), lastLine: line - 1, cutLines };
}

/** `text` with its middle left out when it is longer than `max` characters: the end of an output says most, the start what it is about. */
export function keepEnds(text: string, max: number): string {
	if (text.length <= max) {
		return text;
	}
	const start = Math.floor(max / 4);
	const end = max - start;
	return `${text.slice(0, start)}\n[… ${text.length - max} characters left out …]\n${text.slice(-end)}`;
}

const escapes = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** What goes back to earlier lines, or moves in a line. Several progress bars below each other do that. */
const moves = /\x1b\[\d*[A-GJ]|\x08/;

/** The text a terminal would show for `output`: without colours and with overwritten lines (progress bars) in their last state. */
export function plainOutput(output: string): string {
	if (moves.test(output)) {
		return movedOutput(output);
	}
	return output
		.replace(escapes, '')
		.replace(/\r+\n/g, '\n')
		// A line that returns to its start shows until something is written over it.
		.replace(/\r+$/, '')
		.replace(/^.*\r(?!\n)/gm, '');
}

/** `plainOutput` for an output that moves the cursor. */
function movedOutput(output: string): string {
	const lines = [''];
	let row = 0;
	let column = 0;
	/** After a return to the start: what is written next takes the place of the whole line. */
	let isReturned = false;
	const moveTo = (toRow: number, toColumn: number) => {
		row = Math.max(0, toRow);
		column = Math.max(0, toColumn);
		isReturned = false;
		while (lines.length <= row) {
			lines.push('');
		}
	};
	for (const { 0: part, groups } of output.matchAll(/\x1b\[(?<count>\d*)(?<move>[A-GJK])|(?<escape>\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_])|[\r\n\x08]|[^\r\n\x08\x1b]+|\x1b/g)) {
		// No screen is larger.
		const count = Math.min(1000, Number(groups!.count) || 1);
		switch (groups!.move ?? part) {
			case '\n': moveTo(row + 1, 0); break;
			case '\r': column = 0; isReturned = true; break;
			case '\x08':
			case 'D': moveTo(row, column - (groups!.move ? count : 1)); break;
			case 'A': moveTo(row - count, column); break;
			case 'B': moveTo(row + count, column); break;
			case 'C': moveTo(row, column + count); break;
			case 'E': moveTo(row + count, 0); break;
			case 'F': moveTo(row - count, 0); break;
			case 'G': moveTo(row, count - 1); break;
			case 'J':
				// Not the whole screen: what came before is still a part of the output.
				if (!Number(groups!.count)) {
					lines.length = row + 1;
					lines[row] = lines[row].slice(0, column);
				}
				break;
			case 'K':
				lines[row] = groups!.count === '1' ? ' '.repeat(column) + lines[row].slice(column) : groups!.count === '2' ? '' : lines[row].slice(0, column);
				break;
			default:
				if (!groups!.escape && part !== '\x1b') {
					lines[row] = isReturned ? part : lines[row].slice(0, column).padEnd(column) + part + lines[row].slice(column + part.length);
					column += part.length;
					isReturned = false;
				}
		}
	}
	return lines.join('\n');
}

/**
 * Whether `relative`, a path in the project, is one of git's own files or of the settings of the editor.
 * Windows has other ways to write these names: in any case, with dots or spaces at the end, with the
 * name of a stream, or short (`GIT~1`).
 */
export function isSettingsPath(relative: string): boolean {
	const names = relative.split(/[\\/]/).map(name => name.replace(/:.*$/, '').replace(/[. ]+$/, ''));
	return names.some(name => /^(\.git|\.vscode|git~\d+|vscode~\d+)$/i.test(name)) || /\.code-workspace$/i.test(names[names.length - 1]);
}

/** The last `count` lines of `output`, as a terminal would show them. `isCut` tells that it starts in the middle. */
export function lastLines(output: string, count: number, isCut = false): string {
	const text = isCut ? output.slice(output.search(/[\r\n]/) + 1) : output;
	const lines = plainOutput(text).trimEnd().split('\n');
	return lines.slice(-count).join('\n');
}

/** A time in the two largest units that say something: `45s`, `12m 5s`, `3h 20m`, `2d 4h`. */
export function duration(milliseconds: number): string {
	const seconds = Math.max(0, Math.round(milliseconds / 1000));
	const units: [number, string][] = [[Math.floor(seconds / 86400), 'd'], [Math.floor(seconds / 3600) % 24, 'h'], [Math.floor(seconds / 60) % 60, 'm'], [seconds % 60, 's']];
	const first = units.findIndex(([value]) => value);
	return first < 0 ? '0s' : units.slice(first, first + 2).filter(([value]) => value).map(([value, unit]) => `${value}${unit}`).join(' ');
}

/** Whether a bracket is opened in `text` and not closed. */
function opensBracket(text: string): boolean {
	let open = 0;
	for (const char of text) {
		if ('([{'.includes(char)) {
			open++;
		} else if (')]}'.includes(char)) {
			open = Math.max(0, open - 1);
		}
	}
	return open > 0;
}

/**
 * Makes the answer of a model fit the cursor: `linePrefix` and `lineSuffix` are the text of the line
 * before and after it, `nextLine` is the next line with text. Returns '' when there is nothing to insert.
 */
export function fitCompletion(answer: string, linePrefix: string, lineSuffix: string, nextLine: string, cutOff: boolean): string {
	let text = answer.replace(/\r\n/g, '\n');
	const fence = text.match(/^\s*```[\w+#.-]*\n(?<body>[\s\S]*?)(?:\n?```\s*)?$/);
	if (fence?.groups) {
		text = fence.groups.body;
	}
	// Models like to start with the line they were given, also when it is only indentation.
	if (linePrefix && text.startsWith(linePrefix)) {
		text = text.slice(linePrefix.length);
	} else if (linePrefix.trim().length > 2 && text.trimStart().startsWith(linePrefix.trim())) {
		text = text.trimStart().slice(linePrefix.trim().length);
		if (/\s$/.test(linePrefix)) {
			text = text.trimStart();
		}
	}
	if (cutOff) {
		// The last line is not finished.
		const end = text.lastIndexOf('\n');
		text = end < 0 ? '' : text.slice(0, end);
	}
	if (lineSuffix.trim()) {
		// Text after the cursor stays, so one line has to do, without what is there already.
		text = text.split('\n')[0];
		const end = lineSuffix.trim();
		// Not when it closes what the answer itself opened, as in `f(x)` before a `)`.
		if (text.trimEnd().endsWith(end) && !opensBracket(text.trimEnd().slice(0, -end.length))) {
			text = text.trimEnd().slice(0, -end.length);
		}
	} else if (nextLine.trim().length > 2 || /^\s*[)\]}]/.test(nextLine)) {
		// … or to go on with what follows the cursor.
		const lines = text.split('\n');
		// Brackets alone are in many places: only those at the same depth are the ones that follow.
		const isSame = (line: string) => /\w/.test(nextLine) ? line.trim() === nextLine.trim() : line.trimEnd() === nextLine.trimEnd();
		const repeated = lines.findIndex((line, index) => index > 0 && isSame(line));
		if (repeated > 0) {
			text = lines.slice(0, repeated).join('\n');
		}
	}
	text = text.trimEnd();
	return text.trim() ? text : '';
}

/** Matches paths like the tools of the chat do: a pattern without a folder fits in every folder. */
export function pathMatcher(pattern: string): (path: string) => boolean {
	const source = (pattern.includes('/') ? pattern.replace(/^\.?\//, '') : `**/${pattern}`).replace(/\*\*\/|\*\*|[*?{},.+^$()|[\]\\]/g, part => {
		switch (part) {
			case '**/': return '(?:.*/)?';
			case '**': return '.*';
			case '*': return '[^/]*';
			case '?': return '[^/]';
			case '{': return '(?:';
			case '}': return ')';
			case ',': return '|';
			default: return `\\${part}`;
		}
	});
	const expression = new RegExp(`^${source}$`);
	return path => expression.test(path);
}

/** Where `find` is in `text` outside of its conflicts, or what to tell the model when it is not. */
export function placeOf(text: string, find: string): { readonly find: string; readonly line: number } | string {
	const found = findUnique(text, find);
	if (found.kind !== 'found') {
		return found.kind === 'missing' ? 'The text to find is not in the file. Copy it exactly from read_file, without the line numbers.' : `The text to find is ${found.count} times in the file. Include more lines.`;
	}
	const before = text.slice(0, found.offset);
	const isWithin = before.split(/^<{7} mine$/m).length > before.split(/^>{7} remote$/m).length;
	if (isWithin || /^(<{7} mine|={7}|>{7} remote)$/m.test(find)) {
		return 'This is within a conflict. Take care of it in the proposal for that conflict.';
	}
	// A file with Windows line ends has the text with those.
	const exact = text.startsWith(find, found.offset) ? find : find.replace(/\n/g, '\r\n');
	return { find: exact, line: before.split('\n').length };
}
