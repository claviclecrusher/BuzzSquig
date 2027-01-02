/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, addDisposableListener, append, EventType, isHTMLElement, reset } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter } from '../../../../base/common/event.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableMap, DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { IEditorOptions } from '../../../../editor/common/config/editorOptions.js';
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { ICursorSelectionChangedEvent } from '../../../../editor/common/cursorEvents.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { INotificationHandle, INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { lineAddDecoration, onDidChangeTokenColors, renderRemovedLines } from '../../aiReview/browser/aiReviewController.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { ctxInCoreView, ICoreMarksService } from '../common/coreView.js';
import { firstHiddenChange, shownRange, shownSelections } from '../common/shownCode.js';
import { IContainer } from '../common/structure.js';
import { fileName, ICoreMember, ICoreNode, StructureChange } from '../common/symbolMap.js';
import { ICoreNote, ICoreRegion } from './coreRegions.js';
import { CoreViewCodeEditor } from './coreViewCodeEditor.js';

export const plainWidth = 260;
export const codeWidth = 580;
const rowHeight = 20;
const headerHeight = 34;
const subtitleHeight = 18;
const padding = 8;
export const regionHeaderHeight = 26;
const regionGap = 8;
const maxMembers = 6;
export const maxEditorHeight = 420;
/** The width of the code in a block. */
export const blockEditorWidth = codeWidth - 2 * padding - 2;
const minEditorHeight = 28;

/** What a block shows. */
export interface IBlock {
	readonly node: ICoreNode;
	readonly regions: readonly ICoreRegion[];
	readonly notes: readonly ICoreNote[];
	/** What changes of the AI that wait for review add and remove, by the ids of classes and functions. */
	readonly changes: ReadonlyMap<string, StructureChange>;
	/** The ids of those that only have other content. */
	readonly edited: ReadonlySet<string>;
	readonly showsAllMembers: boolean;
	/** The ids of what is selected or connected to that: members, or the block itself. */
	readonly selected: string | undefined;
	readonly related: ReadonlySet<string>;
}

/** What a piece of code can ask for. */
export interface IRegionHost {
	readonly overflowNode: HTMLElement;
	/** The width of its editor. */
	readonly editorWidth: number;
	/** From this height on its editor scrolls. */
	readonly maxEditorHeight: number;
	openCode(uri: URI, line: number): void;
	setEditorHeight(id: string, height: number): void;
	hold(region: ICoreRegion): void;
	release(): void;
	/** The ways it can be moved, where the user arranges the code. */
	movesOf?(region: ICoreRegion): { readonly up: boolean; readonly down: boolean } | undefined;
	move?(region: ICoreRegion, direction: 'up' | 'down'): void;
	/** What to say about it, instead of the notes of its marks. */
	noteOf?(region: ICoreRegion): string;
	/** Takes it out of the view, where it can be. */
	removalOf?(region: ICoreRegion): (() => void) | undefined;
}

/** What a block can ask for. */
export interface IBlockHost extends IRegionHost {
	/** Shows the calls of a class or, with `member`, of one of its functions. */
	select(id: string, member?: string): void;
	/** Opens the change that removes the code. The line is the one from before. */
	openRemoved(uri: URI, line: number): void;
	toggleMembers(id: string): void;
	/** The height of the code of a region, as far as it is known. */
	editorHeight(region: ICoreRegion): number;
}

/** The functions of a file have no header: the block of the file around them has one. */
const headHeight = ({ node }: IBlock) => node.kind === 'class' ? headerHeight + (node.otherBases.length ? subtitleHeight : 0) : padding;

function isEdited({ edited }: IBlock, { id, declaration }: Pick<ICoreMember, 'id' | 'declaration'>): boolean {
	return edited.has(id) || !!declaration && edited.has(declaration);
}

function membersOf(block: IBlock): readonly ICoreMember[] {
	const { node, changes, showsAllMembers } = block;
	return showsAllMembers ? node.members : node.members.filter((member, index) => index < maxMembers || !node.change && (changes.has(member.id) || isEdited(block, member)));
}

/** Whether there is a row to show more or fewer. */
function hasMore(block: IBlock): boolean {
	return block.showsAllMembers ? block.node.members.length > maxMembers : membersOf(block).length < block.node.members.length;
}

