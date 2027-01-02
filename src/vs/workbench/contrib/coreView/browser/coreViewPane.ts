/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, addDisposableListener, append, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { IMouseWheelEvent, StandardWheelEvent } from '../../../../base/browser/mouseEvent.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableMap, DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import { LRUCache } from '../../../../base/common/map.js';
import { clamp } from '../../../../base/common/numbers.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { hunkLines } from '../../aiReview/browser/aiReviewController.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { compareMarks, neighbourMark } from '../common/coreMarks.js';
import { CoreProject, inProject } from '../common/coreProject.js';
import { coreViewEditorId, ICoreProjectService, ICoreSymbolMapService, SymbolMapState } from '../common/coreView.js';
import { FlowCache, flowGap, IFlowWindow, layoutFlow } from '../common/coreViewFlow.js';
import { ILayout, IPlacedNode, layoutNested, Point, routeAcross, routeLines, routeRows } from '../common/coreViewLayout.js';
import { areaAround, findWays, IWayEnd, routeFlow } from '../common/coreViewWays.js';
import { callLines, containerOf, groupByShown, Structure } from '../common/structure.js';
import { buildCoreGraph, CoreGraph, fileName, ICoreCall, StructureChange } from '../common/symbolMap.js';
import { addButton, blockEditorWidth, BlockView, containerSize, ContainerView, estimateEditorHeight, IBlock, IBlockHost, iconButton, IContainerBlock, isBackground, maxEditorHeight, rowOf, sizeOf } from './coreViewBlocks.js';
import { CoreViewInput, ICoreViewOptions } from './coreViewInput.js';
import { codeLineHeight, ProjectButton, renderReviewGroup } from './coreViewToolbar.js';
import { CoreChanges } from './coreChanges.js';
import { blockLayer, CoreViewLines, IBox, ILine, ISelectedLine, relationDepth } from './coreViewLines.js';
import { ProjectViewPane } from './projectViewPane.js';
import { changesIn, CoreRegions, ICoreNote, ICoreRegion } from './coreRegions.js';

const margin = 32;
/** The buttons and the wheel stop here, unless the diagram only fits into the window when it is smaller. */
const minZoom = 0.2;
/** Below it code cannot be read. */
const minReadableZoom = 0.7;
const maxZoom = 2;
/** Blocks this far outside of the visible part are there already. */
const overscan = 400;
/** What is smaller on the screen is left out: nobody sees more than a dot, and a big project has tens of thousands of blocks. */
const minVisibleSize = 8;
const relationsKey = 'coreView.showsRelations';
const arrangementKey = 'coreView.arrangement';
const openKey = 'coreView.open';
/** The height that a closed block has for each line at its side. */
const lineHeight = 18;
/** The width that is kept for the scroll bar, so that blocks do not move when it comes. */
const scrollBarWidth = 18;

/** `flow` fills the window, the others put blocks in layers in that direction. */
type Arrangement = 'flow' | 'right' | 'down';
/** In the order in which the button goes through them. */
const arrangements: readonly { readonly id: Arrangement; readonly icon: ThemeIcon; readonly label: string }[] = [
	{ id: 'flow', icon: Codicon.layout, label: localize('fillWindow', "Arrange to Fill the Window") },
	{ id: 'right', icon: Codicon.arrowRight, label: localize('goRight', "Arrange from Left to Right") },
	{ id: 'down', icon: Codicon.arrowDown, label: localize('goDown', "Arrange from Top to Bottom") },
];

/** The folders, files, classes and functions of the project as a block diagram of what calls what, with the important and the changed code. */
export class CoreViewPane extends ProjectViewPane<BlockView> {

	static readonly ID = coreViewEditorId;

	private _canvas!: HTMLElement;
	private _content!: HTMLElement;
	private _lineLayers!: CoreViewLines;

