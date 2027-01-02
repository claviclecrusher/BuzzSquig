/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, addDisposableListener, append, EventType, isHTMLElement, reset } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { hunkLines } from '../../aiReview/browser/aiReviewController.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { columnCount, inShownOrder, IShownPiece, neighbourChange, refillColumns } from '../common/algorithmLayout.js';
import { algorithmViewEditorId, ICoreMarksService, ICoreProjectService, ICoreSymbolMapService } from '../common/coreView.js';
import { changesIn, CoreRegions, ICoreRegion } from './coreRegions.js';
import { ProjectViewPane } from './projectViewPane.js';
import { addButton, estimateEditorHeight, IRegionHost, regionHeaderHeight, RegionView, renderNote } from './coreViewBlocks.js';
import { AlgorithmViewInput, ICoreViewOptions } from './coreViewInput.js';
import { codeLineHeight, ProjectButton, renderReviewGroup } from './coreViewToolbar.js';

/** Registered by the AI Assist extension. */
const recommendCommand = '_aiAssist.recommendImportantCode';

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
export class AlgorithmViewPane extends ProjectViewPane<RegionView> {

	static readonly ID = algorithmViewEditorId;

	private _content!: HTMLElement;
	private _notes!: HTMLElement;
	private _recommendButton!: HTMLButtonElement;