export function sizeOf(block: IBlock, host: IBlockHost): { width: number; height: number } {
	const more = hasMore(block) ? 1 : 0;
	return {
		width: block.regions.length ? codeWidth : plainWidth,
		height: headHeight(block) + (membersOf(block).length + more + block.notes.length) * rowHeight + padding
			+ block.regions.reduce((sum, region) => sum + regionHeaderHeight + host.editorHeight(region) + regionGap + 2, 0),
	};
}

/** How far below the top of the block a member is; the name of the class without one. */
export function rowOf(block: IBlock, member: string | undefined): number {
	if (!block.node.members.some(({ id }) => id === member)) {
		return headerHeight / 2 + 2;
	}
	const shown = membersOf(block);
	const index = shown.findIndex(({ id }) => id === member);
	return headHeight(block) + ((index < 0 ? shown.length : index) + 0.5) * rowHeight;
}

/** The height the code of a region needs before its editor is there to tell. */
export function estimateEditorHeight(region: ICoreRegion, lineHeight: number, max: number): number {
	const removed = [...region.hunks, ...region.own].reduce((sum, hunk) => sum + hunk.original.length, 0);
	return clampHeight((region.endLine - region.startLine + 1 + removed) * lineHeight + 8, max);
}

function clampHeight(height: number, max: number): number {
	return Math.max(minEditorHeight, Math.min(max, Math.ceil(height)));
}

/** A class or file in the diagram. */
export class BlockView extends Disposable {

	readonly domNode = $('.core-block', { role: 'group' });
	private readonly _top = append(this.domNode, $('.core-block-top'));
	private readonly _regionsNode = append(this.domNode, $('.core-block-regions'));
	private readonly _content = this._register(new DisposableStore());
	private readonly _regions = this._register(new DisposableMap<string, RegionView>());
	private readonly _selectable: { readonly id: string; readonly node: HTMLElement; readonly button: HTMLElement }[] = [];
	private _block: IBlock | undefined;

	constructor(
		private readonly _host: IBlockHost,
		@IHoverService private readonly _hoverService: IHoverService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
	) {
		super();
	}

	override dispose(): void {
		this.domNode.remove();
		super.dispose();
	}

	get editors(): readonly CoreViewCodeEditor[] {
		return [...this._regions.values()].map(region => region.editor);
	}

	/** The code editor that the cursor is in. */
	get focusedEditor(): ICodeEditor | undefined {
		return this.editors.find(editor => editor.hasWidgetFocus());
	}

	region(id: string): RegionView | undefined {
		return this._regions.get(id);
	}

