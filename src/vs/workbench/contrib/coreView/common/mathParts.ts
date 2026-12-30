/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** A piece of a text: a formula, or what is between two. */
export interface IMathPart {
	/** As it was written, with the delimiters. */
	readonly text: string;
	/** The LaTeX without the delimiters. Missing for other text. */
	readonly formula?: string;
	/** On lines of its own. */
	readonly isDisplayed?: boolean;
}

/** Code in backticks, where a dollar is none, or a formula. The delimiters are those of the chat (`chat.js` of AI Assist). */
const codeOrFormula = /(?<code>(?<ticks>`+)[^]+?\k<ticks>)|\$\$(?<dollars>(?:\\[^]|[^$\\])+)\$\$|\\\[(?<brackets>[^]+?)\\\]|\\\((?<parentheses>[^]+?)\\\)|(?<![\w$\\])\$(?![\s$])(?<dollar>(?:\\[^]|[^$\\])+)(?<!\s)\$(?![\w$])/g;

/** Splits a text at its LaTeX formulas: `$…$`, `$$…$$`, `\(…\)` and `\[…\]`. */
export function splitMath(text: string): IMathPart[] {
	const parts: IMathPart[] = [];
	let end = 0;
	for (const match of text.matchAll(codeOrFormula)) {
		const { code, dollars, brackets, parentheses, dollar } = match.groups!;
		if (code !== undefined) {
			continue;
		}
		if (match.index > end) {
			parts.push({ text: text.slice(end, match.index) });
		}
		const displayed = dollars ?? brackets;
		parts.push({ text: match[0], formula: (displayed ?? parentheses ?? dollar).trim(), isDisplayed: displayed !== undefined });
		end = match.index + match[0].length;
	}
	if (end < text.length) {
		parts.push({ text: text.slice(end) });
	}
	return parts;
}
