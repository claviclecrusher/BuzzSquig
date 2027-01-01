/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, EventType } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun, IReader } from '../../../../base/common/observable.js';
import { isEqual } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { AiReviewCommandId, IAiReviewService } from '../common/aiReview.js';

/** Makes the buttons of the review. They leave the focus where it is, so that the keys go on working. */
export class ReviewButtons {

	constructor(
		private readonly _focus: () => void,
		@IKeybindingService private readonly _keybindingService: IKeybindingService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService private readonly _commandService: ICommandService,
	) { }

	text(container: HTMLElement, store: DisposableStore, commandId: string, label: string, run?: () => void, primary = false): void {
		const button = append(container, $<HTMLButtonElement>('button.text'));
		button.classList.toggle('primary', primary);
		button.textContent = label;
		this._setUp(button, store, commandId, label, run);
	}

	icon(container: HTMLElement, store: DisposableStore, commandId: string, icon: ThemeIcon, label: string): void {
		const button = append(container, $<HTMLButtonElement>('button.icon'));
		button.setAttribute('aria-label', label);
		button.append(renderIcon(icon));
		this._setUp(button, store, commandId, label);
	}

	/** A button that is not there as a command as well. */
	iconFor(container: HTMLElement, store: DisposableStore, icon: ThemeIcon, label: string, run: () => void): void {
		const button = append(container, $<HTMLButtonElement>('button.icon'));
		button.setAttribute('aria-label', label);
		button.append(renderIcon(icon));
		this._setUp(button, store, undefined, label, run);
	}

	private _setUp(button: HTMLButtonElement, store: DisposableStore, commandId: string | undefined, label: string, run?: () => void): void {
		button.type = 'button';
		store.add(this._hoverService.setupDelayedHover(button, () => ({ content: commandId ? this._keybindingService.appendKeybinding(label, commandId) : label })));
		store.add(addDisposableListener(button, EventType.MOUSE_DOWN, event => event.preventDefault()));
		store.add(addDisposableListener(button, EventType.CLICK, event => {
			event.stopPropagation();
			if (run) {
				run();
			} else if (commandId) {
				this._focus();
				this._commandService.executeCommand(commandId);
			}
		}));
	}
}

/** What the bar has to know about the editor it is in. */
export interface IAiReviewBarHost {
	/** How many changes wait here. */
	hunks(reader: IReader): number;
	/** The one at the cursor, from 0, and -1 when there is none. */
	current(reader: IReader): number;
	focus(): void;
	onDidChangeSize(): void;
}

/** The bar at the bottom of an editor: goes through the changes and files, and decides about the whole file. */
export class AiReviewBar extends Disposable {

	readonly domNode = $('.ai-review-bar', { role: 'toolbar', 'aria-label': localize('bar', "AI Changes") });

	constructor(
		resource: URI,
		host: IAiReviewBarHost,
		@IAiReviewService reviewService: IAiReviewService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const buttons = instantiationService.createInstance(ReviewButtons, () => host.focus());
		this._register(autorun(reader => {
			this.domNode.replaceChildren();
			const files = reviewService.pendingFiles.read(reader);
			const hunks = host.hunks(reader);
			const fileIndex = files.findIndex(file => isEqual(file.uri, resource));

			if (fileIndex < 0) {
				append(this.domNode, $('span.label')).textContent = localize('fileDone', "Nothing left in this file");
				buttons.text(this.domNode, reader.store, AiReviewCommandId.NextFile, files.length === 1 ? localize('nextFileOne', "Next File (1 Left)") : localize('nextFile', "Next File ({0} Left)", files.length), undefined, true);
				host.onDidChangeSize();
				return;
			}

			const { isDeleted } = files[fileIndex];
			if (hunks) {
				buttons.icon(this.domNode, reader.store, AiReviewCommandId.PreviousHunk, Codicon.arrowUp, localize('previousChange', "Previous Change"));
				const label = append(this.domNode, $('span.label.count'));
				reader.store.add(autorun(reader => {
					const current = host.current(reader);
					label.textContent = current >= 0
						? localize('changeOf', "{0} of {1}", current + 1, hunks)
						: hunks === 1 ? localize('oneChange', "1 change") : localize('changes', "{0} changes", hunks);
					host.onDidChangeSize();
				}));
				buttons.icon(this.domNode, reader.store, AiReviewCommandId.NextHunk, Codicon.arrowDown, localize('nextChange', "Next Change"));
				append(this.domNode, $('span.separator'));
			}
			buttons.text(this.domNode, reader.store, AiReviewCommandId.AcceptFile, isDeleted ? localize('acceptDeletion', "Accept Deletion") : localize('acceptFile', "Accept File"), undefined, true);
			buttons.text(this.domNode, reader.store, AiReviewCommandId.RejectFile, isDeleted ? localize('restoreFile', "Restore File") : localize('rejectFile', "Reject File"));
			if (files.length > 1) {
				append(this.domNode, $('span.separator'));
				buttons.icon(this.domNode, reader.store, AiReviewCommandId.PreviousFile, Codicon.chevronLeft, localize('previousFile', "Previous File"));
				append(this.domNode, $('span.label.count')).textContent = localize('fileOf', "File {0} of {1}", fileIndex + 1, files.length);
				buttons.icon(this.domNode, reader.store, AiReviewCommandId.NextFile, Codicon.chevronRight, localize('nextFileTip', "Next File"));
			}
			host.onDidChangeSize();
		}));
	}
}