	update(block: IBlock): void {
		const isSame = this._block && isSameBlock(this._block, block);
		this._block = block;
		if (isSame) {
			this._updateSelection();
			return;
		}
		const { node } = block;
		const classUri = URI.parse(node.file);
		this._content.clear();
		this._selectable.length = 0;
		reset(this._top);
		this.domNode.setAttribute('aria-label', node.kind === 'class' ? node.name : localize('functionsOf', "Functions of {0}", node.name));
		this.domNode.classList.toggle('is-file', node.kind === 'file');
		this.domNode.classList.toggle('has-code', !!block.regions.length);
		setChange(this.domNode, node.change ?? (block.edited.has(node.id) ? 'edited' : undefined));
		const openCode = (line: number, change: StructureChange | undefined, uri = classUri) => change === 'removed' ? this._host.openRemoved(uri, line) : this._host.openCode(uri, line);

		if (node.kind === 'class') {
			const header = append(this._top, $('.core-block-header'));
			this._selectButton(header, 'name', node.name, this.domNode, withChange(localize('selectClass', "Show what {0} calls and what calls it", node.name), node.change), undefined, () => openCode(node.startLine, node.change));
			this._openButton(header, node.name, () => openCode(node.startLine, node.change));
			if (node.otherBases.length) {
				append(this._top, $('.core-block-subtitle')).textContent = node.otherBases.join(' · ');
			}
		}

		for (const member of membersOf(block)) {
			const row = append(this._top, $('.core-block-row'));
			const uri = member.file === undefined ? classUri : URI.parse(member.file);
			const change = node.change ?? block.changes.get(member.id);
			setChange(row, node.change ? undefined : change ?? (isEdited(block, member) ? 'edited' : undefined));
			const name = member.name.slice(member.name.lastIndexOf('.') + 1);
			const label = name || localize('outerCode', "Code outside of functions");
			this._selectButton(row, name ? 'member' : 'member.outer', label, row, withChange(localize('selectMember', "Show what {0} calls and what calls it", label), change), member.id, () => openCode(member.startLine, change, uri));
			this._openButton(row, label, () => openCode(member.startLine, change, uri));
			if (name && change !== 'removed') {
				const mark = this._button(row, 'mark', '', localize('markMember', "Mark {0} as important code", member.name), () => this._marksService.add(uri, member.startLine, member.endLine));
				mark.append(renderIcon(Codicon.starEmpty));
			}
		}
		if (hasMore(block)) {
			const label = block.showsAllMembers ? localize('fewer', "Show fewer") : localize('more', "{0} more", node.members.length - membersOf(block).length);
			this._button(append(this._top, $('.core-block-row')), 'more', label, undefined, () => this._host.toggleMembers(node.id));
		}
		for (const note of block.notes) {
			renderNote(this._top, note, '', this._marksService, this._content, this._hoverService);
		}

		const kept = new Set(block.regions.map(region => region.id));
		for (const id of [...this._regions.keys()]) {
			if (!kept.has(id)) {
				this._regions.deleteAndDispose(id);
			}
		}
		let before: HTMLElement | null = null;
		for (const region of block.regions) {
			let view = this._regions.get(region.id);
			if (!view) {
				view = this._instantiationService.createInstance(RegionView, this._host);
				this._regions.set(region.id, view);
			}
			// Moving a node takes the focus from the editor in it.
			const next: Element | null = before ? before.nextElementSibling : this._regionsNode.firstElementChild;
			if (next !== view.domNode) {
				this._regionsNode.insertBefore(view.domNode, next);
			}
			before = view.domNode;
			view.update(region);
		}
		this._updateSelection();
	}

	redraw(): void {
		for (const [, view] of this._regions) {
			view.redraw();
		}
	}

	/** Without making the buttons again, between the two clicks of a double click. */
	private _updateSelection(): void {
		for (const { id, node, button } of this._selectable) {
			const isSelected = this._block!.selected === id;
			node.classList.toggle('is-selected', isSelected);
			node.classList.toggle('is-related', this._block!.related.has(id));
			button.setAttribute('aria-pressed', String(isSelected));
		}
	}

	/** A click selects, a double click opens the code. */
	private _selectButton(parent: HTMLElement, kind: string, label: string, node: HTMLElement, tip: string, member: string | undefined, openCode: () => void): void {
		const id = this._block!.node.id;
		const button = this._button(parent, kind, label, tip, () => this._host.select(id, member));
		this._selectable.push({ id: member ?? id, node, button });
		this._content.add(addDisposableListener(button, EventType.DBLCLICK, openCode));
	}

	private _openButton(parent: HTMLElement, name: string, openCode: () => void): void {
		this._button(parent, 'open', '', localize('openInEditor', "Open {0} in the editor view", name), openCode).append(renderIcon(Codicon.goToFile));
	}

	private _button(parent: HTMLElement, kind: string, label: string, tip: string | undefined, run: () => void): HTMLButtonElement {
		return addButton(parent, kind, label, tip, run, this._content, this._hoverService);
	}
}

/** What a folder or a file shows. */
export interface IContainerBlock {
	readonly container: IContainer;
	readonly isOpen: boolean;
	readonly isRelated: boolean;
	/** Of the whole file. */
	readonly change: StructureChange | undefined;
	/** How many classes and functions of the file are as they were before a syntax error that it has now. */
	readonly kept: number;
	/** How many classes and functions in it changes of the AI that wait for review add and remove. */
	readonly added: number;
	readonly removed: number;
	/** How much of the code that would be shown is in it. */
	readonly important: number;
	readonly aiChanges: number;
	readonly uncommitted: number;
}

export const containerSize = { width: plainWidth, height: 58 };

/** A folder or a file in the diagram. The blocks in it are drawn over it. */
export class ContainerView extends Disposable {

