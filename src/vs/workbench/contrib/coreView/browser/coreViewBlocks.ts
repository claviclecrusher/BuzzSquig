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
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { lineAddDecoration, renderRemovedLines } from '../../aiReview/browser/aiReviewController.js';
import { ctxInCoreView, ICoreMarksService } from '../common/coreView.js';
import { fileName, ICoreNode, ISymbolEntry } from '../common/symbolMap.js';
import { ICoreNote, ICoreRegion } from './coreRegions.js';
import { CoreViewCodeEditor } from './coreViewCodeEditor.js';

export const plainWidth = 260;
export const codeWidth = 580;
const rowHeight = 20;
const headerHeight = 34;
const subtitleHeight = 18;
const padding = 8;
const regionHeaderHeight = 26;
const regionGap = 8;
const maxMembers = 6;
const maxEditorHeight = 420;
const minEditorHeight = 28;

/** What a block shows. */
export interface IBlock {
	readonly node: ICoreNode;
	readonly regions: readonly ICoreRegion[];
	readonly notes: readonly ICoreNote[];
	/** Blocks directly below and above that are not shown. */
	readonly closedBelow: number;
	readonly closedAbove: number;
	readonly openBelow: number;
	readonly showsAllMembers: boolean;
}

/** What a block can ask for. */
export interface IBlockHost {
	readonly overflowNode: HTMLElement;
	openCode(uri: URI, line: number): void;
	openBelow(id: string): void;
	closeBelow(id: string): void;
	openAbove(id: string): void;
	toggleMembers(id: string): void;
	/** The height of the code of a region, as far as it is known. */
	editorHeight(region: ICoreRegion): number;
	setEditorHeight(id: string, height: number): void;
	hold(region: ICoreRegion): void;
	release(): void;
}

function subtitleOf({ node }: IBlock): string {
	return node.kind === 'class' ? [fileName(node.file), ...node.otherBases].join(' · ') : localize('outsideClasses', "outside of classes");
}

function membersOf(block: IBlock): readonly ISymbolEntry[] {
	return block.showsAllMembers ? block.node.members : block.node.members.slice(0, maxMembers);
}

export function sizeOf(block: IBlock, host: IBlockHost): { width: number; height: number } {
	const more = block.node.members.length > maxMembers ? 1 : 0;
	const footer = block.closedBelow || block.openBelow ? 1 : 0;
	return {
		width: block.regions.length ? codeWidth : plainWidth,
		height: headerHeight + subtitleHeight + (membersOf(block).length + more + block.notes.length + footer) * rowHeight + padding
			+ block.regions.reduce((sum, region) => sum + regionHeaderHeight + host.editorHeight(region) + regionGap + 2, 0),
	};
}

/** The height the code of a region needs before its editor is there to tell. */
export function estimateEditorHeight(region: ICoreRegion, lineHeight: number): number {
	const removed = [...region.hunks, ...region.own].reduce((sum, hunk) => sum + hunk.original.length, 0);
	return clampHeight((region.endLine - region.startLine + 1 + removed) * lineHeight + 8);
}

function clampHeight(height: number): number {
	return Math.max(minEditorHeight, Math.min(maxEditorHeight, Math.ceil(height)));
}

/** A class or file in the diagram. */
export class BlockView extends Disposable {

	readonly domNode = $('.core-block', { role: 'group' });
	private readonly _top = append(this.domNode, $('.core-block-top'));
	private readonly _regionsNode = append(this.domNode, $('.core-block-regions'));
	private readonly _bottom = append(this.domNode, $('.core-block-bottom'));
	private readonly _content = this._register(new DisposableStore());
	private readonly _regions = this._register(new DisposableMap<string, RegionView>());
	private _block: IBlock | undefined;

	constructor(
		private readonly _host: IBlockHost,
		@IHoverService private readonly _hoverService: IHoverService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
	) {
		super();
	}

	get hasFocus(): boolean {
		return [...this._regions.values()].some(region => region.editor.hasWidgetFocus());
	}

	region(id: string): RegionView | undefined {
		return this._regions.get(id);
	}