	private _changes: CoreChanges | undefined;
	private _graph = CoreGraph.empty;
	private _structure = new Structure(CoreGraph.empty, () => undefined);
	private _graphKey: { readonly structure: ReturnType<CoreChanges['structure']['get']>; readonly project: CoreProject; readonly shown: string } | undefined;
	/** The folders and files that are open. */
	private _open = new Set<string>();
	/** The user chose what is open; a map that comes later does not change it. */
	private _isChosen = false;
	/** What was open when the window was closed is open again, until the user comes from some code. */
	private _isRestored = false;
	/** The file to open in addition, once the structure is known. */
	private _alsoOpen: string | undefined;
	private _from: { readonly file: string; readonly line: number } | undefined;
	/** The class or function whose calls are shown one by one. */
	private _selected: { readonly node: string; readonly member?: string } | undefined;
	private _showsRelations: boolean;
	private _arrangement: Arrangement;
	/** The last layout that fills the window. */
	private _flow: { readonly blocks: string; readonly window: string; readonly layout: ILayout; readonly fit: () => number } | undefined;
	/** Where the same blocks were first, so that they are there again after opening and closing one, or after changing the window. */
	private readonly _flowPlaces = new LRUCache<string, ILayout['nodes']>(50);
	private readonly _flowCache = new FlowCache();
	private readonly _allMembers = new Set<string>();

