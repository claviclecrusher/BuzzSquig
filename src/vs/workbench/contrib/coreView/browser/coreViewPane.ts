/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import './media/coreView.css';
import { $, addDisposableListener, append, Dimension, EventType, getWindow, isHTMLElement, reset, scheduleAtNextAnimationFrame } from '../../../../base/browser/dom.js';
import { IMouseWheelEvent, StandardWheelEvent } from '../../../../base/browser/mouseEvent.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableMap, DisposableStore, IDisposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import { clamp } from '../../../../base/common/numbers.js';
import { URI } from '../../../../base/common/uri.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ITextEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AiReviewController, hunkLines } from '../../aiReview/browser/aiReviewController.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { compareMarks, neighbourMark } from '../common/coreMarks.js';
import { coreViewEditorId, CoreViewCommandId, ICoreSymbolMapService, SymbolMapState } from '../common/coreView.js';
import { Direction, ILayout, IPlacedNode, IRoute, layoutNested, Point, routeAcross, routeLines, routeRows } from '../common/coreViewLayout.js';
import { callLines, containerOf, groupByShown, Structure } from '../common/structure.js';
import { buildCoreGraph, CoreGraph, fileName, ICoreCall, StructureChange } from '../common/symbolMap.js';
import { addButton, blockEditorWidth, BlockView, containerSize, ContainerView, estimateEditorHeight, IBlock, IBlockHost, iconButton, IContainerBlock, isBackground, maxEditorHeight, rowOf, sizeOf } from './coreViewBlocks.js';
import { CoreViewInput, ICoreViewOptions } from './coreViewInput.js';
import { codeLineHeight, renderReviewGroup, renderViewSwitch } from './coreViewToolbar.js';
import { CoreChanges } from './coreChanges.js';
import { CoreRegions, ICoreNote, ICoreRegion } from './coreRegions.js';

const margin = 32;
const minZoom = 0.2;
/** Below it code cannot be read. */
const minReadableZoom = 0.7;
const maxZoom = 2;
/** Blocks this far outside of the visible part are there already. */
const overscan = 400;
const maxLabelLength = 28;
const svgNamespace = 'http://www.w3.org/2000/svg';

/** The blocks of a depth are over the lines between them, and those are over the blocks around them. Lines of relations cross all of these. */
const relationDepth = -1;
const relationLayer = 1000;
const blockLayer = 1001;
const selectionLayer = 1002;
const relationsKey = 'coreView.showsRelations';
const directionKey = 'coreView.direction';
/** The height that a closed block has for each line at its side. */
const lineHeight = 18;

interface ILine {
	readonly kind: 'call' | 'has' | 'inherits';
	readonly route: IRoute;
	readonly label: string;
	readonly change?: StructureChange;
	/** The blocks at this depth hide the line, those around them do not. */
	readonly depth: number;
}

/** The folders, files, classes and functions of the project as a block diagram of what calls what, with the important and the changed code. */
export class CoreViewPane extends EditorPane {

	static readonly ID = coreViewEditorId;

	private _root!: HTMLElement;
	private _toolbar!: HTMLElement;
	private _message!: HTMLElement;
	private _scroller!: HTMLElement;
	private _canvas!: HTMLElement;
	private _content!: HTMLElement;
	/** The lines between the blocks at each depth, from the outside. */
	private readonly _svgs: SVGSVGElement[] = [];
	/** The lines of what is selected, over the blocks. */
	private _selectionSvg!: SVGSVGElement;
	private _overflow!: HTMLElement;

	private readonly _data = this._register(new MutableDisposable<DisposableStore>());
	private _changes: CoreChanges | undefined;
	private _regions: CoreRegions | undefined;
	private _graph = CoreGraph.empty;
	private _structure = new Structure(CoreGraph.empty, () => undefined);
	private _graphKey: { readonly structure: unknown; readonly shown: string } | undefined;
	/** The folders and files that are open. */
	private _open = new Set<string>();
	/** The user chose what is open; a map that comes later does not change it. */
	private _isChosen = false;
	private _from: { readonly file: string; readonly line: number } | undefined;
	/** The class or function whose calls are shown one by one. */
	private _selected: { readonly node: string; readonly member?: string } | undefined;
	private _showsRelations: boolean;
	private _direction: Direction;
	private readonly _allMembers = new Set<string>();
	private readonly _heights = new Map<string, number>();