	update(block: IBlock): void {
		if (this._block && isSameBlock(this._block, block)) {
			return;
		}
		this._block = block;
		const { node } = block;
		const uri = URI.parse(node.file);
		this._content.clear();
		reset(this._top);
		reset(this._bottom);
		this.domNode.setAttribute('aria-label', node.name);
		this.domNode.classList.toggle('is-file', node.kind === 'file');
		this.domNode.classList.toggle('has-code', !!block.regions.length);

		const header = append(this._top, $('.core-block-header'));
		this._button(header, 'name', node.name, localize('openInEditor', "Open {0} in the editor view", node.name), () => this._host.openCode(uri, node.startLine));
		if (block.closedAbove) {
			const above = this._button(header, 'above', `${block.closedAbove}`, block.closedAbove === 1 ? localize('openAboveOne', "Show the class it belongs to") : localize('openAbove', "Show the {0} classes it belongs to", block.closedAbove), () => this._host.openAbove(node.id));
			above.prepend(renderIcon(Codicon.arrowUp));
		}
		append(this._top, $('.core-block-subtitle')).textContent = subtitleOf(block);

		for (const member of membersOf(block)) {
			const row = append(this._top, $('.core-block-row'));
			this._button(row, 'member', member.name.slice(member.name.lastIndexOf('.') + 1), localize('openMember', "Open {0} in the editor view", member.name), () => this._host.openCode(uri, member.startLine));
			const mark = this._button(row, 'mark', '', localize('markMember', "Mark {0} as important code", member.name), () => this._marksService.add(uri, member.startLine, member.endLine));
			mark.append(renderIcon(Codicon.starEmpty));
		}
		if (node.members.length > maxMembers) {
			const label = block.showsAllMembers ? localize('fewer', "Show fewer") : localize('more', "{0} more", node.members.length - maxMembers);
			this._button(append(this._top, $('.core-block-row')), 'more', label, undefined, () => this._host.toggleMembers(node.id));
		}
		for (const note of block.notes) {
			this._renderNote(note);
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

		if (block.closedBelow || block.openBelow) {
			const row = append(this._bottom, $('.core-block-row'));
			if (block.closedBelow) {
				const label = block.closedBelow === 1 ? localize('openBelowOne', "Show 1 more class") : localize('openBelow', "Show {0} more classes", block.closedBelow);
				this._button(row, 'below', label, undefined, () => this._host.openBelow(node.id)).prepend(renderIcon(Codicon.chevronRight));
			}
			if (block.openBelow) {
				this._button(row, 'below', localize('closeBelow', "Fold"), localize('closeBelowTip', "Hide the classes below {0}", node.name), () => this._host.closeBelow(node.id)).prepend(renderIcon(Codicon.chevronDown));
			}
		}
	}

	private _renderNote(note: ICoreNote): void {
		const row = append(this._top, $('.core-block-row.note'));
		if (note.lost) {
			const { lost } = note;
			append(row, $('span')).textContent = localize('lost', "Important code not found: {0}", lost.note ?? lost.firstLine);
			this._button(row, 'note-action', localize('forget', "Forget"), localize('forgetTip', "Remove this mark"), () => this._marksService.remove([lost.id]));
		} else {
			append(row, $('span')).textContent = note.cells === 1 ? localize('oneCell', "AI changes in 1 cell") : localize('cells', "AI changes in {0} cells", note.cells ?? 0);
			this._button(row, 'note-action', localize('reviewNotebook', "Review"), localize('reviewNotebookTip', "Review the changes in the notebook"), () => this._host.openCode(note.uri, 1));
		}
	}

	private _button(parent: HTMLElement, kind: string, label: string, tip: string | undefined, run: () => void): HTMLButtonElement {
		return addButton(parent, kind, label, tip, run, this._content, this._hoverService);
	}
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
	return a.node === b.node && a.closedAbove === b.closedAbove && a.closedBelow === b.closedBelow && a.openBelow === b.openBelow && a.showsAllMembers === b.showsAllMembers
		&& a.notes.length === b.notes.length && a.notes.every((note, index) => note === b.notes[index])
		&& a.regions.length === b.regions.length && a.regions.every((region, index) => region === b.regions[index]);
}

/** A piece of code in a block, in an editor that shows only its lines. */
export class RegionView extends Disposable {

