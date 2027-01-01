/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/aiInlinePrompt.css';
import { $, addDisposableListener, append, EventType, reset } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { DeferredPromise } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { Disposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { getCodeEditor, ICodeEditor, IOverlayWidget } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { IEditorContribution, IEditorDecorationsCollection, ScrollType } from '../../../../editor/common/editorCommon.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';

// The box in the editor in which the user says how the AI should change some lines. It opens above
// the lines, stays while the extension waits for the model, and shows what went wrong.

interface IModelChoice {
	readonly id: string;
	readonly label: string;
}

interface IAiInlinePromptAnswer {
	/** What the user asks for. */
	readonly value: string;
	/** The id of the model. */
	readonly model: string;
}

interface IAiInlinePromptOptions {
	/** The lines to change. */
	readonly range: IRange;
	/** The model that is asked. */
	readonly model: IModelChoice;
	/** Lets the user choose another model. Returns the choice, or undefined when they keep the one there is. */
	readonly selectModelCommand: string;
	readonly value?: string;
	readonly error?: string;
}

const targetDecoration = ModelDecorationOptions.register({
	description: 'ai-inline-prompt-target',
	isWholeLine: true,
	className: 'ai-inline-prompt-target',
});

class AiInlinePrompt extends Disposable {

	private static _lastId = 0;

	private readonly _domNode = $('.ai-inline-prompt');
	private readonly _input = append(this._domNode, $<HTMLTextAreaElement>('textarea'));
	private readonly _message = append(this._domNode, $('.message'));
	private readonly _submit: HTMLButtonElement;
	private readonly _modelButton: HTMLButtonElement;
	private _model: IModelChoice;
	private _selection: Promise<void> | undefined;
	private readonly _answer = new DeferredPromise<IAiInlinePromptAnswer | undefined>();
	/** Resolves with what the user asks for, or undefined when the box was closed. */
	readonly answer = this._answer.p;

	private _isBusy = false;
	private _zoneId: string | undefined;
	private _zoneHeight = 0;
	private _zoneTop = 0;
	private readonly _widget: IOverlayWidget;
	private readonly _target: IEditorDecorationsCollection;

	constructor(
		private readonly _editor: ICodeEditor,
		private readonly _options: IAiInlinePromptOptions,
		/** Closes the box. */
		private readonly _close: () => void,
		private readonly _onCancelWork: () => void,
		@ICommandService private readonly _commandService: ICommandService,
		@IHoverService hoverService: IHoverService,
	) {
		super();
		this._domNode.setAttribute('role', 'dialog');
		this._domNode.setAttribute('aria-label', localize('label', "Edit with AI"));
		this._input.rows = 1;
		this._input.placeholder = localize('placeholder', "What should change?");
		this._input.setAttribute('aria-label', this._input.placeholder);
		this._input.value = _options.value ?? '';

		const footer = append(this._domNode, $('.footer'));
		this._model = _options.model;
		this._modelButton = this._button(append(footer, $('.model')), '', () => this._selection = this._selectModel());
		this._register(hoverService.setupDelayedHover(this._modelButton, { content: localize('selectModel', "Choose the model for inline edits and commit messages") }));
		this._showModel();
		this._button(footer, localize('cancel', "Cancel"), () => this.cancel());
		this._submit = this._button(footer, localize('edit', "Edit"), () => this._accept());
		this._submit.classList.add('primary');
		this._setMessage(_options.error, !!_options.error);

		const { startLineNumber, endLineNumber } = _options.range;
		const target = this._target = this._editor.createDecorationsCollection([{ range: new Range(startLineNumber, 1, endLineNumber, 1), options: targetDecoration }]);
		this._register(toDisposable(() => target.clear()));

		const id = `aiInlinePrompt.${++AiInlinePrompt._lastId}`;
		this._widget = {
			getId: () => id,
			getDomNode: () => this._domNode,
			getPosition: () => ({ preference: { top: this._zoneTop, left: this._editor.getLayoutInfo().contentLeft } }),
		};
		this._editor.addOverlayWidget(this._widget);
		this._register(toDisposable(() => this._editor.removeOverlayWidget(this._widget)));
		this._register(this._editor.onDidLayoutChange(() => this._layout()));
		this._register(this._editor.onDidChangeModel(() => this.cancel()));
		this._register(addDisposableListener(this._input, EventType.INPUT, () => this._layout()));
		this._register(addDisposableListener(this._domNode, EventType.KEY_DOWN, event => this._onKeyDown(event)));
		// After the listeners: an editor that is as high as its content has another layout without it.
		this._register(toDisposable(() => this._removeZone()));
		this._layout();
		this._editor.revealLineInCenterIfOutsideViewport(startLineNumber, ScrollType.Smooth);
		this._input.focus();
		this._input.select();
	}

	override dispose(): void {
		const hadFocus = this._domNode.contains(this._domNode.ownerDocument.activeElement);
		super.dispose();
		this._answer.complete(undefined);
		if (hadFocus) {
			this._editor.focus();
		}
	}

	cancel(): void {
		if (this._isBusy) {
			this._onCancelWork();
		}
		this._close();
	}

	private async _accept(): Promise<void> {
		const value = this._input.value.trim();
		if (!value || this._isBusy) {
			return;
		}
		this._isBusy = true;
		this._input.readOnly = true;
		this._submit.disabled = true;
		this._modelButton.disabled = true;
		this._domNode.classList.add('busy');
		this._setMessage(localize('working', "Editing…"), false);
		this._layout();
		// Over a slow connection the model that was just picked may still be on its way.
		await Promise.allSettled([this._selection]);
		if (!this._store.isDisposed) {
			this._answer.complete({ value, model: this._model.id });
		}
	}

	private async _selectModel(): Promise<void> {
		const chosen = await this._commandService.executeCommand<IModelChoice>(this._options.selectModelCommand);
		if (this._store.isDisposed) {
			return;
		}
		if (chosen) {
			this._model = chosen;
			this._showModel();
		}
		this._input.focus();
	}

	private _showModel(): void {
		reset(this._modelButton, $('span.label', undefined, this._model.label), renderIcon(Codicon.chevronDown));
		this._modelButton.setAttribute('aria-label', localize('model', "Model: {0}", this._model.label));
	}

	private _onKeyDown(event: KeyboardEvent): void {
		if (event.isComposing) {
			return;
		}
		const key = new StandardKeyboardEvent(event);
		if (key.equals(KeyCode.Escape)) {
			this.cancel();
		} else if (key.equals(KeyCode.Enter) && event.target === this._input) {
			this._accept();
		} else {
			// What is typed here is not for the editor. Shortcuts such as the one for going to a file work from here, too.
			if (!key.ctrlKey && !key.metaKey && !key.altKey) {
				event.stopPropagation();
			}
			return;
		}
		event.preventDefault();
		event.stopPropagation();
	}

	private _button(container: HTMLElement, label: string, run: () => void): HTMLButtonElement {
		const button = append(container, $<HTMLButtonElement>('button'));
		button.type = 'button';
		button.textContent = label;
		this._register(addDisposableListener(button, EventType.CLICK, run));
		return button;
	}

	private _setMessage(text: string | undefined, isError: boolean): void {
		this._message.textContent = text ?? '';
		this._message.classList.toggle('error', isError);
		this._message.hidden = !text;
		this._message.setAttribute('role', isError ? 'alert' : 'status');
	}

	/** Makes room for the box above the lines and puts it there. */
	private _layout(): void {
		const { contentWidth, verticalScrollbarWidth } = this._editor.getLayoutInfo();
		this._domNode.style.width = `${Math.max(200, Math.min(640, contentWidth - verticalScrollbarWidth - 16))}px`;
		this._input.style.height = 'auto';
		this._input.style.height = `${Math.min(120, this._input.scrollHeight)}px`;
		const height = this._domNode.offsetHeight + 8;
		if (height !== this._zoneHeight || this._zoneId === undefined) {
			this._zoneHeight = height;
			// At once: an editor that is as high as its content calls this again in between.
			this._editor.changeViewZones(accessor => {
				if (this._zoneId !== undefined) {
					accessor.removeZone(this._zoneId);
				}
				this._zoneId = accessor.addZone({
					// The user can have added lines above since.
					afterLineNumber: (this._target.getRange(0) ?? this._options.range).startLineNumber - 1,
					heightInPx: height,
					domNode: $('div'),
					// Next to the lines, below anything else that is shown above them.
					ordinal: 50001,
					onDomNodeTop: top => {
						this._zoneTop = top + 4;
						this._editor.layoutOverlayWidget(this._widget);
					},
				});
			});
		}
		this._editor.layoutOverlayWidget(this._widget);
	}

	private _removeZone(): void {
		const id = this._zoneId;
		if (id !== undefined) {
			this._zoneId = undefined;
			this._editor.changeViewZones(accessor => accessor.removeZone(id));
		}
	}
}

class AiInlinePromptController extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.aiInlinePrompt';

	static get(editor: ICodeEditor): AiInlinePromptController | null {
		return editor.getContribution<AiInlinePromptController>(AiInlinePromptController.ID);
	}

	private readonly _prompt = this._register(new MutableDisposable<AiInlinePrompt>());
	private _work: DeferredPromise<void> | undefined;

	constructor(
		private readonly _editor: ICodeEditor,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
	}

	/** Opens the box, in place of one that is open. */
	open(options: IAiInlinePromptOptions): Promise<IAiInlinePromptAnswer | undefined> {
		this._work?.complete();
		const work = this._work = new DeferredPromise<void>();
		const prompt = this._instantiationService.createInstance(AiInlinePrompt, this._editor, options, () => {
			if (this._prompt.value === prompt) {
				this._prompt.clear();
			}
		}, () => work.complete());
		this._prompt.value = prompt;
		return prompt.answer;
	}

	/** Resolves when the user cancels the work the open box waits for. */
	cancelled(): Promise<void> {
		return this._work?.p ?? Promise.resolve();
	}

	close(): void {
		this._prompt.clear();
		// Lets go of who waits for a cancellation.
		this._work?.complete();
	}
}

registerEditorContribution(AiInlinePromptController.ID, AiInlinePromptController, EditorContributionInstantiation.Lazy);

/** The editor whose box is open. */
let current: AiInlinePromptController | undefined;

/** Asks the user what to change in the active editor. Resolves with undefined when they close the box. */
CommandsRegistry.registerCommand('_aiInlinePrompt.open', (accessor, options: IAiInlinePromptOptions) => {
	// The structure view and the algorithm view have code editors of their own.
	const editor = getCodeEditor(accessor.get(IEditorService).activeTextEditorControl) ?? accessor.get(ICodeEditorService).getFocusedCodeEditor();
	const controller = editor && AiInlinePromptController.get(editor);
	if (current !== controller) {
		current?.close();
	}
	current = controller ?? undefined;
	return controller?.open(options);
});
CommandsRegistry.registerCommand('_aiInlinePrompt.cancelled', () => current?.cancelled());
CommandsRegistry.registerCommand('_aiInlinePrompt.close', () => {
	current?.close();
	current = undefined;
});
