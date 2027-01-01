/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, append } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { EditorOptions } from '../../../../editor/common/config/editorOptions.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { ICoreProjectService } from '../common/coreView.js';
import { addButton, iconButton } from './coreViewBlocks.js';

// What the bars of the views have in common.

/** The project that the views show. A click lets the user change it. */
export class ProjectButton extends Disposable {

	constructor(
		parent: HTMLElement,
		@ICoreProjectService projectService: ICoreProjectService,
		@IAiReviewService reviewService: IAiReviewService,
		@ILabelService labelService: ILabelService,
		@IHoverService hoverService: IHoverService,
	) {
		super();
		const group = append(parent, $('.core-view-project'));
		this._register(autorun(reader => {
			const project = projectService.current.read(reader);
			const elsewhere = reviewService.pendingFiles.read(reader).filter(({ uri }) => !project.contains(uri.toString())).reduce((sum, file) => sum + file.hunks.read(reader).length, 0);
			const store = reader.store.add(new DisposableStore());
			group.replaceChildren();
			// The opened folder itself has no relative path.
			const path = project.uri === undefined ? localize('everything', "Everything that is open") : labelService.getUriLabel(URI.parse(project.uri), { relative: true }) || labelService.getUriLabel(URI.parse(project.uri));
			const button = addButton(group, 'text.project', project.name, localize('projectTip', "Project: {0} ({1}). Click to change it.", project.name, path), () => projectService.choose(), store, hoverService);
			button.prepend(renderIcon(project.uri === undefined ? Codicon.rootFolder : Codicon.repo));
			button.append(renderIcon(Codicon.chevronDown));
			if (elsewhere) {
				addButton(group, 'text.elsewhere', localize('elsewhere', "+{0} elsewhere", elsewhere), localize('elsewhereTip', "AI changes in other projects wait for review: {0}", elsewhere), () => projectService.choose(), store, hoverService);
			}
		}));
	}
}

/** How many AI changes there are in the project, and the buttons to go through them and to decide about all of these. */
export function renderReviewGroup(toolbar: HTMLElement, changes: number, go: (direction: 'next' | 'previous') => void, reviewService: IAiReviewService, projectService: ICoreProjectService, store: DisposableStore, hoverService: IHoverService): void {
	if (!changes) {
		return;
	}
	const review = append(toolbar, $('.core-view-group.review'));
	append(review, $('span.count')).textContent = changes === 1 ? localize('oneChange', "1 AI change") : localize('changes', "{0} AI changes", changes);
	iconButton(review, Codicon.arrowUp, localize('previousChange', "Previous AI Change"), () => go('previous'), store, hoverService);
	iconButton(review, Codicon.arrowDown, localize('nextChange', "Next AI Change"), () => go('next'), store, hoverService);
	addButton(review, 'text.primary', localize('acceptAll', "Accept All"), undefined, () => reviewService.acceptAll(uri => projectService.contains(uri)), store, hoverService);
	addButton(review, 'text', localize('rejectAll', "Reject All"), undefined, () => reviewService.rejectAll(uri => projectService.contains(uri)), store, hoverService);
}

/** The height of a line in the code editors. */
export function codeLineHeight(configurationService: ITextResourceConfigurationService): number {
	const { lineHeight = 0, fontSize = EditorOptions.fontSize.defaultValue } = configurationService.getValue<{ lineHeight?: number; fontSize?: number }>(undefined, 'editor') ?? {};
	return lineHeight >= 8 ? lineHeight : Math.round((lineHeight || 1.35) * fontSize);
}