	readonly domNode = $('.core-region');
	private readonly _header = append(this.domNode, $('.core-region-header'));
	private readonly _editorNode = append(this.domNode, $('.core-region-editor'));
	readonly editor: ICodeEditor;
	private readonly _headerContent = this._register(new DisposableStore());
	private readonly _changes = this._register(new MutableDisposable<IDisposable>());
	private _region: ICoreRegion | undefined;
	private readonly _onDidFocus = this._register(new Emitter<void>());
	readonly onDidFocus = this._onDidFocus.event;

	constructor(
		private readonly _host: IBlockHost,
		@IInstantiationService instantiationService: IInstantiationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
		@ITextFileService private readonly _textFileService: ITextFileService,
	) {
		super();
		const scoped = this._register(contextKeyService.createScoped(this._editorNode));
		ctxInCoreView.bindTo(scoped).set(true);
		const inner = this._register(instantiationService.createChild(new ServiceCollection([IContextKeyService, scoped])));
		this.editor = this._register(inner.createInstance(CoreViewCodeEditor, this._editorNode, this._options(undefined), {}));
		this._register(this.editor.onDidContentSizeChange(() => this._layout()));
		this._register(this._configurationService.onDidChangeConfiguration(event => {
			if (this._region && event.affectsConfiguration(this._region.uri, 'editor')) {
				this.editor.updateOptions(this._options(this._region.uri));
			}
		}));
		this._register(this.editor.onKeyDown(event => {
			const isModifier = event.keyCode === KeyCode.Ctrl || event.keyCode === KeyCode.Shift || event.keyCode === KeyCode.Alt || event.keyCode === KeyCode.Meta;
			if (this._region && !isModifier && !event.altKey) {
				this._host.hold(this._region);
			}
		}));
		this._register(this.editor.onDidBlurEditorWidget(() => this._host.release()));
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

	private _options(uri: URI | undefined): IEditorOptions & { overflowWidgetsDomNode: HTMLElement } {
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
			this.editor.updateOptions(this._options(region.uri));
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
		this._layout();
	}

	private _layout(): void {
		if (this._region) {
			const height = clampHeight(this.editor.getContentHeight());
			this.editor.layout({ width: codeWidth - 2 * padding - 2, height });
			this._host.setEditorHeight(this._region.id, height);
		}
	}

	focus(): void {
		this.editor.focus();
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
		store.clear();
		reset(this._header);
		const isMarked = !!region.marks.length;
		this.domNode.classList.toggle('is-important', isMarked);
		this.domNode.classList.toggle('is-ai', !!region.hunks.length);
		this.domNode.classList.toggle('is-dirty', this._textFileService.isDirty(region.uri));
		const star = addButton(this._header, 'star', '', isMarked ? localize('unmark', "No longer important") : localize('mark', "Mark as important code"), () => isMarked
			? this._marksService.remove(region.marks.map(mark => mark.id))
			: this._marksService.add(region.uri, region.startLine, region.endLine), store, this._hoverService);
		star.append(renderIcon(isMarked ? Codicon.starFull : Codicon.starEmpty));
		star.setAttribute('aria-pressed', String(isMarked));
		const name = region.symbol?.name ?? fileName(region.uri.toString());
		addButton(this._header, 'symbol', name, localize('openRegion', "Open in the editor view"), () => this._host.openCode(region.uri, region.startLine), store, this._hoverService);
		const note = region.marks.map(mark => mark.note).filter(note => note).join(' · ');
		append(this._header, $('span.note')).textContent = note;
		if (region.hunks.length) {
			append(this._header, $('span.tag.ai')).textContent = localize('aiChange', "AI change");
		}
		if (region.own.length || region.isNewFile && !region.hunks.length) {
			append(this._header, $('span.tag.own')).textContent = region.isNewFile ? localize('newFile', "New file") : localize('uncommitted', "Uncommitted");
		}
		append(this._header, $('span.dirty', { title: localize('unsaved', "Not saved") }));
		append(this._header, $('span.place')).textContent = region.startLine === region.endLine
			? `${fileName(region.uri.toString())} ${region.startLine}`
			: `${fileName(region.uri.toString())} ${region.startLine}-${region.endLine}`;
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
