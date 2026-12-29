/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import katex from 'katex';

declare global {
	interface Window {
		/** Draws a LaTeX formula into `node`. Throws when it is not one. */
		renderMath(source: string, node: HTMLElement, isDisplayed: boolean): void;
	}
}

// Apart from the script of the chat, which is not bundled.
window.renderMath = (source, node, isDisplayed) => katex.render(source, node, { displayMode: isDisplayed, throwOnError: true, strict: false, maxSize: 50 });