	private _blocks = new Map<string, IBlock>();
	private _containers = new Map<string, IContainerBlock>();
	private _lines: readonly ILine[] = [];
	private _selectedLines: readonly { readonly points: readonly Point[]; readonly change?: StructureChange }[] = [];
	private _layout: ILayout = { nodes: new Map(), width: 0, height: 0 };
	private readonly _views = this._register(new DisposableMap<string, BlockView>());
	private readonly _containerViews = this._register(new DisposableMap<string, ContainerView>());
	private readonly _toolbarStore = this._register(new DisposableStore());
	private readonly _frame = this._register(new MutableDisposable<IDisposable>());
	private _needsUpdate = false;
	/** The block to bring into view with the next update. */
	private _reveal: { readonly id: string; readonly change?: { readonly region: ICoreRegion; readonly hunk: DetailedLineRangeMapping } } | undefined;
	/** The block that was brought into view, until the user moves on. Blocks grow when their code arrives, and it stays in view. */
	private _revealed: string | undefined;
	/** The block that stays where it is on the screen when the others move. */
	private _anchor: string | undefined;
	private readonly _zoom = observableValue(this, 1);
	private _dimension = new Dimension(0, 0);
	private _currentChange: { readonly file: string; readonly line: number } | undefined;
	private readonly _host: IBlockHost & { toggle(id: string): void };

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService private readonly _storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IEditorService private readonly _editorService: IEditorService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService private readonly _commandService: ICommandService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
	) {
		super(CoreViewPane.ID, group, telemetryService, themeService, _storageService);
		this._showsRelations = _storageService.getBoolean(relationsKey, StorageScope.PROFILE, false);
		this._direction = _storageService.get(directionKey, StorageScope.PROFILE) === 'down' ? 'down' : 'right';
		const pane = this;
		this._host = {
			get overflowNode() { return pane._overflow; },
			editorWidth: blockEditorWidth,
			maxEditorHeight,
			openCode: (uri, line) => this._openCode(uri, line),
			openRemoved: (uri, line) => {
				const hunk = this._reviewService.getFile(uri)?.hunks.get().find(({ original }) => original.contains(line));
				this._openCode(uri, hunk?.modified.startLineNumber ?? 1);
			},
			toggle: id => {
				const open = new Set(this._open);
				if (!open.delete(id)) {
					open.add(id);
				}
				this._choose(id, open);
			},
			select: (node, member) => {
				this._select({ node, member });
				this._anchor = node;
			},
			toggleMembers: id => {
				if (!this._allMembers.delete(id)) {
					this._allMembers.add(id);
				}
				this._anchor = id;
				this._schedule();
			},
			editorHeight: region => this._heights.get(region.id) ?? estimateEditorHeight(region, codeLineHeight(this._configurationService), maxEditorHeight),
			setEditorHeight: (id, height) => {
				if (this._heights.get(id) !== height) {
					this._heights.set(id, height);
					this._schedule();
				}
			},
			hold: region => this._regions?.hold(region),
			release: () => this._regions?.release(),
		};
	}

	protected createEditor(parent: HTMLElement): void {
		this._root = append(parent, $('.core-view', { tabindex: '-1' }));
		this._toolbar = append(this._root, $('.core-view-toolbar', { role: 'toolbar', 'aria-label': localize('toolbar', "Structure View") }));
		this._scroller = append(this._root, $('.core-view-scroller'));
		this._message = append(this._root, $('.core-view-message'));
		this._canvas = append(this._scroller, $('.core-view-canvas'));
		this._content = append(this._canvas, $('.core-view-content'));
		this._selectionSvg = this._createSvg(selectionLayer);
		this._selectionSvg.append(this._marker('core-view-call', 'M3 1L13 6L3 11Z', 12), this._marker('core-view-has', 'M1 6L7 2L13 6L7 10Z'), this._marker('core-view-inherits', 'M1 6L12 1L12 11Z'));
		this._selectionSvg.append(...['selected-call', 'added', 'removed'].map(kind => this._marker(`core-view-${kind}`, 'M3 1L13 6L3 11Z', 12)));
		this._selectionSvg.classList.add('of-selection');
		// Lists and hovers of the code editors. Not in the zoomed part, where they would be misplaced.
		this._overflow = append(this._root, $('.core-view-overflow.monaco-editor'));

		this._register(addDisposableListener(this._scroller, EventType.SCROLL, () => this._scheduleRender()));
		for (const type of [EventType.MOUSE_WHEEL, EventType.MOUSE_DOWN, EventType.KEY_DOWN]) {
			this._register(addDisposableListener(this._root, type, () => this._revealed = undefined, { passive: true, capture: true }));
		}
		this._register(addDisposableListener(this._scroller, EventType.MOUSE_WHEEL, (event: IMouseWheelEvent) => {
			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				event.stopPropagation();
				const { deltaY } = new StandardWheelEvent(event);
				this._setZoom(this._zoom.get() * Math.pow(1.1, clamp(deltaY, -3, 3)), event);
			}
		}, { passive: false, capture: true }));
		this._register(addDisposableListener(this._root, EventType.KEY_DOWN, event => {
			const isInEditor = isHTMLElement(event.target) && event.target.closest('.monaco-editor');
			if (this._selected && !isInEditor && new StandardKeyboardEvent(event).equals(KeyCode.Escape)) {
				event.stopPropagation();
				this._select(undefined);
			}
		}));
		this._register(addDisposableListener(this._scroller, EventType.MOUSE_DOWN, event => this._startDrag(event)));
	}

	private _createSvg(layer: number): SVGSVGElement {
		const svg = this._content.appendChild(this._root.ownerDocument.createElementNS(svgNamespace, 'svg'));
		svg.classList.add('core-view-lines');
		svg.style.zIndex = String(layer);
		svg.setAttribute('aria-hidden', 'true');
		return svg;
	}

	/** `end` is the place in the shape that is at the end of the line. */
	private _marker(id: string, path: string, end = 1): SVGMarkerElement {
		const marker = this._root.ownerDocument.createElementNS(svgNamespace, 'marker');
		for (const [name, value] of Object.entries({ id, viewBox: '0 0 14 12', refX: String(end), refY: '6', markerWidth: '14', markerHeight: '12', orient: 'auto', markerUnits: 'userSpaceOnUse' })) {
			marker.setAttribute(name, value);
		}
		const shape = this._root.ownerDocument.createElementNS(svgNamespace, 'path');
		shape.setAttribute('d', path);
		marker.append(shape);
		return marker;
	}

	private _startDrag(event: MouseEvent): void {
		if (event.button !== 0 && event.button !== 1 || !isBackground(event.target)) {
			return;
		}
		const bounds = this._scroller.getBoundingClientRect();
		if (event.clientX > bounds.left + this._scroller.clientWidth || event.clientY > bounds.top + this._scroller.clientHeight) {
			return; // on a scroll bar
		}
		event.preventDefault();
		this._root.focus();
		const start = { x: event.clientX + this._scroller.scrollLeft, y: event.clientY + this._scroller.scrollTop };
		const store = new DisposableStore();
		const window = getWindow(this._root);
		this._scroller.classList.add('dragging');
		store.add(addDisposableListener(window, EventType.MOUSE_MOVE, move => {
			this._scroller.scrollLeft = start.x - move.clientX;
			this._scroller.scrollTop = start.y - move.clientY;
		}));
		store.add(addDisposableListener(window, EventType.MOUSE_UP, up => {
			if (Math.hypot(up.clientX - event.clientX, up.clientY - event.clientY) < 3) {
				this._select(undefined);
			}
			this._scroller.classList.remove('dragging');
			store.dispose();
		}));
	}

	// --- the life of the pane

	override async setInput(input: CoreViewInput, options: ICoreViewOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (!this._data.value) {
			this._start();
		}
		this._symbolMapService.load();
		const from = options?.from;
		if (from) {
			const file = from.uri.toString();
			if (file !== this._from?.file) {
				this._isChosen = false;
			}
			this._from = { file, line: from.line };
			this._reveal = this._blockOfOrigin();
		}
		this._schedule();
	}

	private _start(): void {
		const store = new DisposableStore();
		this._data.value = store;
		this._changes = store.add(this._instantiationService.createInstance(CoreChanges));
		this._regions = store.add(this._instantiationService.createInstance(CoreRegions, false, this._changes));
		store.add(this._regions.onDidChange(() => this._schedule()));
		store.add(autorun(reader => {
			this._symbolMapService.state.read(reader);
			this._changes?.structure.read(reader);
			this._changes?.edited.read(reader);
			this._reviewService.pendingFiles.read(reader);
			this._zoom.read(reader);
			this._schedule();
		}));
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		if (visible) {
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

	// --- what is open

	private _blockOfOrigin(): { id: string } | undefined {
		if (!this._from) {
			return undefined;
		}
		const id = this._graph.nodeAt(this._from.file, this._from.line)?.id ?? containerOf(this._from.file);
		return this._graph.nodes.has(id) || this._structure.containers.has(id) ? { id } : undefined;
	}

	private _choose(anchor: string | undefined, open: Set<string>): void {
		this._open = open;
		this._isChosen = true;
		this._anchor = anchor;
		this._schedule();
	}

	private _select(selected: { readonly node: string; readonly member?: string } | undefined): void {
		if (this._selected?.node !== selected?.node || this._selected?.member !== selected?.member) {
			this._selected = selected;
			this._schedule();
		}
	}

	/** Opens the folders and the file around a block. */
	private _openAround(id: string): void {
		const node = this._graph.nodes.get(id);
		if (node) {
			this._open = new Set([...this._open, ...this._structure.pathTo(node.file)]);
			this._isChosen = true;
		}
	}

	private _openCode(uri: URI, line: number): void {
		const options: ITextEditorOptions = { selection: { startLineNumber: line, startColumn: 1 }, pinned: true };
		this._editorService.openEditor({ resource: uri, options }, this.group);
	}

	/** Goes to the next or previous AI change, by file: where a block is depends on what is open. */
	goToChange(direction: 'next' | 'previous'): void {
		const changes = (this._regions?.regions ?? []).filter(region => this._graph.nodes.has(this._nodeOf(region))).flatMap(region => region.hunks.map(hunk => {
			const { first, last } = hunkLines(hunk, region.model);
			return { file: region.uri.toString(), startLine: first, endLine: last, region, hunk };
		})).sort(compareMarks);
		const from = this._focusedLine() ?? this._currentChange;
		const next = neighbourMark(changes, from?.file, from?.line ?? 0, direction);
		if (!next) {
			return;
		}
		this._currentChange = { file: next.file, line: next.startLine };
		const id = this._nodeOf(next.region);
		this._openAround(id);
		if (this._zoom.get() < minReadableZoom) {
			this._setZoom(1);
		}
		this._reveal = { id, change: next };
		this._schedule();
	}

	/** Where the cursor is, in the code of a block. */
	private _focusedLine(): { readonly file: string; readonly line: number } | undefined {
		for (const [, view] of this._views) {
			const editor = view.focusedEditor;
			if (editor) {
				return { file: editor.getModel()!.uri.toString(), line: editor.getPosition()!.lineNumber };
			}
		}
		return undefined;
	}

	// --- from the data to the diagram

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
		const regions = this._regions?.regions ?? [];
		const notes = this._regions?.notes ?? [];
		this._updateGraph(regions, notes);
		const { _graph: graph } = this;
		const changes = this._changes?.structure.get().changes ?? new Map<string, StructureChange>();
		const edited = this._changes?.edited.get() ?? new Set<string>();

		const structure = this._structure;
		if (!this._isChosen) {
			// A single folder alone would say nothing.
			this._open = new Set([...structure.tops.length === 1 ? structure.tops : [], ...this._from ? structure.pathTo(this._from.file) : []]);
		}
		if (this._selected && !graph.nodes.has(this._selected.node)) {
			this._selected = undefined;
		}
		const known = new Map<string, string>();
		const shownFor = (node: string) => {
			let shown = known.get(node);
			if (shown === undefined) {
				known.set(node, shown = structure.shownFor(node, this._open));
			}
			return shown;
		};
		const { selected, single, related, rest } = this._splitCalls(shownFor);

		const regionsOf = groupByShown(regions.filter(region => graph.nodes.has(this._nodeOf(region))), region => shownFor(this._nodeOf(region)));
		const notesOf = groupByShown(notes.filter(note => graph.nodes.has(note.nodeId)), note => shownFor(note.nodeId));
		const changesOf = this._countChanges(shownFor);
		this._blocks = new Map();
		this._containers = new Map();
		for (const id of structure.shown(this._open)) {
			const container = structure.containers.get(id);
			if (container) {
				const inside = regionsOf.get(id) ?? [];
				this._containers.set(id, {
					container,
					isOpen: this._open.has(id),
					isRelated: related.has(id),
					change: container.kind === 'file' ? changes.get(container.uri) : undefined,
					added: changesOf.get(id)?.added ?? 0,
					removed: changesOf.get(id)?.removed ?? 0,
					important: inside.filter(region => region.marks.length).length,
					aiChanges: inside.reduce((sum, region) => sum + region.hunks.length, 0) + (notesOf.get(id) ?? []).filter(note => note.cells).length,
					uncommitted: inside.filter(region => region.own.length).length,
				});
			} else {
				this._blocks.set(id, {
					node: graph.nodes.get(id)!,
					regions: regionsOf.get(id) ?? [],
					notes: notesOf.get(id) ?? [],
					changes,
					edited,
					showsAllMembers: this._allMembers.has(id),
					selected,
					related,
				});
			}
		}

		const before = this._layout;
		const zoom = this._zoom.get();
		// By all calls, so that the blocks stay where they are when something is selected.
		const direction = this._direction;
		const allCalls = callLines(graph.calls.map(call => ({ ...call, change: undefined })), structure, shownFor);
		const outgoing = groupByShown(allCalls, ({ from }) => from);
		const incoming = groupByShown(allCalls, ({ to }) => to);
		const sizeOfContainer = (id: string) => direction === 'down' ? containerSize : {
			width: containerSize.width,
			height: Math.max(containerSize.height, (Math.max(outgoing.get(id)?.length ?? 0, incoming.get(id)?.length ?? 0) + 1) * lineHeight),
		};
		this._layout = layoutNested(
			structure.tops,
			id => this._open.has(id) ? structure.containers.get(id)?.children : undefined,
			id => this._blocks.has(id) ? sizeOf(this._blocks.get(id)!, this._host) : sizeOfContainer(id),
			allCalls,
			(direction === 'down' ? this._dimension.width : this._scroller.clientHeight) / zoom - 2 * margin,
			direction,
		);
		const relations = this._showsRelations ? graph.edges.filter(edge => this._blocks.has(edge.from) && this._blocks.has(edge.to)) : [];
		// What changes is over the rest.
		const calls = callLines(rest, structure, shownFor).sort((a, b) => Number(!!a.change) - Number(!!b.change));
		const routes = routeLines([...calls, ...relations], this._layout.nodes, direction);
		this._lines = [
			...calls.map(({ from, count, change }, index): ILine => ({ kind: 'call', route: routes[index], label: `${change === 'added' ? '+' : change === 'removed' ? '\u2212' : ''}${count}`, change, depth: structure.depthOf(from) })),
			...relations.map(({ kind, label }, index): ILine => ({ kind, route: routes[calls.length + index], label, depth: relationDepth })),
		];
		const obstacles = [...this._layout.nodes.values()].filter(({ id }) => !this._open.has(id));
		this._selectedLines = single.map(({ from, to, fromMember, toMember, change }, index) => {
			const row = (id: string, member: string | undefined) => this._blocks.has(id) ? rowOf(this._blocks.get(id)!, member) : 20;
			const [start, stop] = [this._layout.nodes.get(from)!, this._layout.nodes.get(to)!];
			const [startRow, stopRow] = [row(from, fromMember), row(to, toMember)];
			return { points: direction === 'down' ? routeRows(start, startRow, stop, stopRow, index) : routeAcross(start, startRow, stop, stopRow, index, obstacles), change };
		});
		const depth = Math.max(0, ...this._lines.map(line => line.depth === relationDepth ? 0 : line.depth));
		while (this._svgs.length <= depth + 1) {
			this._svgs.push(this._createSvg(this._svgs.length ? 2 * this._svgs.length - 1 : relationLayer));
		}
		this._applySize();
		this._keepPlace(before);
		this._renderToolbar();
		this._renderMessage();
		const ids = new Set(regions.map(region => region.id));
		for (const id of [...this._heights.keys()]) {
			if (!ids.has(id)) {
				this._heights.delete(id);
			}
		}
	}

	/** How many classes and functions are added and removed in each block. A class counts as one, with all that is in it. */
	private _countChanges(shownFor: (node: string) => string): Map<string, { added: number; removed: number }> {
		const counts = new Map<string, { added: number; removed: number }>();
		const changes = this._changes?.structure.get().changes;
		if (!changes?.size) {
			return counts;
		}
		for (const node of this._graph.nodes.values()) {
			const changed = node.kind === 'class' && node.change ? [node.change] : node.members.flatMap(({ id }) => changes.get(id) ?? []);
			if (changed.length) {
				const shown = shownFor(node.id);
				const count = counts.get(shown) ?? { added: 0, removed: 0 };
				counts.set(shown, count);
				changed.forEach(change => count[change]++);
			}
		}
		return counts;
	}

	/** The block for a region. The symbol map can be older than the region. */
	private _nodeOf(region: ICoreRegion): string {
		return this._graph.nodes.has(region.nodeId) ? region.nodeId : region.uri.toString();
	}

	/** Takes the calls of what is selected, one by one between what is shown, out of all others. */
	private _splitCalls(shownFor: (node: string) => string): { selected: string | undefined; single: ICoreCall[]; related: Set<string>; rest: readonly ICoreCall[] } {
		const selection = this._selected;
		const related = new Set<string>();
		if (!selection) {
			return { selected: undefined, single: [], related, rest: this._graph.calls };
		}
		const rest: ICoreCall[] = [];
		const single = new Map<string, ICoreCall>();
		const isSelected = (node: string, member: string | undefined) => node === selection.node && (!selection.member || member === selection.member);
		for (const call of this._graph.calls) {
			const isFrom = isSelected(call.from, call.fromMember);
			if (!isFrom && !isSelected(call.to, call.toMember)) {
				rest.push(call);
				continue;
			}
			const [from, to] = [shownFor(call.from), shownFor(call.to)];
			const shown: ICoreCall = { from, to, count: call.count, change: call.change, fromMember: from === call.from ? call.fromMember : undefined, toMember: to === call.to ? call.toMember : undefined };
			if (from === to && shown.fromMember === shown.toMember) {
				continue;
			}
			single.set([from, shown.fromMember, to, shown.toMember, call.change].join('\n'), shown);
			related.add(isFrom ? shown.toMember ?? to : shown.fromMember ?? from);
		}
		return { selected: selection.member ?? selection.node, single: [...single.values()], related, rest };
	}

	private _updateGraph(regions: readonly ICoreRegion[], notes: readonly ICoreNote[]): void {
		const structure = this._changes?.structure.get();
		if (!structure) {
			return;
		}
		const alsoShown = new Set([...regions, ...notes].filter(({ nodeId, uri }) => nodeId === uri.toString()).map(({ nodeId }) => nodeId));
		const shown = [...alsoShown].sort().join('\n');
		if (this._graphKey?.structure === structure && this._graphKey.shown === shown) {
			return;
		}
		const isFirst = !this._graph.nodes.size;
		this._graphKey = { structure, shown };
		this._graph = buildCoreGraph(structure.files, structure.calls, alsoShown, structure.changes);
		this._structure = new Structure(this._graph, file => {
			const folder = this._workspaceService.getWorkspaceFolder(URI.parse(file));
			return folder ? { uri: folder.uri.toString(), name: folder.name } : undefined;
		});
		if (isFirst) {
			this._reveal ??= this._blockOfOrigin();
		}
	}

	private _applySize(): void {
		const zoom = this._zoom.get();
		const width = this._layout.width + 2 * margin;
		const height = this._layout.height + 2 * margin;
		this._canvas.style.width = `${Math.ceil(width * zoom)}px`;
		this._canvas.style.height = `${Math.ceil(height * zoom)}px`;
		this._content.style.width = `${width}px`;
		this._content.style.height = `${height}px`;
		this._content.style.transform = zoom === 1 ? '' : `scale(${zoom})`;
		for (const svg of [...this._svgs, this._selectionSvg]) {
			svg.setAttribute('width', String(width));
			svg.setAttribute('height', String(height));
		}
	}

	/** Scrolls so that what the user looks at stays where it is although the blocks moved. */
	private _keepPlace(before: ILayout): void {
		const zoom = this._zoom.get();
		const reveal = this._reveal ?? (this._revealed ? { id: this._revealed, change: undefined } : undefined);
		const target = reveal && this._layout.nodes.get(reveal.id);
		if (reveal && target) {
			this._reveal = undefined;
			this._revealed = reveal.change ? undefined : reveal.id;
			const view = { width: this._scroller.clientWidth / zoom, height: this._scroller.clientHeight / zoom };
			this._scroller.scrollLeft = (target.x + margin + target.width / 2 - view.width / 2) * zoom;
			this._scroller.scrollTop = (target.y + margin + Math.min(target.height, view.height - 80) / 2 - view.height / 2) * zoom;
			if (reveal.change) {
				this._render();
				const view = this._views.get(reveal.id)?.region(reveal.change.region.id);
				if (view) {
					view.domNode.scrollIntoView({ block: 'nearest' });
					AiReviewController.get(view.editor)?.reveal(reveal.change.hunk);
				}
			}
			return;
		}
		const focused = [...this._views].find(([, view]) => view.focusedEditor)?.[0];
		const left = this._scroller.scrollLeft / zoom - margin;
		const top = this._scroller.scrollTop / zoom - margin;
		const anchor = [focused, this._anchor].find(id => id && before.nodes.has(id) && this._layout.nodes.has(id)) ?? this._nearest(before, left + this._scroller.clientWidth / zoom / 2, top + this._scroller.clientHeight / zoom / 2);
		this._anchor = undefined;
		const from = anchor && before.nodes.get(anchor);
		const to = anchor && this._layout.nodes.get(anchor);
		if (from && to && (from.x !== to.x || from.y !== to.y)) {
			this._scroller.scrollLeft += (to.x - from.x) * zoom;
			this._scroller.scrollTop += (to.y - from.y) * zoom;
		}
	}

	private _nearest(layout: ILayout, x: number, y: number): string | undefined {
		let nearest: { id: string; distance: number } | undefined;
		for (const node of layout.nodes.values()) {
			if (this._layout.nodes.has(node.id)) {
				const distance = Math.hypot(node.x + node.width / 2 - x, node.y + node.height / 2 - y);
				if (!nearest || distance < nearest.distance) {
					nearest = { id: node.id, distance };
				}
			}
		}
		return nearest?.id;
	}

	// --- drawing

	private _render(): void {
		const hasFocus = () => this._root.contains(this._root.ownerDocument.activeElement);
		const hadFocus = hasFocus();
		const zoom = this._zoom.get();
		const left = this._scroller.scrollLeft / zoom - margin - overscan;
		const top = this._scroller.scrollTop / zoom - margin - overscan;
		const right = left + this._scroller.clientWidth / zoom + 2 * overscan;
		const bottom = top + this._scroller.clientHeight / zoom + 2 * overscan;
		const isVisible = (box: { x: number; y: number; width: number; height: number }) => box.x < right && box.x + box.width > left && box.y < bottom && box.y + box.height > top;

		for (const [id, view] of [...this._views]) {
			const place = this._layout.nodes.get(id);
			if (!place || !isVisible(place) && !view.focusedEditor) {
				view.domNode.remove();
				this._views.deleteAndDispose(id);
			}
		}
		const put = ({ style }: HTMLElement, place: IPlacedNode) => {
			style.left = `${place.x + margin}px`;
			style.top = `${place.y + margin}px`;
			style.width = `${place.width}px`;
			style.height = `${place.height}px`;
		};
		const origin = this._blockOfOrigin()?.id;
		for (const id of [...this._containerViews.keys()]) {
			if (!this._containers.has(id) || !isVisible(this._layout.nodes.get(id)!)) {
				this._containerViews.deleteAndDispose(id);
			}
		}
		// From the outside, so that inner blocks are over outer ones. Their order in the page is the one of the tab key.
		let last: HTMLElement | undefined;
		for (const [id, block] of this._containers) {
			const place = this._layout.nodes.get(id)!;
			let view = this._containerViews.get(id);
			if (!view && !isVisible(place)) {
				continue;
			}
			if (!view) {
				view = this._instantiationService.createInstance(ContainerView, this._host);
				this._containerViews.set(id, view);
				this._content.insertBefore(view.domNode, last ? last.nextSibling : this._content.firstChild);
			}
			last = view.domNode;
			put(view.domNode, place);
			view.domNode.classList.toggle('is-origin', origin === id);
			const depth = this._structure.depthOf(id);
			view.domNode.style.zIndex = String(2 * depth + 2);
			view.domNode.style.setProperty('--core-depth', String(depth + 1));
			view.update(block);
		}
		for (const [id, block] of this._blocks) {
			const place = this._layout.nodes.get(id)!;
			let view = this._views.get(id);
			if (!view && !isVisible(place)) {
				continue;
			}
			if (!view) {
				view = this._instantiationService.createInstance(BlockView, this._host);
				this._views.set(id, view);
				view.domNode.style.zIndex = String(blockLayer);
				this._content.append(view.domNode);
			}
			put(view.domNode, place);
			view.domNode.classList.toggle('is-origin', origin === id);
			view.update(block);
		}
		this._renderLines(isVisible);
		if (hadFocus && !hasFocus()) {
			// It was in code that is not shown any more.
			this._root.focus();
		}
	}

	private _renderLines(isVisible: (box: { x: number; y: number; width: number; height: number }) => boolean): void {
		for (const child of [...this._svgs, this._selectionSvg].flatMap(svg => [...svg.children])) {
			if (child.localName !== 'marker') {
				child.remove();
			}
		}
		const create = (parent: Element, name: string, attributes: Record<string, string | number>) => {
			const element = parent.appendChild(this._root.ownerDocument.createElementNS(svgNamespace, name));
			for (const [key, value] of Object.entries(attributes)) {
				element.setAttribute(key, String(value));
			}
			return element;
		};
		const draw = (svg: SVGSVGElement, points: readonly Point[], attributes: Record<string, string>) => {
			const xs = points.map(point => point[0]);
			const ys = points.map(point => point[1]);
			const box = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs) + 1, height: Math.max(...ys) - Math.min(...ys) + 1 };
			if (!isVisible(box)) {
				return false;
			}
			create(svg, 'path', { d: points.map(([x, y], index) => `${index ? 'L' : 'M'}${x + margin} ${y + margin}`).join(''), ...attributes });
			return true;
		};
		for (const { kind, route, label, depth, change } of this._lines) {
			const svg = this._svgs[depth + 1];
			if (!draw(svg, route.points, { class: `core-line ${kind} ${change ?? ''}`, [kind === 'call' ? 'marker-end' : 'marker-start']: `url(#core-view-${change ?? kind})` }) || !label) {
				continue;
			}
			const [x, y] = [route.label[0] + margin, route.label[1] + margin];
			if (kind === 'call') {
				const width = 10 + 6.5 * label.length;
				create(svg, 'rect', { class: `count ${change ?? ''}`, x: x - width / 2, y: y - 8, width, height: 16, rx: 8 });
				create(svg, 'text', { class: `count ${change ?? ''}`, x, y: y + 4 }).textContent = label;
			} else {
				create(svg, 'text', { x: x + 6, y }).textContent = label.length > maxLabelLength ? `${label.slice(0, maxLabelLength - 1)}…` : label;
			}
		}
		for (const { points, change } of this._selectedLines) {
			draw(this._selectionSvg, points, { class: `core-line ${change ?? ''}`, 'marker-end': `url(#core-view-${change ?? 'selected-call'})` });
		}
	}

	private _setZoom(zoom: number, at?: { clientX: number; clientY: number }): void {
		const before = this._zoom.get();
		const next = clamp(Math.abs(zoom - 1) < 0.04 ? 1 : zoom, minZoom, maxZoom);
		if (next === before) {
			return;
		}
		const bounds = this._scroller.getBoundingClientRect();
		const x = at ? at.clientX - bounds.left : this._scroller.clientWidth / 2;
		const y = at ? at.clientY - bounds.top : this._scroller.clientHeight / 2;
		const left = (this._scroller.scrollLeft + x) / before * next - x;
		const top = (this._scroller.scrollTop + y) / before * next - y;
		this._zoom.set(next, undefined);
		this._applySize();
		this._scroller.scrollLeft = left;
		this._scroller.scrollTop = top;
	}

	private _fit(): void {
		const zoom = Math.min(1, this._scroller.clientWidth / (this._layout.width + 2 * margin), this._scroller.clientHeight / (this._layout.height + 2 * margin));
		this._setZoom(zoom);
	}

	// --- the bar at the top

	private _renderToolbar(): void {
		const store = this._toolbarStore;
		const hadFocus = isHTMLElement(this._root.ownerDocument.activeElement) && this._toolbar.contains(this._root.ownerDocument.activeElement);
		store.clear();
		reset(this._toolbar);

		// These wrap on their own, so that the buttons for the review stay under the pointer.
		const tools = append(this._toolbar, $('.core-view-tools'));
		renderViewSwitch(tools, CoreViewCommandId.ShowClasses, this._commandService, store, this._hoverService);

		if (this._structure.containers.size) {
			const depth = append(tools, $('.core-view-group'));
			iconButton(depth, Codicon.collapseAll, localize('foldAll', "Fold All"), () => this._choose(undefined, new Set()), store, this._hoverService).disabled = !this._open.size;
			iconButton(depth, Codicon.expandAll, localize('unfoldAll', "Unfold All"), () => this._choose(undefined, new Set(this._structure.containers.keys())), store, this._hoverService)
				.disabled = this._open.size >= this._structure.containers.size;
			const isDown = this._direction === 'down';
			iconButton(depth, isDown ? Codicon.arrowDown : Codicon.arrowRight, isDown ? localize('goRight', "Arrange from Left to Right") : localize('goDown', "Arrange from Top to Bottom"), () => {
				this._direction = isDown ? 'right' : 'down';
				this._storageService.store(directionKey, this._direction, StorageScope.PROFILE, StorageTarget.USER);
				this._schedule();
			}, store, this._hoverService);
			if (this._from && this._isChosen) {
				const name = fileName(this._from.file);
				addButton(depth, 'text', localize('only', "Only {0}", name), localize('onlyTip', "Unfold only {0}", name), () => {
					this._isChosen = false;
					this._reveal = this._blockOfOrigin();
					this._schedule();
				}, store, this._hoverService);
			}
			const relations = addButton(append(tools, $('.core-view-group')), 'text.toggle', localize('relations', "Class Relations"), localize('relationsTip', "Show which classes hold (diamond) and extend (triangle) others"), () => {
				this._showsRelations = !this._showsRelations;
				this._storageService.store(relationsKey, this._showsRelations, StorageScope.PROFILE, StorageTarget.USER);
				this._schedule();
			}, store, this._hoverService);
			relations.setAttribute('aria-pressed', String(this._showsRelations));
		}

		const zoom = append(tools, $('.core-view-group'));
		iconButton(zoom, Codicon.zoomOut, localize('zoomOut', "Zoom Out"), () => this._setZoom(this._zoom.get() / 1.2), store, this._hoverService);
		addButton(zoom, 'text', `${Math.round(this._zoom.get() * 100)}%`, localize('resetZoom', "Reset Zoom"), () => this._setZoom(1), store, this._hoverService);
		iconButton(zoom, Codicon.zoomIn, localize('zoomIn', "Zoom In"), () => this._setZoom(this._zoom.get() * 1.2), store, this._hoverService);
		iconButton(zoom, Codicon.screenFull, localize('fit', "Fit Into the Window"), () => this._fit(), store, this._hoverService);
		if (this._regions?.notShown) {
			append(tools, $('span.core-view-hint')).textContent = localize('notShown', "{0} more changed files are not shown", this._regions.notShown);
		}
		const changes = this._regions?.regions.reduce((sum, region) => sum + region.hunks.length, 0) ?? 0;
		renderReviewGroup(this._toolbar, changes, direction => this.goToChange(direction), this._commandService, store, this._hoverService);
		if (hadFocus) {
			this._root.focus();
		}
	}

	private _renderMessage(): void {
		const state = this._symbolMapService.state.get();
		const text = state === SymbolMapState.Loading ? localize('loading', "Reading the code of the project…")
			: state === SymbolMapState.Missing ? localize('missing', "The structure is not known yet. AI Assist reads the code once it runs in a folder you trust.")
				: state === SymbolMapState.Failed ? localize('failed', "The code of the project could not be read.")
					: state === SymbolMapState.Ready && !this._containers.size ? localize('nothing', "No classes or functions were found in this project.") : '';
		this._message.textContent = text;
		this._message.classList.toggle('empty', !text);
		this._message.classList.toggle('over', !this._containers.size);
	}
}
