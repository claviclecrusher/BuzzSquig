/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { importAMDNodeModule } from '../../../../amdX.js';
import { $, append, getWindow } from '../../../../base/browser/dom.js';
import { MarkedKatexSupport } from '../../markdown/browser/markedKatexSupport.js';
import { IMathPart, splitMath } from '../common/mathParts.js';

type Katex = typeof import('katex').default;

let katex: Katex | undefined;

/** Loads what draws the formulas. */
export async function loadMath(): Promise<void> {
	katex ??= await importAMDNodeModule<Katex>('katex', 'dist/katex.min.js');
}

/**
 * Writes `text` into `parent` with its LaTeX drawn as formulas, or all of them within the line for `isOneLine`. What is
 * not LaTeX stays as it is. Returns false when there are formulas but `loadMath` is not done, so they are still text.
 */
export function renderMathText(parent: HTMLElement, text: string, isOneLine = false): boolean {
	const parts = splitMath(text);
	if (!katex || !parts.some(({ formula }) => formula !== undefined)) {
		parent.textContent = text;
		return !!katex || parts.every(({ formula }) => formula === undefined);
	}
	MarkedKatexSupport.ensureKatexStyles(getWindow(parent));
	parts.forEach((part, index) => {
		if (part.formula !== undefined) {
			parent.append(draw(katex!, part, part.formula, isOneLine));
			return;
		}
		// A displayed formula has a line of its own already.
		const isAfter = !isOneLine && parts[index - 1]?.isDisplayed;
		const isBefore = !isOneLine && parts[index + 1]?.isDisplayed;
		parent.append(part.text.replace(isAfter ? /^\s+/ : '', '').replace(isBefore ? /\s+$/ : '', ''));
	});
	return true;
}

function draw(katex: Katex, { text, isDisplayed }: IMathPart, formula: string, isOneLine: boolean): Node | string {
	const node = $('span.core-view-math');
	try {
		// The same as in the chat.
		katex.render(formula, append(node, $('span')), { displayMode: isDisplayed && !isOneLine, throwOnError: true, strict: false, maxSize: 50 });
		return node;
	} catch {
		return text;
	}
}
