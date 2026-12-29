/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import './media/coreView.css';
import { $, addDisposableListener, append, Dimension, EventType, getWindow, isHTMLElement, reset, scheduleAtNextAnimationFrame } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableMap, DisposableStore, IDisposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ITextEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AiReviewController, hunkLines } from '../../aiReview/browser/aiReviewController.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { columnCount, inShownOrder, IShownPiece, neighbourChange, refillColumns } from '../common/algorithmLayout.js';
import { algorithmViewEditorId, CoreViewCommandId, ICoreMarksService, ICoreSymbolMapService } from '../common/coreView.js';
import { CoreRegions, ICoreRegion } from './coreRegions.js';
import { addButton, estimateEditorHeight, IRegionHost, regionHeaderHeight, RegionView, renderNote } from './coreViewBlocks.js';
import { AlgorithmViewInput, ICoreViewOptions } from './coreViewInput.js';
import { codeLineHeight, renderReviewGroup, renderViewSwitch } from './coreViewToolbar.js';

const margin = 12;
const gap = 12;
const headingHeight = 28;
const noteHeight = 20;
/** Code this far outside of the visible part is there already. */
const overscan = 600;
/** All of the code is shown; only what is longer than this scrolls by itself, because an editor draws every line it has room for. */
const maxEditorHeight = 12000;

interface IPlace {
	readonly region: ICoreRegion;
	readonly column: number;
	readonly top: number;
	readonly height: number;
	/** The heading with the file is above it. */
	readonly isFirstOfFile: boolean;
}

interface IChange {
	/** The place of its region among the others. */
	readonly piece: number;
	readonly startLine: number;
	readonly region: ICoreRegion;
	readonly hunk: DetailedLineRangeMapping;
}

/** Only the important code and the code the AI changed, as much of it as fits, by file or as the user arranged it. */
export class AlgorithmViewPane extends EditorPane {

	static readonly ID = algorithmViewEditorId;

	private _root!: HTMLElement;
	private _toolbar!: HTMLElement;
	private _message!: HTMLElement;
	private _scroller!: HTMLElement;
	private _content!: HTMLElement;
	private _notes!: HTMLElement;
	private _overflow!: HTMLElement;