	private _isReady = false;
	private _isRecommending = false;
	private _places: readonly IPlace[] = [];
	private _columns = 1;
	private _columnWidth = 0;
	private readonly _headings = this._register(new DisposableStore());
	private readonly _noteStore = this._register(new DisposableStore());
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
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@IAiReviewService reviewService: IAiReviewService,
		@IEditorService editorService: IEditorService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService commandService: ICommandService,
		@ILabelService private readonly _labelService: ILabelService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
		@IDialogService private readonly _dialogService: IDialogService,
		@INotificationService private readonly _notificationService: INotificationService,
	) {
		super(AlgorithmViewPane.ID, group, telemetryService, themeService, storageService, editorService, reviewService, commandService);
		const pane = this;
		this._host = {
			get overflowNode() { return pane._overflow; },
			get editorWidth() { return Math.max(0, pane._columnWidth - 2); },
			maxEditorHeight,
			openCode: (uri, line) => this._openCode(uri, line),
			setEditorHeight: (id, height) => this._setEditorHeight(id, height),
			hold: region => this._regions?.hold(region),
			release: () => this._regions?.release(),
			movesOf: region => this._movesOf(region),
			move: (region, direction) => this._move(region, direction),
		};
	}

	protected createEditor(parent: HTMLElement): void {
		this._createParts(parent, localize('toolbar', "Algorithm View"));
		this._root.classList.add('algorithm-view');
		this._message.classList.add('over', 'empty');
		append(this._message, $('div')).textContent = localize('nothing', "No important code yet. Select code in the editor and choose Mark as Important Code in the context menu, or have the AI recommend some.");
		this._recommendButton = this._addRecommendButton(this._message, 'text.primary', localize('recommendCode', "Recommend Important Code"), this._store);
		this._content = append(this._scroller, $('.algorithm-view-content'));
		this._notes = append(this._content, $('.algorithm-view-notes'));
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
		this._projectService.load(options?.from?.uri);
		this._from = options?.from && { file: options.from.uri.toString(), line: options.from.line };
		this._schedule();
	}

	private _start(): void {
		const store = new DisposableStore();
		this._data.value = store;
		this._regions = store.add(this._instantiationService.createInstance(CoreRegions, true, undefined));
		store.add(this._regions.onDidChange(() => this._schedule()));
		store.add(autorun(reader => {
			this._projectService.current.read(reader);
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
		}
	}

	/** Goes to the next or previous AI change. With `keepsFocus` the user can go on typing where they are, such as in the chat. */
	goToChange(direction: 'next' | 'previous', keepsFocus = false): void {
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
			this._revealChange(view.editor, next.hunk, keepsFocus);
			// Its editor is as high as the code: what scrolls is the view.
			const top = place.top + regionHeaderHeight + view.editor.getTopForLineNumber(next.startLine) - view.editor.getScrollTop();
			this._scrollTo(Math.max(place.top, top - this._scroller.clientHeight / 3));
			this._scheduleRender();
		}
	}

	// --- recommendations

	private _addRecommendButton(parent: HTMLElement, kind: string, label: string, store: DisposableStore): HTMLButtonElement {
		const button = addButton(parent, kind, label, localize('recommendTip', "Have the AI read the documents and code of the project and recommend important code to choose from, with the model for summaries"), () => this._recommend(), store, this._hoverService);
		button.disabled = this._isRecommending;
		return button;
	}

	/** The assistant shows what it recommends and marks what the user chooses of it. */
	private async _recommend(): Promise<void> {
		if (!CommandsRegistry.getCommand(recommendCommand)) {
			this._notificationService.warn(localize('noAssistant', "AI Assist does not run here, so nothing can be recommended."));
			return;
		}
		this._isRecommending = true;
		this._schedule();
		try {
			await this._marksService.whenReady();
			const known = this._marksService.marks.get().filter(({ uri, isLost }) => !isLost && this._projectService.contains(uri)).map(({ uri, startLine, endLine, note }) => ({ uri, startLine, endLine, note }));
			await this._commandService.executeCommand(recommendCommand, known);
		} catch (error) {
			this._notificationService.error(error);
		} finally {
			this._isRecommending = false;
			this._schedule();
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

	protected _update(): void {
		const regions = inShownOrder((this._regions?.regions ?? []).map(region => ({ region, ...pieceOf(region) }))).map(({ region }) => region);
		// Without this the bar takes the place of the code it is measured with.
		this._fillToolbar(store => this._fillAlgorithmToolbar(regions, store));
		const width = (this._scroller.clientWidth || this._dimension.width) - 2 * margin;
		this._columns = columnCount(width, gap, regions.length);
		const columnWidth = Math.floor((width - (this._columns - 1) * gap) / this._columns);
		const isNewWidth = columnWidth !== this._columnWidth;
		this._columnWidth = columnWidth;

		const notes = this._regions?.notes ?? [];
		this._noteStore.clear();
		reset(this._notes);
		for (const note of notes) {
			renderNote(this._notes, note, this._labelService.getUriLabel(note.uri, { relative: true }), this._marksService, this._noteStore, this._hoverService);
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
		this._renderMessage();

		if (isNewWidth) {
			for (const [, view] of this._views) {
				view.layout();
			}
		}
		this._forgetHeightsExcept(regions);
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

	protected _render(): void {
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

	private _fillAlgorithmToolbar(regions: readonly ICoreRegion[], store: DisposableStore): void {
		store.add(this._instantiationService.createInstance(ProjectButton, this._toolbar));
		const marks = regions.reduce((sum, region) => sum + region.marks.length, 0);
		append(this._toolbar, $('span.core-view-hint.marks')).textContent = marks === 1 ? localize('oneMark', "1 piece of important code") : localize('marks', "{0} pieces of important code", marks);
		if (regions.some(region => region.marks.some(({ order }) => order !== undefined))) {
			addButton(this._toolbar, 'text', localize('orderByFile', "Order by File"), localize('orderByFileTip', "Show the important code by file and line again"), () => this._resetOrder(), store, this._hoverService);
		}
		if (!this._isEmpty()) {
			this._addRecommendButton(this._toolbar, 'text', localize('recommend', "Recommend"), store);
		}
		append(this._toolbar, $('.core-view-space'));
		renderReviewGroup(this._toolbar, regions.reduce((sum, region) => sum + changesIn(region), 0), direction => this.goToChange(direction), this._reviewService, this._projectService, store, this._hoverService);
	}

	/** There is neither important code nor an AI change in the project, also none that is still loaded or was lost. Code in files that another branch has does not count. */
	private _isEmpty(): boolean {
		return this._isReady && !!this._regions && !this._regions.isLoading && !this._regions.regions.length && !this._regions.notes.length;
	}

	private _renderMessage(): void {
		this._message.classList.toggle('empty', !this._isEmpty());
		this._recommendButton.disabled = this._isRecommending;
	}
}

function pieceOf({ uri, startLine, endLine, marks }: ICoreRegion): IShownPiece & { readonly endLine: number } {
	const orders = marks.flatMap(({ order }) => order ?? []);
	return { file: uri.toString(), startLine, endLine, order: orders.length ? Math.min(...orders) : undefined };
}