	private _blocks = new Map<string, IBlock>();
	private _containers = new Map<string, IContainerBlock>();
	private _lines: readonly ILine[] = [];
	private _selectedLines: readonly ISelectedLine[] = [];
	private _layout: ILayout = { nodes: new Map(), width: 0, height: 0 };
	private readonly _containerViews = this._register(new DisposableMap<string, ContainerView>());
	/** The block to bring into view with the next update. */
	private _reveal: { readonly id: string; readonly change?: { readonly region: ICoreRegion; readonly hunk: DetailedLineRangeMapping; readonly keepsFocus: boolean } } | undefined;
	/** The block that was brought into view, until the user moves on. Blocks grow when their code arrives, and it stays in view. */
	private _revealed: string | undefined;
	/** Until the user does something: uncommitted changes and their code arrive after the map, and the blocks are placed as if all had been there at once. */
	private _isArriving = false;
	/** The block that stays where it is on the screen when the others move. */
	private _anchor: string | undefined;
	private readonly _zoom = observableValue(this, 1);
	private _currentChange: { readonly file: string; readonly line: number } | undefined;
	private readonly _host: IBlockHost & { toggle(id: string): void };

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService private readonly _storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@IAiReviewService reviewService: IAiReviewService,
		@IEditorService editorService: IEditorService,
		@ICommandService commandService: ICommandService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
	) {
		super(CoreViewPane.ID, group, telemetryService, themeService, _storageService, editorService, reviewService, commandService);
		this._showsRelations = _storageService.getBoolean(relationsKey, StorageScope.PROFILE, false);
		const arrangement = _storageService.get(arrangementKey, StorageScope.PROFILE);
		this._arrangement = arrangements.find(({ id }) => id === arrangement)?.id ?? 'flow';
		const open = _storageService.getObject<string[]>(openKey, StorageScope.WORKSPACE);
		if (Array.isArray(open)) {
			this._open = new Set(open);
			this._isChosen = this._isRestored = true;
		}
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
			setEditorHeight: (id, height) => this._setEditorHeight(id, height),
			hold: region => this._regions?.hold(region),
			release: () => this._regions?.release(),
		};
	}

	protected createEditor(parent: HTMLElement): void {
		this._createParts(parent, localize('toolbar', "Structure View"));
		this._canvas = append(this._scroller, $('.core-view-canvas'));
		this._content = append(this._canvas, $('.core-view-content'));
		this._lineLayers = new CoreViewLines(this._content, margin);

		this._register(addDisposableListener(this._scroller, EventType.SCROLL, () => this._scheduleRender()));
		for (const type of [EventType.MOUSE_WHEEL, EventType.MOUSE_DOWN, EventType.KEY_DOWN]) {
			this._register(addDisposableListener(this._root, type, () => {
				this._revealed = undefined;
				this._isArriving = false;
			}, { passive: true, capture: true }));
		}
		// What the AI changes from now on leaves the blocks where they are. The focus goes to its chat, which is a page within this one.
		const window = getWindow(this._root);
		this._register(addDisposableListener(window, EventType.BLUR, () => this._isArriving &&= !window.document.hasFocus()));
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
		this._projectService.load(from?.uri);
		if (from) {
			const file = from.uri.toString();
			if (this._isRestored) {
				this._isRestored = false;
				this._alsoOpen = file;
			} else if (file !== this._from?.file) {
				this._isChosen = false;
				this._forgetFlow();
			}
			this._from = { file, line: from.line };
			this._reveal = this._blockOfOrigin();
		}
		this._schedule();
	}

	protected override saveState(): void {
		if (this._isChosen) {
			const { containers } = this._structure;
			this._storageService.store(openKey, JSON.stringify([...this._open].filter(id => !containers.size || containers.has(id))), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		} else {
			this._storageService.remove(openKey, StorageScope.WORKSPACE);
		}
		super.saveState();
	}

	private _start(): void {
		const store = new DisposableStore();
		this._data.value = store;
		this._changes = store.add(this._instantiationService.createInstance(CoreChanges));
		this._regions = store.add(this._instantiationService.createInstance(CoreRegions, false, this._changes));
		store.add(this._regions.onDidChange(() => this._schedule()));
		store.add(autorun(reader => {
			this._projectService.current.read(reader);
			this._symbolMapService.state.read(reader);
			this._symbolMapService.progress.read(reader);
			this._changes?.structure.read(reader);
			this._changes?.edited.read(reader);
			this._reviewService.pendingFiles.read(reader);
			this._zoom.read(reader);
			this._schedule();
		}));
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

	private _chooseAll(open: Set<string>): void {
		this._forgetFlow();
		this._choose(undefined, open);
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

	/** Goes to the next or previous AI change, by file: where a block is depends on what is open. With `keepsFocus` the user can go on typing where they are. */
	goToChange(direction: 'next' | 'previous', keepsFocus = false): void {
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
		this._reveal = { id, change: { ...next, keepsFocus } };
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

	protected _update(): void {
		const regions = this._regions?.regions ?? [];
		const notes = this._regions?.notes ?? [];
		this._updateGraph(regions, notes);
		const { _graph: graph } = this;
		const { changes = new Map<string, StructureChange>(), files: symbols } = this._changes?.structure.get() ?? {};
		const edited = this._changes?.edited.get() ?? new Set<string>();

		const structure = this._structure;
		if (!this._isChosen) {
			// A single folder alone would say nothing.
			this._open = new Set([...structure.tops.length === 1 ? structure.tops : [], ...this._from ? structure.pathTo(this._from.file) : []]);
		}
		if (this._alsoOpen && structure.containers.size) {
			this._open = new Set([...this._open, ...structure.pathTo(this._alsoOpen)]);
			this._alsoOpen = undefined;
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
					kept: container.kind === 'file' ? symbols?.get(container.uri)?.filter(({ isKept }) => isKept).length ?? 0 : 0,
					added: changesOf.get(id)?.added ?? 0,
					removed: changesOf.get(id)?.removed ?? 0,
					important: inside.filter(region => region.marks.length).length,
					aiChanges: inside.reduce((sum, region) => sum + changesIn(region), 0),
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
		const arrangement = this._arrangement;
		const allCalls = callLines(graph.calls.map(call => ({ ...call, change: undefined })), structure, shownFor);
		const outgoing = groupByShown(allCalls, ({ from }) => from);
		const incoming = groupByShown(allCalls, ({ to }) => to);
		const linesAtSide = (id: string) => {
			const most = Math.max(outgoing.get(id)?.length ?? 0, incoming.get(id)?.length ?? 0);
			// There they are at all four sides.
			return arrangement === 'flow' ? most / 2 : most;
		};
		const sizeOfContainer = (id: string) => arrangement === 'down' ? containerSize : {
			width: containerSize.width,
			height: Math.max(containerSize.height, Math.ceil((linesAtSide(id) + 1) * lineHeight)),
		};
		const childrenOf = (id: string) => this._open.has(id) ? structure.containers.get(id)?.children : undefined;
		const sizeOfBlock = (id: string) => this._blocks.has(id) ? sizeOf(this._blocks.get(id)!, this._host) : sizeOfContainer(id);
		this._layout = arrangement === 'flow'
			? this._layoutFlow(childrenOf, new Map(structure.shown(this._open).map(id => [id, sizeOfBlock(id)])), allCalls)
			: layoutNested(structure.tops, childrenOf, sizeOfBlock, allCalls, (arrangement === 'down' ? this._dimension.width : this._scroller.clientHeight) / zoom - 2 * margin, arrangement);
		const relations = this._showsRelations ? graph.edges.filter(edge => this._blocks.has(edge.from) && this._blocks.has(edge.to)) : [];
		// What changes is over the rest.
		const calls = callLines(rest, structure, shownFor).sort((a, b) => Number(!!a.change) - Number(!!b.change));
		const routes = arrangement === 'flow'
			? [...routeFlow(calls, this._layout.nodes, structure.tops, childrenOf, this._flowCache), ...routeLines(relations, this._layout.nodes)]
			: routeLines([...calls, ...relations], this._layout.nodes, arrangement);
		this._lines = [
			...calls.map(({ from, count, change }, index): ILine => ({ kind: 'call', route: routes[index], label: `${change === 'added' ? '+' : change === 'removed' ? '\u2212' : ''}${count}`, change, depth: structure.depthOf(from) })),
			...relations.map(({ kind, label }, index): ILine => ({ kind, route: routes[calls.length + index], label, depth: relationDepth })),
		];
		this._selectedLines = this._routeSelected(single);
		this._applySize();
		this._keepPlace(before);
		this._fillToolbar(store => this._fillStructureToolbar(store));
		this._renderMessage();
		this._forgetHeightsExcept(regions);
	}

	/** Fills the window, but leaves the blocks where they are as far as possible. */
	private _layoutFlow(childrenOf: (id: string) => readonly string[] | undefined, sizes: ReadonlyMap<string, { readonly width: number; readonly height: number }>, calls: readonly { readonly from: string; readonly to: string }[]): ILayout {
		const size = this._flowWindow(this._zoom.get());
		const blocks = JSON.stringify([[...sizes].map(([id, size]) => [id, size.width, size.height]), calls.map(({ from, to }) => [from, to])]);
		const window = `${size.width} ${size.height}`;
		const last = this._flow;
		if (last?.blocks === blocks && last.window === window) {
			return last.layout;
		}
		const places = this._flowPlaces.get(blocks);
		const layout = layoutFlow(this._structure.tops, childrenOf, id => sizes.get(id)!, calls, size, places ?? (this._isArriving ? undefined : last?.layout.nodes), this._flowCache);
		if (layout.nodes.size) {
			this._flow = { blocks, window, layout, fit: () => this._fitFlow(size => layoutFlow(this._structure.tops, childrenOf, id => sizes.get(id)!, calls, size)) };
			if (!places) {
				this._flowPlaces.set(blocks, layout.nodes);
			}
		}
		return layout;
	}

	/** What the blocks can fill at a zoom. */
	private _flowWindow(zoom: number): IFlowWindow {
		return { width: (this._dimension.width - scrollBarWidth) / zoom - 2 * margin, height: this._scroller.clientHeight / zoom - 2 * margin };
	}

	/** The largest zoom at which everything is in the window when the blocks are placed for it. */
	private _fitFlow(layout: (size: IFlowWindow) => ILayout): number {
		let [low, high] = [this._fittingZoom, 1];
		for (let step = 0; step < 6 && high > low * 1.02; step++) {
			const zoom = step ? (low + high) / 2 : 1;
			const size = this._flowWindow(zoom);
			const { width, height } = layout(size);
			if (width <= size.width + 1 && height <= size.height + 1) {
				low = zoom;
			} else {
				high = zoom;
			}
		}
		return low;
	}

	/** The ways of the calls of what is selected, from the row of one function to that of another. */
	private _routeSelected(calls: readonly ICoreCall[]): ISelectedLine[] {
		const nodes = this._layout.nodes;
		const arrangement = this._arrangement;
		const row = (id: string, member: string | undefined) => this._blocks.has(id) ? rowOf(this._blocks.get(id)!, member) : 20;
		const lines = calls.map(({ from, to, fromMember, toMember }) => ({ from: nodes.get(from)!, to: nodes.get(to)!, fromRow: row(from, fromMember), toRow: row(to, toMember) }));
		const obstacles = [...nodes.values()].filter(({ id }) => !this._open.has(id));
		let ways: readonly (readonly Point[])[];
		if (arrangement === 'flow') {
			ways = findWays(lines.map(({ from, to, fromRow, toRow }): [IWayEnd, IWayEnd] => {
				const [out, into] = to.x + to.width <= from.x ? ['left', 'right'] as const : to.x >= from.x + from.width ? ['right', 'left'] as const : ['right', 'right'] as const;
				return [{ place: from, side: out, at: from.y + fromRow }, { place: to, side: into, at: to.y + toRow }];
			}), obstacles, areaAround(obstacles, flowGap.x / 2), { x: flowGap.x / 3, y: flowGap.y / 3 });
		} else {
			ways = lines.map(({ from, to, fromRow, toRow }, index) => arrangement === 'down' ? routeRows(from, fromRow, to, toRow, index) : routeAcross(from, fromRow, to, toRow, index, obstacles));
		}
		return ways.map((points, index) => ({ points, change: calls[index].change }));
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
		const project = this._projectService.current.get();
		const before = this._graphKey;
		if (before?.structure === structure && before.project === project && before.shown === shown) {
			return;
		}
		const isOtherProject = !!before && before.project.uri !== project.uri;
		if (isOtherProject) {
			// What was open belongs to the other project.
			this._isChosen = this._isRestored = false;
			this._selected = undefined;
			this._reveal = undefined;
		}
		// Files with important code can be there before the map is.
		const isFirst = isOtherProject || !this._graph.nodes.size || !before?.structure.files.size;
		if (isFirst) {
			this._forgetFlow();
			this._layout = { nodes: new Map(), width: 0, height: 0 };
			this._scroller.scrollLeft = this._scroller.scrollTop = 0;
			this._isArriving = true;
		}
		this._graphKey = { structure, project, shown };
		this._graph = buildCoreGraph(inProject(structure.files, project), inProject(structure.calls, project), alsoShown, structure.changes);
		this._structure = new Structure(this._graph, file => {
			if (project.uri !== undefined) {
				return { uri: project.uri, name: project.name };
			}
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
		this._lineLayers.setSize(width, height);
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
				this._isArriving = false;
				this._render();
				const view = this._views.get(reveal.id)?.region(reveal.change.region.id);
				if (view) {
					view.domNode.scrollIntoView({ block: 'nearest' });
					this._revealChange(view.editor, reveal.change.hunk, reveal.change.keepsFocus);
				}
			}
			return;
		}
		if (this._isArriving) {
			this._scroller.scrollLeft = this._scroller.scrollTop = 0;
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

	protected _render(): void {
		const hasFocus = () => this._root.contains(this._root.ownerDocument.activeElement);
		const hadFocus = hasFocus();
		const zoom = this._zoom.get();
		const left = this._scroller.scrollLeft / zoom - margin - overscan;
		const top = this._scroller.scrollTop / zoom - margin - overscan;
		const right = left + this._scroller.clientWidth / zoom + 2 * overscan;
		const bottom = top + this._scroller.clientHeight / zoom + 2 * overscan;
		const isVisible = (box: IBox) => Math.max(box.width, box.height) * zoom >= minVisibleSize && box.x < right && box.x + box.width > left && box.y < bottom && box.y + box.height > top;

		for (const [id, view] of [...this._views]) {
			const place = this._layout.nodes.get(id);
			if (!place || !isVisible(place) && !view.focusedEditor) {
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
		this._lineLayers.draw(this._lines, this._selectedLines, isVisible);
		if (hadFocus && !hasFocus()) {
			// It was in code that is not shown any more.
			this._root.focus();
		}
	}

	private _forgetFlow(): void {
		this._flow = undefined;
		this._flowPlaces.clear();
		this._flowCache.clear();
	}

	private _fit(): void {
		const zoom = this._arrangement === 'flow' ? this._flow?.fit() : undefined;
		this._setZoom(zoom ?? this._fittingZoom);
		if (zoom) {
			this._fill();
		}
	}

	/** Places all blocks anew, wherever they were. */
	private _fill(): void {
		this._forgetFlow();
		this._schedule();
	}

	private _setZoom(zoom: number, at?: { clientX: number; clientY: number }): void {
		const before = this._zoom.get();
		const next = clamp(Math.abs(zoom - 1) < 0.04 ? 1 : zoom, Math.min(minZoom, this._fittingZoom), maxZoom);
		if (next === before) {
			return;
		}
		const bounds = this._scroller.getBoundingClientRect();
		const x = at ? at.clientX - bounds.left : this._scroller.clientWidth / 2;
		const y = at ? at.clientY - bounds.top : this._scroller.clientHeight / 2;
		// The blocks fill the window anew at this size. The one under the pointer stays there.
		this._anchor = this._nearest(this._layout, (this._scroller.scrollLeft + x) / before - margin, (this._scroller.scrollTop + y) / before - margin);
		const left = (this._scroller.scrollLeft + x) / before * next - x;
		const top = (this._scroller.scrollTop + y) / before * next - y;
		this._zoom.set(next, undefined);
		this._applySize();
		this._scroller.scrollLeft = left;
		this._scroller.scrollTop = top;
	}

	/** With it the whole diagram is in the window. */
	private get _fittingZoom(): number {
		return Math.min(1, this._scroller.clientWidth / (this._layout.width + 2 * margin), this._scroller.clientHeight / (this._layout.height + 2 * margin));
	}

	// --- the bar at the top

	private _fillStructureToolbar(store: DisposableStore): void {
		// These wrap on their own, so that the buttons for the review stay under the pointer.
		const tools = append(this._toolbar, $('.core-view-tools'));
		store.add(this._instantiationService.createInstance(ProjectButton, tools));
		if (this._structure.containers.size) {
			const depth = append(tools, $('.core-view-group'));
			iconButton(depth, Codicon.collapseAll, localize('foldAll', "Fold All"), () => this._chooseAll(new Set()), store, this._hoverService).disabled = !this._open.size;
			iconButton(depth, Codicon.expandAll, localize('unfoldAll', "Unfold All"), () => this._chooseAll(new Set(this._structure.containers.keys())), store, this._hoverService)
				.disabled = this._open.size >= this._structure.containers.size;
			const current = arrangements.findIndex(({ id }) => id === this._arrangement);
			const next = arrangements[(current + 1) % arrangements.length];
			iconButton(depth, arrangements[current].icon, next.label, () => {
				this._arrangement = next.id;
				this._storageService.store(arrangementKey, next.id, StorageScope.PROFILE, StorageTarget.USER);
				this._fill();
			}, store, this._hoverService);
			if (this._arrangement === 'flow') {
				iconButton(depth, Codicon.refresh, localize('fillAgain', "Fill the Window Anew"), () => this._fill(), store, this._hoverService);
			}
			if (this._from && this._isChosen) {
				const name = fileName(this._from.file);
				addButton(depth, 'text', localize('only', "Only {0}", name), localize('onlyTip', "Unfold only {0}", name), () => {
					this._isChosen = false;
					this._forgetFlow();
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
		addButton(zoom, 'text', percent(this._zoom.get()), localize('resetZoom', "Reset Zoom"), () => this._setZoom(1), store, this._hoverService);
		iconButton(zoom, Codicon.zoomIn, localize('zoomIn', "Zoom In"), () => this._setZoom(this._zoom.get() * 1.2), store, this._hoverService);
		iconButton(zoom, Codicon.screenFull, localize('fit', "Fit Into the Window"), () => this._fit(), store, this._hoverService);
		if (this._regions?.notShown) {
			append(tools, $('span.core-view-hint')).textContent = localize('notShown', "{0} more changed files are not shown", this._regions.notShown);
		}
		const changes = this._regions?.regions.reduce((sum, region) => sum + changesIn(region), 0) ?? 0;
		renderReviewGroup(this._toolbar, changes, direction => this.goToChange(direction), this._reviewService, this._projectService, store, this._hoverService);
	}

	private _renderMessage(): void {
		const state = this._symbolMapService.state.get();
		const progress = this._symbolMapService.progress.get();
		const text = state === SymbolMapState.Loading ? progress
			? localize('loadingFiles', "Reading the code of the project… {0} of {1} files", progress.done.toLocaleString(), progress.total.toLocaleString())
			: localize('loading', "Reading the code of the project…")
			: state === SymbolMapState.Missing ? localize('missing', "The structure is not known yet. AI Assist reads the code once it runs in a folder you trust.")
				: state === SymbolMapState.Failed ? localize('failed', "The code of the project could not be read.")
					: state === SymbolMapState.Ready && !this._containers.size ? localize('nothing', "No classes or functions were found in this project.") : '';
		this._message.textContent = text;
		this._message.classList.toggle('empty', !text);
		this._message.classList.toggle('over', !this._containers.size);
	}
}

/** A zoom in whole percent, or more exact where that would say too little. */
function percent(zoom: number): string {
	return `${(zoom * 100).toFixed(zoom < 0.05 ? 1 : 0)}%`;
}
