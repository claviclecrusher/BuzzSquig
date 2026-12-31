/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, append } from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { EditorOptions } from '../../../../editor/common/config/editorOptions.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { AiReviewCommandId } from '../../aiReview/common/aiReview.js';
import { addButton, iconButton } from './coreViewBlocks.js';

// What the bars of the structure view and the algorithm view have in common.

/** How many AI changes there are, and the buttons to go through them and to decide about all. */
export function renderReviewGroup(toolbar: HTMLElement, changes: number, go: (direction: 'next' | 'previous') => void, commandService: ICommandService, store: DisposableStore, hoverService: IHoverService): void {
	if (!changes) {
		return;
	}
	const review = append(toolbar, $('.core-view-group.review'));
	append(review, $('span.count')).textContent = changes === 1 ? localize('oneChange', "1 AI change") : localize('changes', "{0} AI changes", changes);
	iconButton(review, Codicon.arrowUp, localize('previousChange', "Previous AI Change"), () => go('previous'), store, hoverService);
	iconButton(review, Codicon.arrowDown, localize('nextChange', "Next AI Change"), () => go('next'), store, hoverService);
	addButton(review, 'text.primary', localize('acceptAll', "Accept All"), undefined, () => commandService.executeCommand(AiReviewCommandId.AcceptAll), store, hoverService);
	addButton(review, 'text', localize('rejectAll', "Reject All"), undefined, () => commandService.executeCommand(AiReviewCommandId.RejectAll), store, hoverService);
}

/** The height of a line in the code editors. */
export function codeLineHeight(configurationService: ITextResourceConfigurationService): number {
	const { lineHeight = 0, fontSize = EditorOptions.fontSize.defaultValue } = configurationService.getValue<{ lineHeight?: number; fontSize?: number }>(undefined, 'editor') ?? {};
	return lineHeight >= 8 ? lineHeight : Math.round((lineHeight || 1.35) * fontSize);
}