	readonly domNode = $('.core-container', { role: 'group' });
	private readonly _content = this._register(new DisposableStore());
	private _block: IContainerBlock | undefined;
	private _shown = '';

	constructor(
		private readonly _host: IRegionHost & { toggle(id: string): void },
		@IHoverService private readonly _hoverService: IHoverService,
	) {
		super();
		this._register(addDisposableListener(this.domNode, EventType.CLICK, () => {
			if (this._block && !this._block.isOpen) {
				this._host.toggle(this._block.container.id);
			}
		}));
	}

	update(block: IContainerBlock): void {
		this._block = block;
		const { container, isOpen, change, kept, added, removed, important, aiChanges, uncommitted } = block;
		this.domNode.classList.toggle('is-related', block.isRelated);
		const shown = JSON.stringify([container, isOpen, change, kept, added, removed, important, aiChanges, uncommitted]);
		if (shown === this._shown) {
			return;
		}
		this._shown = shown;
		const hadFocus = this.domNode.contains(this.domNode.ownerDocument.activeElement);
		this._content.clear();
		reset(this.domNode);
		this.domNode.setAttribute('aria-label', container.name);
		this.domNode.classList.toggle('is-open', isOpen);
		this.domNode.classList.toggle('is-file', container.kind === 'file');
		setChange(this.domNode, change);
		const header = append(this.domNode, $('.core-container-header'));
		const tip = isOpen ? localize('foldContainer', "Fold {0}", container.name) : localize('unfoldContainer', "Unfold {0}", container.name);
		const name = addButton(header, 'name', container.name, tip, () => this._host.toggle(container.id), this._content, this._hoverService);
		name.prepend(renderIcon(isOpen ? Codicon.chevronDown : Codicon.chevronRight));
		name.setAttribute('aria-expanded', String(isOpen));
		if (hadFocus) {
			name.focus();
		}
		if (kept) {
			const mark = append(header, $('.syntax-error', { role: 'img' }));
			mark.append(renderIcon(Codicon.error));
			const tip = kept === 1 ? localize('keptOne', "This file has a syntax error. 1 class or function that cannot be read because of it is shown as it was before.")
				: localize('kept', "This file has a syntax error. {0} classes and functions that cannot be read because of it are shown as they were before.", kept);
			mark.setAttribute('aria-label', tip);
			this._content.add(this._hoverService.setupDelayedHover(mark, { content: tip }));
		}
		if (container.kind === 'file') {
			addButton(header, 'open', '', localize('openInEditor', "Open {0} in the editor view", container.name), () => this._host.openCode(URI.parse(container.uri), 1), this._content, this._hoverService).append(renderIcon(Codicon.goToFile));
		}
		if (!isOpen) {
			const line = append(this.domNode, $('.core-container-subtitle'));
			append(line, $('span')).textContent = summaryOf(container);
			if (added) {
				append(line, $('span.tag.added', { title: localize('addedInside', "Added by the AI, waits for review") })).textContent = `+${added}`;
			}
			if (removed) {
				append(line, $('span.tag.removed', { title: localize('removedInside', "Removed by the AI, waits for review") })).textContent = `\u2212${removed}`;
			}
			if (important) {
				const mark = append(line, $('span.tag.important', { title: localize('importantInside', "Important code") }));
				mark.append(renderIcon(Codicon.starFull), String(important));
			}
			if (aiChanges) {
				append(line, $('span.tag.ai')).textContent = localize('aiInside', "{0} AI", aiChanges);
			}
			if (uncommitted) {
				append(line, $('span.tag.own')).textContent = localize('uncommittedInside', "{0} uncommitted", uncommitted);
			}
		}
	}

	override dispose(): void {
		this.domNode.remove();
		super.dispose();
	}
}

function setChange(node: HTMLElement, change: StructureChange | 'edited' | undefined): void {
	node.classList.toggle('is-added', change === 'added');
	node.classList.toggle('is-removed', change === 'removed');
	node.classList.toggle('is-edited', change === 'edited');
}

function withChange(tip: string, change: StructureChange | undefined): string {
	return change === 'added' ? localize('addedTip', "{0}. Added by the AI, waits for review.", tip)
		: change === 'removed' ? localize('removedTip', "{0}. Removed by the AI, waits for review.", tip) : tip;
}

