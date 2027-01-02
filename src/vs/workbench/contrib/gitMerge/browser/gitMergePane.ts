/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/gitMerge.css';
import '../../coreView/browser/media/coreView.css';
import { $, append, Dimension, getWindow, reset } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { hasKey } from '../../../../base/common/types.js';
import { URI } from '../../../../base/common/uri.js';
import { CodeEditorWidget } from '../../../../editor/browser/widget/codeEditor/codeEditorWidget.js';
import { DiffEditorWidget } from '../../../../editor/browser/widget/diffEditor/diffEditorWidget.js';
import { IEditorOptions } from '../../../../editor/common/config/editorOptions.js';
import { EndOfLinePreference, ITextModel } from '../../../../editor/common/model.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { addButton } from '../../coreView/browser/coreViewBlocks.js';
import { codeLineHeight } from '../../coreView/browser/coreViewToolbar.js';
import { gitMergeEditorId, IMergeBreak, IMergeConflict, IMergeContent, IMergeDraft, IMergedFile } from '../common/gitMerge.js';
import { GitMergeInput } from './gitMergeInput.js';
import { GitMergeModel } from './gitMergeModel.js';

const maxEditorHeight = 420;
const maxDiffHeight = 600;
/** Code this far outside of the visible part is there already. */
const overscan = '600px';

let modelCount = 0;

/** Code with the lines around it, of which only `text` is what this is about. */
interface ICode {
	readonly path: string;
	readonly before?: string;
	readonly text: string;
	readonly after?: string;
	readonly line?: number;
	readonly kind: 'mine' | 'remote' | 'result' | 'removed';
}

/** What a card needs of its pane. */
interface IHost {
	readonly overflowNode: HTMLElement;
	/** Calls `run` once `node` is near the visible part. */
	whenNear(node: HTMLElement, run: () => void): void;
}