	private readonly _data = this._register(new MutableDisposable<DisposableStore>());
	private _regions: CoreRegions | undefined;
	private _isReady = false;
	private _places: readonly IPlace[] = [];
	private _columns = 1;
	private _columnWidth = 0;
	private readonly _heights = new Map<string, number>();
	private readonly _views = this._register(new DisposableMap<string, RegionView>());
	private readonly _headings = this._register(new DisposableStore());
	private readonly _noteStore = this._register(new DisposableStore());
	private readonly _toolbarStore = this._register(new DisposableStore());
	private readonly _frame = this._register(new MutableDisposable<IDisposable>());
	private _needsUpdate = false;
	private _dimension = new Dimension(0, 0);
	/** Where the user comes from, until its code is there or they scroll. */
	private _from: { readonly file: string; readonly line: number } | undefined;
	/** The region that the user moved, until it is at its new place or they do something else. */
	private _moved: string | undefined;
	private _scrollTop = 0;
	private _currentChange: { readonly file: string; readonly line: number } | undefined;
	private readonly _host: IRegionHost;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IEditorService private readonly _editorService: IEditorService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService private readonly _commandService: ICommandService,
		@ILabelService private readonly _labelService: ILabelService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
		@IDialogService private readonly _dialogService: IDialogService,
	) {
		super(AlgorithmViewPane.ID, group, telemetryService, themeService, storageService);
		const pane = this;
		this._host = {
			get overflowNode() { return pane._overflow; },
			get editorWidth() { return Math.max(0, pane._columnWidth - 2); },
			maxEditorHeight,
			openCode: (uri, line) => this._openCode(uri, line),
			setEditorHeight: (id, height) => {
				if (this._heights.get(id) !== height) {
					this._heights.set(id, height);
					this._schedule();
				}
			},
			hold: region => this._regions?.hold(region),
			release: () => this._regions?.release(),
			movesOf: region => this._movesOf(region),
			move: (region, direction) => this._move(region, direction),
		};
	}

	protected createEditor(parent: HTMLElement): void {
		this._root = append(parent, $('.core-view.algorithm-view', { tabindex: '-1' }));
		this._toolbar = append(this._root, $('.core-view-toolbar', { role: 'toolbar', 'aria-label': localize('toolbar', "Algorithm View") }));
		this._scroller = append(this._root, $('.core-view-scroller'));
		this._message = append(this._root, $('.core-view-message.over'));
		this._content = append(this._scroller, $('.algorithm-view-content'));
		this._notes = append(this._content, $('.algorithm-view-notes'));
		this._overflow = append(this._root, $('.core-view-overflow.monaco-editor'));
		this._register(addDisposableListener(this._scroller, EventType.SCROLL, () => {
			if (this.isVisible()) {
				this._scrollTop = this._scroller.scrollTop;
				this._scheduleRender();
			}
		}));
		for (const type of [EventType.MOUSE_WHEEL, EventType.MOUSE_DOWN, EventType.KEY_DOWN]) {
			this._register(addDisposableListener(this._scroller, type, () => this._from = this._moved = undefined, { passive: true, capture: true }));
		}
	}

	// --- the life of the pane

	override async setInput(input: AlgorithmViewInput, options: ICoreViewOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (!this._data.value) {
			this._start();
		}
		// For the names of the methods.
		this._symbolMapService.load();
		this._from = options?.from && { file: options.from.uri.toString(), line: options.from.line };
		this._schedule();
	}

	private _start(): void {
		const store = new DisposableStore();
		this._data.value = store;
		this._regions = store.add(this._instantiationService.createInstance(CoreRegions, true, undefined));
		store.add(this._regions.onDidChange(() => this._schedule()));
		store.add(autorun(reader => {
			this._marksService.marks.read(reader);
			this._reviewService.pendingFiles.read(reader);
			this._schedule();
		}));
		Promise.all([this._marksService.whenReady(), this._reviewService.whenReady()]).finally(() => {
			this._isReady = true;
			this._schedule();
		});
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		if (visible) {
			// Out of the window it loses that.
			this._scroller.scrollTop = this._scrollTop;
			this._schedule();
		}
	}

	override dispose(): void {
		// The code editors go before the texts they show.
		this._views.clearAndDisposeAll();
		super.dispose();
	}

	override focus(): void {
		super.focus();
		this._root.focus();
	}

	override layout(dimension: Dimension): void {
		this._dimension = dimension;
		this._root.style.width = `${dimension.width}px`;
		this._root.style.height = `${dimension.height}px`;
		this._schedule();
	}

	private _openCode(uri: URI, line: number): void {
		const options: ITextEditorOptions = { selection: { startLineNumber: line, startColumn: 1 }, pinned: true };
		this._editorService.openEditor({ resource: uri, options }, this.group);
	}

	/** Goes to the next or previous AI change. */
	goToChange(direction: 'next' | 'previous'): void {
		const changes = this._places.flatMap(({ region }, piece) => region.hunks.map((hunk): IChange => {
			return { piece, startLine: hunkLines(hunk, region.model).first, region, hunk };
		}));
		const next = neighbourChange(this._places.map(({ region }) => pieceOf(region)), changes, this._currentChange, direction);
		if (!next) {
			return;
		}
		this._currentChange = { file: next.region.uri.toString(), line: next.startLine };
		this._from = undefined;
		const place = this._places.find(({ region }) => region === next.region)!;
		this._scrollTo(place.top);
		this._render();
		const view = this._views.get(next.region.id);
		if (view) {
			AiReviewController.get(view.editor)?.reveal(next.hunk);
			// Its editor is as high as the code: what scrolls is the view.
			const top = place.top + regionHeaderHeight + view.editor.getTopForLineNumber(next.startLine) - view.editor.getScrollTop();
			this._scrollTo(Math.max(place.top, top - this._scroller.clientHeight / 3));
			this._scheduleRender();
		}
	}

	// --- the order

	/** The important code; AI changes elsewhere are only there for a while and stay next to it. */
	private _movable(): ICoreRegion[] {
		return this._places.map(({ region }) => region).filter(({ marks }) => marks.length);
	}

	private _movesOf(region: ICoreRegion): { readonly up: boolean; readonly down: boolean } | undefined {
		const movable = this._movable();
		const index = movable.indexOf(region);
		return index < 0 || movable.length < 2 ? undefined : { up: index > 0, down: index < movable.length - 1 };
	}

	private _move(region: ICoreRegion, direction: 'up' | 'down'): void {
		const movable = this._movable();
		const index = movable.indexOf(region);
		const other = index < 0 ? undefined : movable[direction === 'up' ? index - 1 : index + 1];
		if (!other) {
			return;
		}
		this._moved = region.id;
		const [first, second] = [region, other].map(({ marks }) => marks.map(({ id }) => id));
		this._marksService.moveBefore(direction === 'up' ? first : second, direction === 'up' ? second : first);
	}

	private async _resetOrder(): Promise<void> {
		const { confirmed } = await this._dialogService.confirm({
			message: localize('resetOrderQuestion', "Show the important code by file and line again?"),
			detail: localize('resetOrderDetail', "The order you arranged will be lost."),
			primaryButton: localize('orderByFile', "Order by File"),
		});
		if (confirmed) {
			await this._marksService.resetOrder();
		}
	}

	private _scrollTo(top: number): void {
		this._scroller.scrollTop = top - margin;
		this._scrollTop = this._scroller.scrollTop;
	}

	// --- from the data to the places

	private _schedule(): void {
		this._needsUpdate = true;
		this._scheduleRender();
	}

	private _scheduleRender(): void {
		if (!this._frame.value && this._root && this.isVisible()) {
			this._frame.value = scheduleAtNextAnimationFrame(getWindow(this._root), () => {
				this._frame.clear();
				if (this._needsUpdate) {
					this._needsUpdate = false;
					this._update();
				}
				this._render();
			});
		}
	}

	private _update(): void {
		const regions = inShownOrder((this._regions?.regions ?? []).map(region => ({ region, ...pieceOf(region) }))).map(({ region }) => region);
		// Without this the bar takes the place of the code it is measured with.
		this._renderToolbar(regions);
		const width = (this._scroller.clientWidth || this._dimension.width) - 2 * margin;
		this._columns = columnCount(width, gap, regions.length);
		const columnWidth = Math.floor((width - (this._columns - 1) * gap) / this._columns);
		const isNewWidth = columnWidth !== this._columnWidth;
		this._columnWidth = columnWidth;

		const notes = this._regions?.notes ?? [];
		this._noteStore.clear();
		reset(this._notes);
		for (const note of notes) {
			renderNote(this._notes, note, this._labelService.getUriLabel(note.uri, { relative: true }), this._host, this._marksService, this._noteStore, this._hoverService);
		}

		const lineHeight = codeLineHeight(this._configurationService);
		const isFirstOfFile = (index: number) => !index || regions[index - 1].uri.toString() !== regions[index].uri.toString();
		const heightOf = (region: ICoreRegion) => regionHeaderHeight + 2 + (this._heights.get(region.id) ?? estimateEditorHeight(region, lineHeight, maxEditorHeight));
		const before = new Map(this._places.map(place => [place.region.id, place]));
		const moved = this._moved !== undefined && this._places.length === regions.length && this._places.findIndex(({ region }) => region.id === this._moved) !== regions.findIndex(({ id }) => id === this._moved) ? this._moved : undefined;
		// Blocks that swap their places swap their columns as well.
		const columnsBefore = regions.map((region, index) => moved ? this._places[index].column : before.get(region.id)?.column);
		const columns = refillColumns(regions.map((region, index) => heightOf(region) + gap + (isFirstOfFile(index) ? headingHeight : 0)), this._columns, columnsBefore);
		const start = margin + (notes.length ? notes.length * noteHeight + gap : 0);
		const bottoms: number[] = Array.from({ length: this._columns }, () => start);
		this._places = regions.map((region, index): IPlace => {
			const column = columns[index];
			const isFirst = isFirstOfFile(index);
			const top = bottoms[column] + (isFirst ? headingHeight : 0);
			const height = heightOf(region);
			bottoms[column] = top + height + gap;
			return { region, column, top, height, isFirstOfFile: isFirst };
		});
		this._content.style.height = `${Math.max(0, ...bottoms) - gap + margin}px`;
		this._keepPlace(before, moved);
		if (moved) {
			this._moved = undefined;
		}
		this._renderHeadings();
		this._renderMessage(notes.length > 0);

		if (isNewWidth) {
			for (const [, view] of this._views) {
				view.layout();
			}
		}
		const ids = new Set(regions.map(region => region.id));
		for (const id of [...this._heights.keys()]) {
			if (!ids.has(id)) {
				this._heights.delete(id);
			}
		}
	}

	/** Scrolls so that what the user looks at stays where it is although the code above it changed. */
	private _keepPlace(before: ReadonlyMap<string, IPlace>, moved: string | undefined): void {
		const from = this._from;
		if (from) {
			const own = this._places.filter(({ region }) => region.uri.toString() === from.file).sort((a, b) => a.region.startLine - b.region.startLine);
			const place = own.findLast(({ region }) => region.startLine <= from.line) ?? own[0];
			if (place) {
				const isVisible = place.top >= this._scrollTop && place.top + Math.min(place.height, 100) <= this._scrollTop + this._scroller.clientHeight;
				if (!isVisible) {
					this._scrollTo(place.top - (place.isFirstOfFile ? headingHeight : 0));
				}
				return;
			}
		}
		const focused = [...this._views].find(([, view]) => view.editor.hasWidgetFocus())?.[0];
		const anchor = moved ?? focused ?? [...before.values()].find(place => place.top + place.height > this._scrollTop && this._places.some(({ region }) => region.id === place.region.id))?.region.id;
		const old = anchor && before.get(anchor);
		const now = anchor && this._places.find(({ region }) => region.id === anchor);
		if (old && now && old.top !== now.top && (moved || this._scrollTop > 0)) {
			this._scroller.scrollTop = this._scrollTop + now.top - old.top;
			this._scrollTop = this._scroller.scrollTop;
		}
	}

	// --- drawing

	private _leftOf(column: number): number {
		return margin + column * (this._columnWidth + gap);
	}

	private _render(): void {
		const top = this._scroller.scrollTop - overscan;
		const bottom = this._scroller.scrollTop + this._scroller.clientHeight + overscan;
		const shown = new Map(this._places.filter(place => place.top < bottom && place.top + place.height > top || this._views.get(place.region.id)?.editor.hasWidgetFocus()).map(place => [place.region.id, place]));
		for (const [id, view] of [...this._views]) {
			if (!shown.has(id)) {
				if (view.editor.hasWidgetFocus()) {
					this._root.focus();
				}
				this._views.deleteAndDispose(id);
			}
		}
		let before: Element = this._notes;
		for (const [id, place] of shown) {
			let view = this._views.get(id);
			if (!view) {
				view = this._instantiationService.createInstance(RegionView, this._host);
				this._views.set(id, view);
			}
			if (before.nextElementSibling !== view.domNode) {
				// In the order in which the code is read, for the Tab key.
				const active = this._root.ownerDocument.activeElement;
				before.after(view.domNode);
				if (isHTMLElement(active) && view.domNode.contains(active)) {
					active.focus({ preventScroll: true });
				}
			}
			before = view.domNode;
			const { style } = view.domNode;
			style.left = `${this._leftOf(place.column)}px`;
			style.top = `${place.top}px`;
			style.width = `${this._columnWidth}px`;
			style.height = `${place.height}px`;
			view.update(place.region);
		}
	}

	private _renderHeadings(): void {
		this._headings.clear();
		for (const place of this._places) {
			if (place.isFirstOfFile) {
				const { uri } = place.region;
				const heading = addButton(this._content, 'algorithm-view-file', this._labelService.getUriLabel(uri, { relative: true }), localize('openFile', "Open in the editor view"), () => this._openCode(uri, place.region.startLine), this._headings, this._hoverService);
				heading.style.left = `${this._leftOf(place.column)}px`;
				heading.style.top = `${place.top - headingHeight}px`;
				heading.style.maxWidth = `${this._columnWidth}px`;
				this._headings.add({ dispose: () => heading.remove() });
			}
		}
	}

	private _renderToolbar(regions: readonly ICoreRegion[]): void {
		const store = this._toolbarStore;
		const hadFocus = isHTMLElement(this._root.ownerDocument.activeElement) && this._toolbar.contains(this._root.ownerDocument.activeElement);
		store.clear();
		reset(this._toolbar);
		renderViewSwitch(this._toolbar, CoreViewCommandId.ShowAlgorithms, this._commandService, store, this._hoverService);
		const marks = regions.reduce((sum, region) => sum + region.marks.length, 0);
		append(this._toolbar, $('span.core-view-hint.marks')).textContent = marks === 1 ? localize('oneMark', "1 piece of important code") : localize('marks', "{0} pieces of important code", marks);
		if (regions.some(region => region.marks.some(({ order }) => order !== undefined))) {
			addButton(this._toolbar, 'text', localize('orderByFile', "Order by File"), localize('orderByFileTip', "Show the important code by file and line again"), () => this._resetOrder(), store, this._hoverService);
		}
		append(this._toolbar, $('.core-view-space'));
		renderReviewGroup(this._toolbar, regions.reduce((sum, region) => sum + region.hunks.length, 0), direction => this.goToChange(direction), this._commandService, store, this._hoverService);
		if (hadFocus) {
			this._root.focus();
		}
	}

	private _renderMessage(hasNotes: boolean): void {
		const isEmpty = this._isReady && !hasNotes && !this._places.length && !this._marksService.marks.get().length && !this._reviewService.pendingFiles.get().length;
		this._message.textContent = isEmpty ? localize('nothing', "No important code yet. Select code in the editor and choose Mark as Important Code in the context menu.") : '';
		this._message.classList.toggle('empty', !isEmpty);
	}
}

function pieceOf({ uri, startLine, endLine, marks }: ICoreRegion): IShownPiece & { readonly endLine: number } {
	const orders = marks.flatMap(({ order }) => order ?? []);
	return { file: uri.toString(), startLine, endLine, order: orders.length ? Math.min(...orders) : undefined };
}