function summaryOf({ kind, files, classes, functions }: IContainer): string {
	return [
		kind === 'file' ? '' : files === 1 ? localize('oneFile', "1 file") : localize('files', "{0} files", files),
		!classes ? '' : classes === 1 ? localize('oneClass', "1 class") : localize('classes', "{0} classes", classes),
		!functions ? '' : functions === 1 ? localize('oneFunction', "1 function") : localize('functions', "{0} functions", functions),
	].filter(Boolean).join(' · ');
}

/** A line for a mark without its code. `place` says where it is, unless that is clear. */
export function renderNote(parent: HTMLElement, note: ICoreNote, place: string, marksService: ICoreMarksService, store: DisposableStore, hoverService: IHoverService): void {
	const row = append(parent, $('.core-block-row.note'));
	if (place) {
		append(row, $('span.note-place')).textContent = place;
	}
	const { lost } = note;
	append(row, $('span')).textContent = localize('lost', "Important code not found: {0}", lost.note ?? lost.firstLine);
	addButton(row, 'note-action', localize('forget', "Forget"), localize('forgetTip', "Remove this mark"), () => marksService.remove([lost.id]), store, hoverService);
}

export function addButton(parent: HTMLElement, kind: string, label: string, tip: string | undefined, run: () => void, store: DisposableStore, hoverService: IHoverService): HTMLButtonElement {
	const button = append(parent, $<HTMLButtonElement>(`button.core-button.${kind}`, { type: 'button' }));
	if (label) {
		append(button, $('span')).textContent = label;
	}
	if (tip) {
		button.setAttribute('aria-label', tip);
		store.add(hoverService.setupDelayedHover(button, { content: tip }));
	}
	store.add(addDisposableListener(button, EventType.CLICK, event => {
		event.stopPropagation();
		run();
	}));
	return button;
}

function isSameBlock(a: IBlock, b: IBlock): boolean {
	return a.node === b.node && a.showsAllMembers === b.showsAllMembers
		&& [a.node, ...a.node.members].every(member => isEdited(a, member) === isEdited(b, member))
		&& a.notes.length === b.notes.length && a.notes.every((note, index) => note === b.notes[index])
		&& a.regions.length === b.regions.length && a.regions.every((region, index) => region === b.regions[index]);
}

/** A piece of code of a file, in an editor that shows only its lines. */
export class RegionView extends Disposable {

	readonly domNode = $('.core-region');
	private readonly _header = append(this.domNode, $('.core-region-header'));
	private readonly _editorNode = append(this.domNode, $('.core-region-editor'));
	readonly editor: CoreViewCodeEditor;
	private readonly _headerContent = this._register(new DisposableStore());
	private _moveButtons: { readonly up: HTMLButtonElement; readonly down: HTMLButtonElement } | undefined;
	private readonly _changes = this._register(new MutableDisposable<IDisposable>());
	private _region: ICoreRegion | undefined;
	private _hiddenNotice: INotificationHandle | undefined;
	private readonly _onDidFocus = this._register(new Emitter<void>());
	readonly onDidFocus = this._onDidFocus.event;