function editorOptions(configurationService: ITextResourceConfigurationService, overflowNode: HTMLElement): IEditorOptions & { overflowWidgetsDomNode: HTMLElement } {
	return {
		...configurationService.getValue<IEditorOptions>(undefined, 'editor'),
		automaticLayout: true,
		fixedOverflowWidgets: true,
		folding: false,
		glyphMargin: false,
		lineDecorationsWidth: 10,
		lineNumbersMinChars: 3,
		minimap: { enabled: false },
		overviewRulerLanes: 0,
		overflowWidgetsDomNode: overflowNode,
		padding: { top: 4, bottom: 4 },
		renderLineHighlight: 'none',
		rulers: [],
		scrollBeyondLastLine: false,
		scrollbar: { alwaysConsumeMouseWheel: false, verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
		stickyScroll: { enabled: false },
		wordWrap: 'off',
	};
}

/** A piece of code in an editor, which is only made when it comes near the visible part. */
class CodeBox extends Disposable {

	readonly domNode = $('.git-merge-code');
	private _editor: CodeEditorWidget | undefined;
	private readonly _model = this._register(new MutableDisposable<ITextModel>());
	private _shown = '';
	/** Gets what the user writes. Undefined while the code cannot be changed. */
	private _onEdit: ((text: string) => void) | undefined;
	private readonly _editListener = this._register(new MutableDisposable());

	constructor(
		parent: HTMLElement,
		private _code: ICode,
		label: string,
		host: IHost,
		@IInstantiationService instantiationService: IInstantiationService,
		@IModelService private readonly _modelService: IModelService,
		@ILanguageService private readonly _languageService: ILanguageService,
		@ITextResourceConfigurationService configurationService: ITextResourceConfigurationService,
	) {
		super();
		parent.append(this.domNode);
		this.domNode.classList.add(_code.kind);
		const lines = [_code.before, _code.text, _code.after].join('').split('\n').length;
		this.domNode.style.height = `${Math.min(maxEditorHeight, lines * codeLineHeight(configurationService) + 8)}px`;
		host.whenNear(this.domNode, () => {
			if (this._store.isDisposed) {
				return;
			}
			const editor = this._editor = this._register(instantiationService.createInstance(CodeEditorWidget, this.domNode, { ...editorOptions(configurationService, host.overflowNode), readOnly: true, domReadOnly: true, ariaLabel: label }, {}));
			this._register(editor.onDidContentSizeChange(({ contentHeight }) => this.domNode.style.height = `${Math.min(maxEditorHeight, contentHeight)}px`));
			this._show();
			if (this._onEdit) {
				this._startEdit();
			}
		});
	}

	show(code: ICode): void {
		this._code = code;
		this._show();
	}

	private _show(): void {
		const { path, before = '', text, after = '', line = 1, kind } = this._code;
		const shown = JSON.stringify(this._code);
		if (!this._editor || shown === this._shown) {
			return;
		}
		this._shown = shown;
		const resource = URI.from({ scheme: 'git-merge-code', path: `/${path}`, query: String(++modelCount) });
		const own = text && after && !text.endsWith('\n') ? `${text}\n` : text;
		// The line after the last break is none.
		const model = this._modelService.createModel(`${before}${own}${after}`.replace(/\r?\n$/, ''), this._languageService.createByFilepathOrFirstLine(resource), resource);
		const first = before.split('\n').length;
		const count = own ? own.replace(/\n$/, '').split('\n').length : 0;
		this._editor.setModel(model);
		this._model.value = model;
		this._editor.updateOptions({ lineNumbers: number => String(number - first + line) });
		this._editor.createDecorationsCollection([
			...(count ? [{ range: { startLineNumber: first, startColumn: 1, endLineNumber: first + count - 1, endColumn: 1 }, options: { description: 'git-merge', isWholeLine: true, className: `git-merge-line ${kind}` } }] : []),
			...[[1, first - 1], [first + count, model.getLineCount()]].filter(([from, to]) => from <= to && (before || after)).map(([from, to]) => ({
				range: { startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: model.getLineMaxColumn(to) }, options: { description: 'git-merge-context', inlineClassName: 'git-merge-context' },
			})),
		]);
	}

	/** Lets the user change the code, without the lines around it. */
	edit(text: string, onEdit: (text: string) => void): void {
		this._onEdit = onEdit;
		this.show({ ...this._code, text, before: undefined, after: undefined });
		this._startEdit();
	}

	private _startEdit(): void {
		this._editor?.updateOptions({ readOnly: false, domReadOnly: false });
		this._editListener.value = this._editor?.onDidChangeModelContent(() => this._onEdit?.(this._text));
		this._editor?.focus();
	}

	private get _text(): string {
		return this._model.value?.getValue(EndOfLinePreference.LF) ?? this._code.text;
	}

	/** Returns what the user made of the code. */
	endEdit(): string {
		this._onEdit = undefined;
		this._editListener.clear();
		this._editor?.updateOptions({ readOnly: true, domReadOnly: true });
		return this._text;
	}

	override dispose(): void {
		this._editor?.setModel(null);
		super.dispose();
		this.domNode.remove();
	}
}

/** What conflicts and findings of the AI have in common: a text, code, and buttons to decide. */
abstract class Card extends Disposable {

	readonly domNode = $('.git-merge-card', { role: 'group' });
	protected readonly _problem: HTMLElement;
	protected readonly _result: HTMLElement;
	protected readonly _resultText: HTMLElement;
	protected readonly _buttons: HTMLElement;
	protected readonly _state: HTMLElement;
	protected readonly _buttonStore = this._register(new DisposableStore());
	protected _isEditing = false;

	constructor(
		tag: string, kind: string, title: string,
		protected readonly _host: IHost,
		protected readonly _model: GitMergeModel,
		protected readonly _hoverService: IHoverService,
		protected readonly _quickInputService: IQuickInputService,
		protected readonly _notificationService: INotificationService,
	) {
		super();
		this.domNode.setAttribute('aria-label', `${tag}: ${title}`);
		const head = append(this.domNode, $('.git-merge-card-head'));
		append(head, $(`span.git-merge-tag.${kind}`)).textContent = tag;
		append(head, $('span.title')).textContent = title;
		this._state = append(head, $('span.state'));
		this._problem = append(this.domNode, $('.git-merge-problem'));
		const resultHead = append(this.domNode, $('.git-merge-label.result'));
		append(resultHead, $('strong')).textContent = '';
		this._resultText = append(resultHead, $('span'));
		this._result = append(this.domNode, $('.git-merge-result'));
		this._buttons = append(this.domNode, $('.git-merge-buttons'));
	}

	override dispose(): void {
		this.domNode.remove();
		super.dispose();
	}

	protected _setResultLabel(label: string, text: string): void {
		this._result.previousElementSibling!.firstElementChild!.textContent = label;
		this._resultText.textContent = text;
	}

	protected _setState(label: string | undefined): void {
		reset(this._state);
		if (label) {
			this._state.append(renderIcon(Codicon.check));
			append(this._state, $('span')).textContent = label;
		}
		this.domNode.classList.toggle('decided', !!label);
	}

	protected _button(label: string, isPressed: boolean | undefined, isPrimary: boolean, run: () => void, tip?: string): HTMLButtonElement {
		const button = addButton(this._buttons, `text${isPrimary ? '.primary' : ''}`, label, tip, run, this._buttonStore, this._hoverService);
		if (isPressed !== undefined) {
			button.setAttribute('aria-pressed', String(isPressed));
		}
		return button;
	}

	/** Lets the user change the code in `box`, starting with `draft`. */
	protected _startEdit(id: string, box: CodeBox, draft: IMergeDraft, use: (text: string) => void): void {
		this._isEditing = true;
		this._buttonStore.clear();
		reset(this._buttons);
		this._button(localize('useThis', "Use This"), undefined, true, () => {
			this._isEditing = false;
			use(box.endEdit());
		});
		this._button(localize('cancelEdit', "Cancel"), undefined, false, () => {
			this._isEditing = false;
			box.endEdit();
			this._model.setDraft(id, undefined);
		});
		box.edit(draft.text, text => draft.text = text);
	}

	protected _addAskButton(id: string): void {
		const isAsked = this._model.asked.get().has(id);
		const button = this._button(isAsked ? localize('asking', "Asking…") : localize('askAgain', "Ask AI Again…"), undefined, false, async () => {
			const note = await this._quickInputService.input({ title: localize('askAgainTitle', "Ask AI Again"), placeHolder: localize('askAgainNote', "What should be different?"), ignoreFocusLost: true });
			if (note !== undefined) {
				const problem = await this._model.askAgain(id, note);
				if (problem) {
					this._notificationService.error(problem);
				}
			}
		});
		button.disabled = isAsked;
	}
}

class ConflictCard extends Card {

	private _box: CodeBox | undefined;

	constructor(
		private _conflict: IMergeConflict,
		host: IHost,
		model: GitMergeModel,
		@IHoverService hoverService: IHoverService,
		@IQuickInputService quickInputService: IQuickInputService,
		@INotificationService notificationService: INotificationService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super(localize('conflict', "Conflict"), 'conflict', _conflict.part ? localize('titleAt', "{0}, line {1}", _conflict.file.path, _conflict.part.line) : _conflict.file.path, host, model, hoverService, quickInputService, notificationService);
		const { part, file: { path } } = _conflict;
		if (part) {
			const sides = append(this.domNode, $('.git-merge-sides'));
			this._problem.after(sides);
			for (const kind of ['mine', 'remote'] as const) {
				const label = kind === 'mine' ? localize('mine', "Your code") : localize('remote', "Remote code");
				const side = append(sides, $('.git-merge-side'));
				append(side, $(`.git-merge-label.${kind}`)).textContent = part[kind] ? label : localize('sideDeleted', "{0}: these lines were deleted", label);
				this._register(_instantiationService.createInstance(CodeBox, side, { path, kind, text: part[kind], before: part.before, after: part.after, line: part.line }, label, host));
			}
		}
		this.update(_conflict);
	}

	update(conflict: IMergeConflict): void {
		this._conflict = conflict;
		if (this._isEditing) {
			return;
		}
		const { id, file, part, proposal, decision, draft } = conflict;
		const isWorking = this._model.ai.get().type === 'working';
		this._problem.textContent = proposal?.explanation ?? (part ? localize('sameLines', "Both sides changed the same lines.")
			: !file.hasMine ? localize('deletedHere', "You deleted this file, and the remote changed it.")
				: !file.hasRemote ? localize('deletedThere', "You changed this file, and the remote deleted it.")
					: localize('wholeFile', "Both sides changed this file, and it cannot be merged as text."));

		const shown = decision?.content ?? proposal?.content;
		const choices = {
			proposal: localize('acceptedProposal', "AI proposal accepted"), edited: localize('ownVersion', "Your own version"),
			mine: file.hasMine ? localize('onlyMine', "Only yours") : localize('staysDeleted', "Stays deleted"),
			remote: file.hasRemote ? localize('onlyRemote', "Only remote") : localize('getsDeleted', "Is deleted"),
		};
		this._setState(decision && choices[decision.choice]);
		this._setResultLabel(
			!shown ? isWorking ? localize('aiWorks', "The AI is working on a proposal…") : '' : decision && decision.choice !== 'proposal' ? localize('result', "Result") : localize('proposal', "AI proposal"),
			proposal && (!decision || decision.choice === 'proposal') ? proposal.reason : '');
		if (part && draft) {
			this._setState(undefined);
			this._setResultLabel(localize('editing', "Your own version"), '');
			this._startEdit(id, this._showResult(draft.text), draft, text => this._model.decide(id, 'edited', text));
			return;
		}
		if (part && shown) {
			this._showResult(this._textOf(shown));
		} else {
			this._box?.dispose();
			this._box = undefined;
			if (shown && hasKey(shown, { side: true })) {
				this._resultText.textContent = [choices[shown.side], decision ? '' : proposal?.reason].filter(text => text).join('. ');
			}
		}

		this._buttonStore.clear();
		reset(this._buttons);
		if (proposal) {
			this._button(localize('accept', "Accept"), decision && decision.choice === 'proposal', !decision, () => this._model.decide(id, 'proposal'));
		}
		this._button(file.hasMine ? localize('takeMine', "Only Mine") : localize('keepDeleted', "Keep Deleted"), decision && decision.choice === 'mine', false, () => this._model.decide(id, 'mine'));
		this._button(file.hasRemote ? localize('takeRemote', "Only Remote") : localize('delete', "Delete"), decision && decision.choice === 'remote', false, () => this._model.decide(id, 'remote'));
		if (part) {
			this._button(localize('edit', "Edit"), undefined, false, () => this._model.setDraft(id, { text: shown ? this._textOf(shown) : part.mine + part.remote }));
		}
		this._addAskButton(id);
	}

	private _textOf(content: IMergeContent): string {
		return hasKey(content, { text: true }) ? content.text : this._conflict.part![content.side];
	}

	private _showResult(text: string): CodeBox {
		const { part, file: { path } } = this._conflict;
		const code: ICode = { path, kind: 'result', text, before: part!.before, after: part!.after, line: part!.line };
		if (this._box) {
			this._box.show(code);
		} else {
			this._box = this._register(this._instantiationService.createInstance(CodeBox, this._result, code, localize('mergedCode', "Merged code"), this._host));
		}
		return this._box;
	}
}

class BreakCard extends Card {

	private readonly _box: CodeBox;

	constructor(
		found: IMergeBreak,
		host: IHost,
		model: GitMergeModel,
		@IHoverService hoverService: IHoverService,
		@IQuickInputService quickInputService: IQuickInputService,
		@INotificationService notificationService: INotificationService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super(localize('foundByAi', "Found by AI"), 'found', localize('titleAt', "{0}, line {1}", found.path, found.line), host, model, hoverService, quickInputService, notificationService);
		const { path, line, find, replace } = found;
		this._problem.textContent = found.problem;
		this._register(instantiationService.createInstance(CodeBox, this._result, { path, line, text: find, kind: 'removed' }, localize('codeBefore', "Code before"), host));
		this._box = this._register(instantiationService.createInstance(CodeBox, this._result, { path, line, text: replace, kind: 'result' }, localize('codeAfter', "Code after"), host));
		this.update(found);
	}

	update(found: IMergeBreak): void {
		if (this._isEditing) {
			return;
		}
		const { id, path, line, find, replace, reason, decision, draft } = found;
		this._setState(decision && { proposal: localize('acceptedProposal', "AI proposal accepted"), edited: localize('ownVersion', "Your own version"), keep: localize('staysAsIs', "Stays as it is") }[decision.choice]);
		this._setResultLabel(decision?.choice === 'edited' ? localize('result', "Result") : localize('proposal', "AI proposal"), decision?.choice === 'edited' ? '' : reason);
		this._result.classList.toggle('kept', decision?.choice === 'keep');
		const text = decision?.choice === 'edited' ? decision.text : replace;
		this._box.show({ path, line, text, kind: 'result' });
		if (draft) {
			this._setState(undefined);
			this._startEdit(id, this._box, draft, text => this._model.decideBreak(id, 'edited', find.endsWith('\n') && text && !text.endsWith('\n') ? `${text}\n` : text));
			return;
		}
		this._buttonStore.clear();
		reset(this._buttons);
		this._button(localize('accept', "Accept"), decision && decision.choice === 'proposal', !decision, () => this._model.decideBreak(id, 'proposal'));
		this._button(localize('leave', "Leave as Is"), decision && decision.choice === 'keep', false, () => this._model.decideBreak(id, 'keep'));
		this._button(localize('edit', "Edit"), undefined, false, () => this._model.setDraft(id, { text }));
	}
}

/** A file that is merged without a question: its name, and the changes when it is opened. */
class MergedRow extends Disposable {

	readonly domNode = $('.git-merge-file');
	private readonly _diff = this._register(new MutableDisposable<DisposableStore>());

	constructor(
		private readonly _file: IMergedFile,
		private readonly _host: IHost,
		private readonly _model: GitMergeModel,
		@IHoverService hoverService: IHoverService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IModelService private readonly _modelService: IModelService,
		@ILanguageService private readonly _languageService: ILanguageService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
	) {
		super();
		const { path, change, isMixed } = _file;
		const button = addButton(this.domNode, 'git-merge-file-head', path, undefined, () => {
			const isOpen = !this._diff.value;
			button.setAttribute('aria-expanded', String(isOpen));
			button.firstElementChild!.replaceWith(renderIcon(isOpen ? Codicon.chevronDown : Codicon.chevronRight));
			if (isOpen) {
				this._open();
			} else {
				this._diff.clear();
			}
		}, this._store, hoverService);
		button.prepend(renderIcon(Codicon.chevronRight));
		button.setAttribute('aria-expanded', 'false');
		append(button, $('span.note')).textContent = isMixed ? localize('bothChanged', "changed on both sides")
			: change === 'added' ? localize('added', "new") : change === 'deleted' ? localize('deleted', "deleted") : localize('changed', "changed");
	}

	private async _open(): Promise<void> {
		const store = this._diff.value = new DisposableStore();
		const node = append(this.domNode, $('.git-merge-diff'));
		store.add({ dispose: () => node.remove() });
		const texts = await this._model.textsOf(this._file.before, this._file.after).catch(() => [undefined, undefined] as const);
		if (store.isDisposed) {
			return;
		}
		if (texts[0] === undefined || texts[1] === undefined) {
			node.textContent = localize('noText', "This file cannot be shown as text.");
			return;
		}
		const [original, modified] = texts.map(text => {
			const resource = URI.from({ scheme: 'git-merge-code', path: `/${this._file.path}`, query: String(++modelCount) });
			return this._modelService.createModel(text!, this._languageService.createByFilepathOrFirstLine(resource), resource);
		});
		const editor = this._instantiationService.createInstance(DiffEditorWidget, node, {
			...editorOptions(this._configurationService, this._host.overflowNode),
			readOnly: true, originalEditable: false, hideUnchangedRegions: { enabled: true }, renderOverviewRuler: false, useInlineViewWhenSpaceIsLimited: true,
		}, {});
		const layout = () => node.style.height = `${Math.min(maxDiffHeight, Math.max(editor.getOriginalEditor().getContentHeight(), editor.getModifiedEditor().getContentHeight()))}px`;
		store.add(editor.getOriginalEditor().onDidContentSizeChange(layout));
		store.add(editor.getModifiedEditor().onDidContentSizeChange(layout));
		editor.setModel({ original, modified });
		store.add({
			dispose: () => {
				editor.setModel(null);
				editor.dispose();
				original.dispose();
				modified.dispose();
			}
		});
	}
}

export class GitMergePane extends EditorPane {

	static readonly ID = gitMergeEditorId;

	private _root!: HTMLElement;
	private _scroller!: HTMLElement;
	private _summary!: HTMLElement;
	private _cards!: HTMLElement;
	private _merged!: HTMLElement;
	private _bar!: HTMLElement;
	private _overflow!: HTMLElement;
	private readonly _data = this._register(new MutableDisposable<DisposableStore>());

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IHoverService private readonly _hoverService: IHoverService,
	) {
		super(GitMergePane.ID, group, telemetryService, themeService, storageService);
	}

	protected createEditor(parent: HTMLElement): void {
		this._root = append(parent, $('.core-view.git-merge', { tabindex: '-1', role: 'region', 'aria-label': localize('compareAndMerge', "Compare and Merge") }));
		this._scroller = append(this._root, $('.git-merge-scroller'));
		this._summary = append(this._scroller, $('.git-merge-summary', { 'aria-live': 'polite' }));
		this._cards = append(this._scroller, $('.git-merge-cards'));
		this._merged = append(this._scroller, $('.git-merge-merged'));
		this._bar = append(this._root, $('.git-merge-bar'));
		this._overflow = append(this._root, $('.git-merge-overflow.monaco-editor'));
	}

	override async setInput(input: GitMergeInput, options: undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (token.isCancellationRequested) {
			return;
		}
		const store = this._data.value = new DisposableStore();
		const { model } = input;
		store.add(autorun(reader => {
			model.session.read(reader);
			this._fill(model, reader.store);
		}));
		store.add(autorun(reader => {
			const ai = model.ai.read(reader);
			const summary = model.summary.read(reader);
			this._renderSummary(model, ai, summary, reader.store);
		}));
		store.add(autorun(reader => {
			this._renderBar(model, input, reader.store.add(new DisposableStore()), {
				state: model.state.read(reader), conflicts: model.conflicts.read(reader), breaks: model.breaks.read(reader),
			});
		}));
	}

	override clearInput(): void {
		this._data.clear();
		super.clearInput();
	}

	override focus(): void {
		super.focus();
		this._root.focus();
	}

	override layout({ width, height }: Dimension): void {
		this._root.style.width = `${width}px`;
		this._root.style.height = `${height}px`;
	}

	private _fill(model: GitMergeModel, store: DisposableStore): void {
		reset(this._cards);
		reset(this._merged);
		const waiting = new Map<Element, () => void>();
		const observer = new (getWindow(this._root).IntersectionObserver)(entries => {
			for (const { target, isIntersecting } of entries) {
				if (isIntersecting) {
					observer.unobserve(target);
					waiting.get(target)?.();
					waiting.delete(target);
				}
			}
		}, { root: this._scroller, rootMargin: overscan });
		store.add({ dispose: () => observer.disconnect() });
		const host: IHost = {
			overflowNode: this._overflow,
			whenNear: (node, run) => {
				waiting.set(node, run);
				observer.observe(node);
			},
		};

		const cards = store.add(new DisposableMap<string, ConflictCard | BreakCard>());
		store.add(autorun(reader => {
			model.ai.read(reader);
			model.asked.read(reader);
			const shown = new Set([...model.conflicts.read(reader), ...model.breaks.read(reader)].map(({ id }) => id));
			for (const id of [...cards.keys()].filter(id => !shown.has(id))) {
				cards.deleteAndDispose(id);
			}
			for (const conflict of model.conflicts.read(reader)) {
				const card = cards.get(conflict.id);
				if (card instanceof ConflictCard) {
					card.update(conflict);
				} else {
					const added = this._instantiationService.createInstance(ConflictCard, conflict, host, model);
					cards.set(conflict.id, added);
					this._cards.append(added.domNode);
				}
			}
			for (const found of model.breaks.read(reader)) {
				const card = cards.get(found.id);
				if (card instanceof BreakCard) {
					card.update(found);
				} else {
					const added = this._instantiationService.createInstance(BreakCard, found, host, model);
					cards.set(found.id, added);
					this._cards.append(added.domNode);
				}
			}
		}));

		const { merged } = model.session.get();
		if (merged.length) {
			const list = $('.git-merge-files');
			const head = addButton(this._merged, 'git-merge-merged-head', merged.length === 1 ? localize('oneMerged', "1 file is merged without a conflict") : localize('merged', "{0} files are merged without a conflict", merged.length), undefined, () => {
				const isOpen = !list.isConnected;
				head.setAttribute('aria-expanded', String(isOpen));
				head.firstElementChild!.replaceWith(renderIcon(isOpen ? Codicon.chevronDown : Codicon.chevronRight));
				if (!isOpen) {
					list.remove();
					return;
				}
				this._merged.append(list);
				if (!list.hasChildNodes()) {
					list.append(...merged.map(file => store.add(this._instantiationService.createInstance(MergedRow, file, host, model)).domNode));
				}
			}, store, this._hoverService);
			head.prepend(renderIcon(Codicon.chevronRight));
			head.setAttribute('aria-expanded', 'false');
		}
	}

	private _renderSummary(model: GitMergeModel, ai: ReturnType<GitMergeModel['ai']['get']>, summary: ReturnType<GitMergeModel['summary']['get']>, store: DisposableStore): void {
		reset(this._summary);
		const head = append(this._summary, $('.git-merge-summary-head'));
		append(head, $('strong')).textContent = localize('aiSummary', "AI summary");
		if (ai.type === 'working') {
			head.append(renderIcon(Codicon.loading));
			head.lastElementChild!.classList.add('codicon-modifier-spin');
			append(head, $('span.note')).textContent = localize('comparing', "The AI compares both sides. You can already decide yourself.");
		} else if (ai.type === 'failed') {
			append(this._summary, $('.git-merge-failed')).textContent = localize('aiFailed', "The AI could not help: {0} You can still decide everything yourself.", /[.!?]$/.test(ai.message) ? ai.message : `${ai.message}.`);
			addButton(head, 'text', localize('tryAgain', "Try Again"), undefined, () => model.askAi(), store, this._hoverService);
		}
		if (summary) {
			for (const [kind, label, text] of [['mine', localize('yours', "Yours"), summary.mine], ['remote', localize('remoteSide', "Remote"), summary.remote], ['result', localize('together', "Together"), summary.judgement]]) {
				const row = append(this._summary, $('.git-merge-summary-row'));
				append(row, $(`span.git-merge-label.${kind}`)).textContent = label;
				append(row, $('span.text')).textContent = text;
			}
		}
	}

	private _renderBar(model: GitMergeModel, input: GitMergeInput, store: DisposableStore, { state, conflicts, breaks }: { readonly state: ReturnType<GitMergeModel['state']['get']>; readonly conflicts: readonly IMergeConflict[]; readonly breaks: readonly IMergeBreak[] }): void {
		reset(this._bar);
		const text = append(this._bar, $('.git-merge-status', { role: 'status' }));
		const button = (label: string, isPrimary: boolean, run: () => void, tip?: string) => addButton(this._bar, `text${isPrimary ? '.primary' : ''}`, label, tip, run, store, this._hoverService);
		const close = () => this.group.closeEditor(input);
		const isOver = ['merged', 'continuing', 'continued', 'undone'].includes(state.type);
		this._scroller.classList.toggle('over', isOver);
		this._scroller.inert = state.type !== 'deciding';

		if (state.type === 'merged') {
			const { outcome: { commit, included, commitError }, problem } = state;
			const isRebase = model.session.get().kind === 'rebase';
			text.textContent = problem ?? [
				commitError ? localize('notCommitted', "The files are merged, but git did not make the merge commit: {0}", commitError.trim())
					: commit ? localize('mergedCommit', "Merged, with merge commit {0}.", commit.slice(0, 8)) : localize('mergedFiles', "Merged."),
				isRebase ? localize('rebaseGoesOn', "The rebase is not finished yet. Continue puts the rest of your commits on top.") : '',
				included.length ? localize('included', "Your uncommitted edits in {0} are part of the merge commit, because they are in the same lines.", included.join(', ')) : '',
			].filter(part => part).join(' ');
			text.classList.toggle('problem', !!problem || !!commitError);
			button(localize('undoMerge', "Undo Merge"), false, () => model.undo(), localize('undoTip', "Make your files and the branch what they were before the merge"));
			button(localize('close', "Close"), !isRebase, close);
			if (isRebase) {
				button(localize('continue', "Continue"), true, () => model.continueRebase(), localize('continueTip', "Commit what is merged and go on with the rebase, as git rebase --continue does"));
			}
			return;
		}
		if (state.type === 'continuing') {
			text.textContent = localize('continuing', "The rebase goes on…");
			text.classList.remove('problem');
			return;
		}
		if (state.type === 'continued') {
			text.textContent = state.isStopped ? localize('rebaseStopped', "Git stopped the rebase at a commit that you wanted to change. Commit when you are done, and the rebase goes on.") : localize('rebaseFinished', "The rebase is finished.");
			button(localize('close', "Close"), true, close);
			return;
		}
		if (state.type === 'undone') {
			text.textContent = localize('undone', "The merge is undone. Your files and the branch are what they were before.");
			button(localize('compareAgain', "Compare Again"), false, () => model.compareAgain());
			button(localize('close', "Close"), true, close);
			return;
		}
		const all = [...conflicts, ...breaks];
		// While the user writes an own version, the one from before is not what they want.
		const decided = all.filter(({ decision, draft }) => decision && !draft).length;
		const problem = state.type === 'deciding' ? state.problem : undefined;
		text.textContent = problem ?? (state.type === 'merging' ? localize('merging', "Merging…") : state.type === 'comparing' ? localize('comparingFiles', "Comparing…") : all.length ? localize('decided', "{0} of {1} decided", decided, all.length) : localize('noConflict', "There are no conflicts."));
		text.classList.toggle('problem', !!problem);
		if (state.type === 'deciding' && state.isChanged) {
			button(localize('compareAgain', "Compare Again"), true, () => model.compareAgain(), localize('compareAgainTip', "Compare the files as they are now. Decisions about conflicts that are still the same stay."));
		}
		button(localize('cancel', "Cancel"), false, close, localize('cancelTip', "Close without changing any file"));
		button(localize('acceptAll', "Accept All"), false, () => model.acceptAll(), localize('acceptAllTip', "Accept the proposals of the AI wherever you have not decided yet"))
			.disabled = state.type !== 'deciding' || !conflicts.some(({ decision, proposal, draft }) => !decision && !draft && proposal) && !breaks.some(({ decision, draft }) => !decision && !draft);
		button(localize('merge', "Merge"), !(state.type === 'deciding' && state.isChanged), () => model.merge(), localize('mergeTip', "Change your files to what you decided"))
			.disabled = state.type !== 'deciding' || decided < all.length || !!state.isChanged;
	}
}