	constructor(
		private readonly _host: IRegionHost,
		@IInstantiationService instantiationService: IInstantiationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
		@ITextFileService private readonly _textFileService: ITextFileService,
		@INotificationService private readonly _notificationService: INotificationService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
	) {
		super();
		const scoped = this._register(contextKeyService.createScoped(this._editorNode));
		ctxInCoreView.bindTo(scoped).set(true);
		const inner = this._register(instantiationService.createChild(new ServiceCollection([IContextKeyService, scoped])));
		this.editor = this._register(inner.createInstance(CoreViewCodeEditor, this._editorNode, this._options(undefined), {}));
		this._register(this.editor.onDidContentSizeChange(() => this.layout()));
		this._register(this._configurationService.onDidChangeConfiguration(event => {
			if (this._region && event.affectsConfiguration(this._region.uri, 'editor')) {
				this.editor.updateOptions(this._options(this._region.uri, this._region.isDeletedFile));
			}
		}));
		this._register(this.editor.onDidChangeCursorSelection(event => this._selectOnlyShown(event)));
		this._register(this.editor.onDidChangeModelContent(event => this._tellHiddenChanges(event)));
		this._register(this.editor.onKeyDown(event => {
			const isModifier = event.keyCode === KeyCode.Ctrl || event.keyCode === KeyCode.Shift || event.keyCode === KeyCode.Alt || event.keyCode === KeyCode.Meta;
			if (!isModifier && event.keyCode !== KeyCode.F3) {
				// The search can have left the cursor in code that is not shown.
				this._keepSelectionShown();
			}
			const movesLines = event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey;
			if (event.keyCode === KeyCode.Backspace && this._isAtEdge('start') || event.keyCode === KeyCode.Delete && this._isAtEdge('end')
				|| movesLines && (event.keyCode === KeyCode.UpArrow && this._isInEdgeLine('start') || event.keyCode === KeyCode.DownArrow && this._isInEdgeLine('end'))) {
				// It would delete code that is not shown, or move lines past it.
				event.preventDefault();
				event.stopPropagation();
			}
			if (this._region && !isModifier && !event.altKey) {
				this._host.hold(this._region);
			}
		}));
		this._register(this.editor.onDidBlurEditorWidget(() => this._host.release()));
		this._register(onDidChangeTokenColors(() => {
			if (this._region) {
				this._renderChanges(this._region);
			}
		}));
		const updateDirty = (uri: URI) => {
			if (uri.toString() === this._region?.uri.toString()) {
				this.domNode.classList.toggle('is-dirty', this._textFileService.isDirty(uri));
			}
		};
		this._register(this._textFileService.files.onDidChangeDirty(model => updateDirty(model.resource)));
	}

	override dispose(): void {
		this.domNode.remove();
		super.dispose();
	}

	get editors(): readonly CoreViewCodeEditor[] {
		return [this.editor];
	}

	private _options(uri: URI | undefined, isReadonly = false): IEditorOptions & { overflowWidgetsDomNode: HTMLElement } {
		return {
			...this._configurationService.getValue<IEditorOptions>(uri, 'editor'),
			automaticLayout: false,
			fixedOverflowWidgets: true,
			folding: false,
			glyphMargin: false,
			lineDecorationsWidth: 10,
			lineNumbersMinChars: 4,
			minimap: { enabled: false },
			overviewRulerLanes: 0,
			overflowWidgetsDomNode: this._host.overflowNode,
			padding: { top: 4, bottom: 4 },
			readOnly: isReadonly,
			renderLineHighlightOnlyWhenFocus: true,
			rulers: [],
			scrollBeyondLastLine: false,
			scrollbar: { alwaysConsumeMouseWheel: false, verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
			stickyScroll: { enabled: false },
			wordWrap: 'off',
		};
	}

	update(region: ICoreRegion): void {
		if (this._region === region) {
			return;
		}
		const isNewModel = this.editor.getModel() !== region.model;
		this._region = region;
		if (isNewModel) {
			this.editor.updateOptions(this._options(region.uri, region.isDeletedFile));
			this.editor.setModel(region.model);
		}
		const last = region.model.getLineCount();
		const hidden: Range[] = [];
		if (region.startLine > 1) {
			hidden.push(new Range(1, 1, region.startLine - 1, 1));
		}
		if (region.endLine < last) {
			hidden.push(new Range(region.endLine + 1, 1, last, 1));
		}
		this.editor.setHiddenAreas(hidden, this);
		if (isNewModel) {
			// The first line of the file is not among those shown.
			const at = region.hunks[0] ?? region.own[0];
			this.editor.setPosition(new Position(Math.min(last, at?.modified.startLineNumber ?? region.startLine), 1));
			this.editor.setScrollTop(0);
		}
		this._renderChanges(region);
		this._renderHeader(region);
		this.layout();
	}

	private _shownRange(): Range | undefined {
		const model = this.editor.getModel();
		return model ? shownRange(model, this.editor.getHiddenAreas()) : undefined;
	}

	/** Ctrl+A selects the code that is not shown as well, and the next key would change it. */
	private _selectOnlyShown({ selection, secondarySelections, source }: ICursorSelectionChangedEvent): void {
		const shown = this._shownRange();
		// The search goes on from where it found something, also when that is not shown.
		if (shown && (source !== 'api' || [selection, ...secondarySelections].some(selection => Range.areIntersectingOrTouching(shown, selection)))) {
			this._keepSelectionShown();
		}
	}

	/** Takes the code that is not shown out of the selection. */
	private _keepSelectionShown(): void {
		const shown = this._shownRange();
		const selections = this.editor.getSelections();
		if (!shown || !selections) {
			return;
		}
		const wanted = shownSelections(shown, selections);
		if (!Selection.selectionsArrEqual(wanted, selections)) {
			this.editor.setSelections(wanted);
		}
	}

	private _isAtEdge(edge: 'start' | 'end'): boolean {
		const shown = this._shownRange();
		const at = edge === 'start' ? shown?.getStartPosition() : shown?.getEndPosition();
		return !!at && !!this.editor.getSelections()?.some(selection => selection.isEmpty() && selection.getPosition().equals(at));
	}

	/** Whether the selection reaches the first or the last line that is shown. */
	private _isInEdgeLine(edge: 'start' | 'end'): boolean {
		const shown = this._shownRange();
		return !!shown && !!this.editor.getSelections()?.some(({ startLineNumber, endLineNumber }) => edge === 'start' ? startLineNumber <= shown.startLineNumber : endLineNumber >= shown.endLineNumber);
	}

	/** Tells of changes that the user made from here in code that is not shown, such as with Replace All, Undo or Format Document. */
	private _tellHiddenChanges(event: IModelContentChangedEvent): void {
		const model = this.editor.getModel();
		const shown = this._shownRange();
		// What the AI changes waits for review, and what another program changes does not come from here.
		const isFromElsewhere = event.detailedReasons.some(({ metadata }) => metadata.source === 'reloadFromDisk' || metadata.source === 'unknown' && metadata.name === 'aiReview');
		if (!model || !shown || event.isFlush || event.isEolChange || isFromElsewhere || !this.editor.hasWidgetFocus()) {
			return;
		}
		const line = firstHiddenChange(model, shown, event.changes);
		if (line === undefined) {
			return;
		}
		const { uri } = model;
		this._hiddenNotice?.close();
		this._hiddenNotice = this._notificationService.prompt(
			Severity.Warning,
			localize('hiddenChange', "This also changed code of {0} that is not shown in this block, first in line {1}.", fileName(uri.toString()), line),
			[{ label: localize('showHiddenChange', "Show"), run: () => this._host.openCode(uri, line) }]
		);
	}

	/** Also to be called when the width is another one. */
	layout(): void {
		if (this._region) {
			const height = clampHeight(this.editor.getContentHeight(), this._host.maxEditorHeight);
			this.editor.layout({ width: this._host.editorWidth, height });
			this._host.setEditorHeight(this._region.id, height);
		}
	}

	redraw(): void {
		this.editor.render();
	}

	/** Shows what the user changed; the AI changes come with the editor. */
	private _renderChanges(region: ICoreRegion): void {
		const { committed } = region;
		if (!region.own.length || !committed || committed.isDisposed()) {
			this._changes.clear();
			return;
		}
		const store = new DisposableStore();
		const decorations = this.editor.createDecorationsCollection(region.own.flatMap(own => {
			const range = own.modified.toInclusiveRange();
			return range ? [{ range, options: lineAddDecoration }] : [];
		}));
		store.add(toDisposable(() => decorations.clear()));
		const zones: string[] = [];
		this.editor.changeViewZones(accessor => {
			for (const own of region.own) {
				if (!own.original.isEmpty) {
					const domNode = $('.ai-review-removed-lines.view-lines.line-delete.monaco-mouse-cursor-text');
					const heightInLines = renderRemovedLines(this.editor, committed, own, domNode);
					zones.push(accessor.addZone({ afterLineNumber: own.modified.startLineNumber - 1, heightInLines, domNode, marginDomNode: $('.gutter-delete'), ordinal: 50000 }));
				}
			}
		});
		store.add(toDisposable(() => this.editor.changeViewZones(accessor => zones.forEach(id => accessor.removeZone(id)))));
		this._changes.value = store;
	}

	private _renderHeader(region: ICoreRegion): void {
		const store = this._headerContent;
		const active = this._header.ownerDocument.activeElement;
		const focused = (['up', 'down'] as const).find(direction => active && this._moveButtons?.[direction] === active);
		store.clear();
		reset(this._header);
		const isMarked = !!region.marks.length;
		this.domNode.classList.toggle('is-important', isMarked);
		this.domNode.classList.toggle('is-ai', !!region.hunks.length || !!region.isWholeFile);
		this.domNode.classList.toggle('is-dirty', this._textFileService.isDirty(region.uri));
		const star = region.isDeletedFile ? undefined : addButton(this._header, 'star', '', isMarked ? localize('unmark', "No longer important") : localize('mark', "Mark as important code"), () => isMarked
			? this._marksService.remove(region.marks.map(mark => mark.id))
			: this._marksService.add(region.uri, region.startLine, region.endLine), store, this._hoverService);
		star?.append(renderIcon(isMarked ? Codicon.starFull : Codicon.starEmpty));
		star?.setAttribute('aria-pressed', String(isMarked));
		const name = region.symbol?.name ?? fileName(region.uri.toString());
		addButton(this._header, 'symbol', name, localize('openRegion', "Open in the editor view"), () => this._host.openCode(region.uri, region.startLine), store, this._hoverService);
		const note = this._host.noteOf?.(region) ?? region.marks.map(mark => mark.note).filter(note => note).join(' · ');
		append(this._header, $('span.note')).textContent = note;
		if (region.isDeletedFile) {
			append(this._header, $('span.tag.ai.deleted')).textContent = localize('deletedFile', "Deleted file");
		} else if (region.hunks.length) {
			append(this._header, $('span.tag.ai')).textContent = localize('aiChange', "AI change");
		}
		if (region.own.length || region.isNewFile && !region.hunks.length) {
			append(this._header, $('span.tag.own')).textContent = region.isNewFile ? localize('newFile', "New file") : localize('uncommitted', "Uncommitted");
		}
		if (region.isWholeFile) {
			addButton(this._header, 'text.primary', localize('accept', "Accept"), undefined, () => this._reviewService.acceptFile(region.uri), store, this._hoverService);
			addButton(this._header, 'text', localize('reject', "Reject"), undefined, () => this._reviewService.rejectFile(region.uri), store, this._hoverService);
		}
		append(this._header, $('span.dirty', { title: localize('unsaved', "Not saved") }));
		append(this._header, $('span.place')).textContent = region.isDeletedFile ? fileName(region.uri.toString()) : region.startLine === region.endLine
			? `${fileName(region.uri.toString())} ${region.startLine}`
			: `${fileName(region.uri.toString())} ${region.startLine}-${region.endLine}`;
		const remove = this._host.removalOf?.(region);
		if (remove) {
			iconButton(this._header, Codicon.close, localize('unlinkPlace', "Take this code out"), remove, store, this._hoverService);
		}
		const moves = this._host.movesOf?.(region);
		this._moveButtons = undefined;
		if (moves) {
			const add = (direction: 'up' | 'down', icon: ThemeIcon, tip: string) => {
				const button = iconButton(this._header, icon, tip, () => moves[direction] && this._host.move?.(region, direction), store, this._hoverService);
				button.classList.add(direction);
				// It keeps the focus at the end, so that one press too many does not move the code back.
				button.setAttribute('aria-disabled', String(!moves[direction]));
				return button;
			};
			const buttons = this._moveButtons = { up: add('up', Codicon.arrowUp, localize('moveUp', "Move Up")), down: add('down', Codicon.arrowDown, localize('moveDown', "Move Down")) };
			if (focused) {
				// To move it on with the keyboard.
				buttons[focused].focus({ preventScroll: true });
			}
		}
	}
}

/** Whether a drag that starts at `target` moves the diagram. */
export function isBackground(target: EventTarget | null): boolean {
	return isHTMLElement(target) && !target.closest('.core-block, .core-button');
}

export function iconButton(parent: HTMLElement, icon: ThemeIcon, tip: string, run: () => void, store: DisposableStore, hoverService: IHoverService): HTMLButtonElement {
	const button = addButton(parent, 'icon', '', tip, run, store, hoverService);
	button.append(renderIcon(icon));
	return button;
}
