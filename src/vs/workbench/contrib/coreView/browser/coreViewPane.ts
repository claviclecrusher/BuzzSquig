/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import './media/coreView.css';
import { $, addDisposableListener, append, Dimension, EventType, getWindow, isHTMLElement, reset, scheduleAtNextAnimationFrame } from '../../../../base/browser/dom.js';
import { IMouseWheelEvent, StandardWheelEvent } from '../../../../base/browser/mouseEvent.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableMap, DisposableStore, IDisposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import { clamp } from '../../../../base/common/numbers.js';
import { URI } from '../../../../base/common/uri.js';
import { EditorOptions } from '../../../../editor/common/config/editorOptions.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ITextEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AiReviewCommandId, IAiReviewService } from '../../aiReview/common/aiReview.js';
import { coreViewEditorId, CoreViewCommandId, ICoreSymbolMapService, SymbolMapState } from '../common/coreView.js';
import { ILayout, IPlacedNode, layoutBlocks, verticalGap } from '../common/coreViewLayout.js';
import { around, closeBelow, elisions, openLess, openMore, stepsOf } from '../common/coreViewState.js';
import { buildCoreGraph, CoreGraph, fileName } from '../common/symbolMap.js';
import { addButton, BlockView, estimateEditorHeight, IBlock, IBlockHost, iconButton, isBackground, sizeOf } from './coreViewBlocks.js';
import { CoreViewInput, ICoreViewOptions } from './coreViewInput.js';
import { CoreRegions, ICoreNote, ICoreRegion } from './coreRegions.js';

const margin = 32;
const minZoom = 0.2;
const maxZoom = 2;
/** Blocks this far outside of the visible part are there already. */
const overscan = 400;
const maxLabelLength = 28;
const svgNamespace = 'http://www.w3.org/2000/svg';

interface ILine {
	readonly from: string;
	readonly to: string;
	readonly kind: 'has' | 'inherits' | 'elided';
	readonly label: string;
	readonly hidden: readonly string[];
}

/** The classes of the project as a block diagram with the important and the changed code. */
export class CoreViewPane extends EditorPane {

	static readonly ID = coreViewEditorId;

	private _root!: HTMLElement;
	private _toolbar!: HTMLElement;
	private _message!: HTMLElement;
	private _scroller!: HTMLElement;
	private _canvas!: HTMLElement;
	private _content!: HTMLElement;
	private _svg!: SVGSVGElement;
	private _overflow!: HTMLElement;

	private readonly _data = this._register(new MutableDisposable<DisposableStore>());
	private _regions: CoreRegions | undefined;
	private _graph = CoreGraph.empty;
	private _graphKey: { readonly files: unknown; readonly shown: string } | undefined;
	/** The blocks that are open; those with code to show are there in addition. */
	private _open = new Set<string>();
	/** The user chose what is open; a map that comes later does not change it. */
	private _isChosen = false;
	private _from: { readonly file: string; readonly line: number } | undefined;
	private readonly _allMembers = new Set<string>();
	private readonly _heights = new Map<string, number>();

	private _blocks = new Map<string, IBlock>();
	private _lines: readonly ILine[] = [];
	private _layout: ILayout = { nodes: new Map(), width: 0, height: 0 };
	private readonly _views = this._register(new DisposableMap<string, BlockView>());
	private readonly _lineStore = this._register(new DisposableStore());
	private readonly _toolbarStore = this._register(new DisposableStore());
	private readonly _frame = this._register(new MutableDisposable<IDisposable>());
	private _needsUpdate = false;
	/** The block to bring into view with the next update. */
	private _reveal: { readonly id: string; readonly region?: string; readonly focus?: boolean } | undefined;
	/** The block that stays where it is on the screen when the others move. */
	private _anchor: string | undefined;
	private readonly _zoom = observableValue(this, 1);
	private _dimension = new Dimension(0, 0);
	private _currentChange: string | undefined;
	private readonly _host: IBlockHost;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IEditorService private readonly _editorService: IEditorService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService private readonly _commandService: ICommandService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
	) {
		super(CoreViewPane.ID, group, telemetryService, themeService, storageService);
		const pane = this;
		this._host = {
			get overflowNode() { return pane._overflow; },
			openCode: (uri, line) => this._openCode(uri, line),
			openBelow: id => this._choose(id, new Set([...this._open, id, ...this._graph.below(id).map(edge => edge.to)])),
			closeBelow: id => this._choose(id, closeBelow(this._graph, this._open, id)),
			openAbove: id => this._choose(id, new Set([...this._open, id, ...this._graph.above(id).map(edge => edge.from)])),
			toggleMembers: id => {
				if (!this._allMembers.delete(id)) {
					this._allMembers.add(id);
				}
				this._anchor = id;
				this._schedule();
			},
			editorHeight: region => this._heights.get(region.id) ?? estimateEditorHeight(region, this._lineHeight),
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

	private get _lineHeight(): number {
		const { lineHeight = 0, fontSize = EditorOptions.fontSize.defaultValue } = this._configurationService.getValue<{ lineHeight?: number; fontSize?: number }>(undefined, 'editor') ?? {};
		return lineHeight >= 8 ? lineHeight : Math.round((lineHeight || 1.35) * fontSize);
	}

	protected createEditor(parent: HTMLElement): void {
		this._root = append(parent, $('.core-view', { tabindex: '-1' }));
		this._toolbar = append(this._root, $('.core-view-toolbar', { role: 'toolbar', 'aria-label': localize('toolbar', "Class View") }));
		this._scroller = append(this._root, $('.core-view-scroller'));
		this._message = append(this._root, $('.core-view-message'));
		this._canvas = append(this._scroller, $('.core-view-canvas'));
		this._content = append(this._canvas, $('.core-view-content'));
		this._svg = this._content.appendChild(this._root.ownerDocument.createElementNS(svgNamespace, 'svg'));
		this._svg.classList.add('core-view-lines');
		this._svg.setAttribute('aria-hidden', 'true');
		this._svg.append(this._marker('core-view-has', 'M1 6L7 2L13 6L7 10Z'), this._marker('core-view-inherits', 'M1 6L12 1L12 11Z'));
		// Lists and hovers of the code editors. Not in the zoomed part, where they would be misplaced.
		this._overflow = append(this._root, $('.core-view-overflow.monaco-editor'));

		this._register(addDisposableListener(this._scroller, EventType.SCROLL, () => this._scheduleRender()));
		this._register(addDisposableListener(this._scroller, EventType.MOUSE_WHEEL, (event: IMouseWheelEvent) => {
			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				event.stopPropagation();
				const { deltaY } = new StandardWheelEvent(event);
				this._setZoom(this._zoom.get() * Math.pow(1.1, clamp(deltaY, -3, 3)), event);
			}
		}, { passive: false, capture: true }));
		this._register(addDisposableListener(this._scroller, EventType.MOUSE_DOWN, event => this._startDrag(event)));
	}

	private _marker(id: string, path: string): SVGMarkerElement {
		const marker = this._root.ownerDocument.createElementNS(svgNamespace, 'marker');
		for (const [name, value] of Object.entries({ id, viewBox: '0 0 14 12', refX: '1', refY: '6', markerWidth: '14', markerHeight: '12', orient: 'auto', markerUnits: 'userSpaceOnUse' })) {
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
		store.add(addDisposableListener(window, EventType.MOUSE_UP, () => {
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
		this._regions = store.add(this._instantiationService.createInstance(CoreRegions));
		store.add(this._regions.onDidChange(() => this._schedule()));
		store.add(autorun(reader => {
			this._symbolMapService.state.read(reader);
			this._symbolMapService.files.read(reader);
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
		const node = this._from && this._graph.nodeAt(this._from.file, this._from.line);
		return node && { id: node.id };
	}

	private _choose(anchor: string | undefined, open: Set<string>): void {
		this._open = open;
		this._isChosen = true;
		this._anchor = anchor;
		this._schedule();
	}

	private _openCode(uri: URI, line: number): void {
		const options: ITextEditorOptions = { selection: { startLineNumber: line, startColumn: 1 }, pinned: true };
		this._editorService.openEditor({ resource: uri, options }, this.group);
	}

	/** Goes to the next or previous AI change. */
	goToChange(direction: 'next' | 'previous'): void {
		const changes = [...this._blocks.values()]
			.flatMap(({ node, regions }) => regions.filter(region => region.hunks.length).map(region => ({ region, place: this._layout.nodes.get(node.id)! })))
			.sort((a, b) => a.place.y - b.place.y || a.place.x - b.place.x);
		if (!changes.length) {
			return;
		}
		const index = changes.findIndex(({ region }) => region.id === this._currentChange);
		const next = changes[index < 0 ? (direction === 'next' ? 0 : changes.length - 1) : (index + (direction === 'next' ? 1 : changes.length - 1)) % changes.length].region;
		this._currentChange = next.id;
		this._reveal = { id: next.nodeId, region: next.id, focus: true };
		this._schedule();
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

		const byNode = new Map<string, { regions: ICoreRegion[]; notes: ICoreNote[] }>();
		const at = (id: string) => {
			let content = byNode.get(id);
			if (!content) {
				byNode.set(id, content = { regions: [], notes: [] });
			}
			return content;
		};
		regions.forEach(region => at(graph.nodes.has(region.nodeId) ? region.nodeId : region.uri.toString()).regions.push(region));
		notes.forEach(note => at(note.nodeId).notes.push(note));

		if (!this._isChosen) {
			this._open = around(graph, this._from?.file);
		}
		const shown = new Set([...this._open, ...byNode.keys()].filter(id => graph.nodes.has(id)));
		this._blocks = new Map([...shown].map((id): [string, IBlock] => {
			const below = new Set(graph.below(id).map(edge => edge.to));
			const above = new Set(graph.above(id).map(edge => edge.from));
			const openBelow = [...below].filter(other => shown.has(other)).length;
			return [id, {
				node: graph.nodes.get(id)!,
				regions: byNode.get(id)?.regions ?? [],
				notes: byNode.get(id)?.notes ?? [],
				closedBelow: below.size - openBelow,
				openBelow,
				closedAbove: [...above].filter(other => !shown.has(other)).length,
				showsAllMembers: this._allMembers.has(id),
			}];
		}));
		this._lines = [
			...graph.edges.filter(edge => shown.has(edge.from) && shown.has(edge.to)).map((edge): ILine => ({ ...edge, hidden: [] })),
			...elisions(graph, shown).map((elision): ILine => ({ ...elision, kind: 'elided', label: '' })),
		];

		const before = this._layout;
		const zoom = this._zoom.get();
		this._layout = layoutBlocks(
			[...this._blocks].map(([id, block]) => ({ id, ...sizeOf(block, this._host) })),
			this._lines,
			this._dimension.width / zoom - 2 * margin,
		);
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

	private _updateGraph(regions: readonly ICoreRegion[], notes: readonly ICoreNote[]): void {
		const files = this._symbolMapService.files.get();
		const alsoShown = new Set([...regions, ...notes].filter(({ nodeId, uri }) => nodeId === uri.toString()).map(({ nodeId }) => nodeId));
		const shown = [...alsoShown].sort().join('\n');
		if (this._graphKey?.files === files && this._graphKey.shown === shown) {
			return;
		}
		const isFirst = !this._graph.nodes.size;
		this._graphKey = { files, shown };
		this._graph = buildCoreGraph(files, alsoShown);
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
		this._svg.setAttribute('width', String(width));
		this._svg.setAttribute('height', String(height));
	}

	/** Scrolls so that what the user looks at stays where it is although the blocks moved. */
	private _keepPlace(before: ILayout): void {
		const zoom = this._zoom.get();
		const reveal = this._reveal;
		const target = reveal && this._layout.nodes.get(reveal.id);
		if (reveal && target) {
			this._reveal = undefined;
			const view = { width: this._scroller.clientWidth / zoom, height: this._scroller.clientHeight / zoom };
			this._scroller.scrollLeft = (target.x + margin + target.width / 2 - view.width / 2) * zoom;
			this._scroller.scrollTop = (target.y + margin + Math.min(target.height, view.height - 80) / 2 - view.height / 2) * zoom;
			if (reveal.focus) {
				this._render();
				const view = reveal.region ? this._views.get(reveal.id)?.region(reveal.region) : undefined;
				view?.domNode.scrollIntoView({ block: 'nearest' });
				view?.focus();
			}
			return;
		}
		const focused = [...this._views].find(([, view]) => view.hasFocus)?.[0];
		const left = this._scroller.scrollLeft / zoom - margin;
		const top = this._scroller.scrollTop / zoom - margin;
		const anchor = [focused, this._anchor].find(id => id && before.nodes.has(id) && this._layout.nodes.has(id)) ?? this._nearest(before, left + this._scroller.clientWidth / zoom / 2, top + this._scroller.clientHeight / zoom / 2);
		this._anchor = undefined;
		const from = anchor && before.nodes.get(anchor);
		const to = anchor && this._layout.nodes.get(anchor);
		if (from && to && (from.x + from.width / 2 !== to.x + to.width / 2 || from.y !== to.y)) {
			this._scroller.scrollLeft += (to.x + to.width / 2 - from.x - from.width / 2) * zoom;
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
		const zoom = this._zoom.get();
		const left = this._scroller.scrollLeft / zoom - margin - overscan;
		const top = this._scroller.scrollTop / zoom - margin - overscan;
		const right = left + this._scroller.clientWidth / zoom + 2 * overscan;
		const bottom = top + this._scroller.clientHeight / zoom + 2 * overscan;
		const isVisible = (box: { x: number; y: number; width: number; height: number }) => box.x < right && box.x + box.width > left && box.y < bottom && box.y + box.height > top;

		for (const [id, view] of [...this._views]) {
			const place = this._layout.nodes.get(id);
			if (!place || !isVisible(place) && !view.hasFocus) {
				if (view.hasFocus) {
					this._root.focus();
				}
				view.domNode.remove();
				this._views.deleteAndDispose(id);
			}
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
				this._content.append(view.domNode);
			}
			const { style } = view.domNode;
			style.left = `${place.x + margin}px`;
			style.top = `${place.y + margin}px`;
			style.width = `${place.width}px`;
			style.height = `${place.height}px`;
			view.domNode.classList.toggle('is-origin', this._blockOfOrigin()?.id === id);
			view.update(block);
		}
		this._renderLines(isVisible);
	}

	private _renderLines(isVisible: (box: { x: number; y: number; width: number; height: number }) => boolean): void {
		this._lineStore.clear();
		for (const child of [...this._svg.children]) {
			if (child.localName !== 'marker') {
				child.remove();
			}
		}
		for (const line of this._lines) {
			const from = this._layout.nodes.get(line.from)!;
			const to = this._layout.nodes.get(line.to)!;
			const { points, middle, end } = route(from, to, line.kind);
			const xs = points.map(point => point[0]);
			const ys = points.map(point => point[1]);
			const box = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs) + 1, height: Math.max(...ys) - Math.min(...ys) + 1 };
			if (!isVisible(box)) {
				continue;
			}
			const path = this._svg.appendChild(this._root.ownerDocument.createElementNS(svgNamespace, 'path'));
			path.setAttribute('d', points.map(([x, y], index) => `${index ? 'L' : 'M'}${x + margin} ${y + margin}`).join(''));
			path.setAttribute('class', `core-line ${line.kind}`);
			if (line.kind !== 'elided') {
				path.setAttribute('marker-start', `url(#core-view-${line.kind})`);
			}
			if (line.label) {
				const label = this._svg.appendChild(this._root.ownerDocument.createElementNS(svgNamespace, 'text'));
				label.setAttribute('x', String(end[0] + margin + 6));
				label.setAttribute('y', String(end[1] + margin - 8));
				label.textContent = line.label.length > maxLabelLength ? `${line.label.slice(0, maxLabelLength - 1)}…` : line.label;
			}
			if (line.kind === 'elided') {
				// allow-any-unicode-next-line
				const names = line.hidden.map(id => this._graph.nodes.get(id)?.name ?? id).join(' › ');
				const dots = addButton(this._content, 'dots', '•'.repeat(Math.min(3, line.hidden.length)), localize('elided', "Show what is between: {0}", names), () => this._choose(line.to, new Set([...this._open, line.from, line.to, ...line.hidden])), this._lineStore, this._hoverService);
				dots.style.left = `${middle[0] + margin}px`;
				dots.style.top = `${middle[1] + margin}px`;
				this._lineStore.add({ dispose: () => dots.remove() });
			}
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

		const views = append(this._toolbar, $('.core-view-switch'));
		addButton(views, 'switch', localize('editorView', "Editor"), localize('toEditorView', "Go to the editor view"), () => this._commandService.executeCommand(CoreViewCommandId.Toggle), store, this._hoverService);
		addButton(views, 'switch', localize('class', "Class"), undefined, () => { }, store, this._hoverService).setAttribute('aria-pressed', 'true');

		const total = this._graph.nodes.size;
		if (total) {
			const depth = append(this._toolbar, $('.core-view-group'));
			const steps = stepsOf(total);
			const less = iconButton(depth, Codicon.remove, localize('less', "Fold: only the most important classes"), () => this._choose(undefined, openLess(this._graph, this._open)), store, this._hoverService);
			less.disabled = this._open.size <= steps[0] && [...this._open].every(id => this._graph.ranked.indexOf(id) < steps[0]);
			append(depth, $('span.count')).textContent = localize('shownOf', "{0} of {1}", this._blocks.size, total);
			const more = iconButton(depth, Codicon.add, localize('moreClasses', "Unfold: more classes, by importance"), () => this._choose(undefined, openMore(this._graph, this._open)), store, this._hoverService);
			more.disabled = this._open.size >= total;
			const all = addButton(depth, 'text', localize('all', "All"), localize('allTip', "Show the whole project"), () => this._choose(undefined, new Set(this._graph.nodes.keys())), store, this._hoverService);
			all.disabled = this._open.size >= total;
			if (this._from) {
				const name = fileName(this._from.file);
				addButton(depth, 'text', localize('around', "Around {0}", name), localize('aroundTip', "Show the classes of {0} and what they are connected to", name), () => {
					this._isChosen = false;
					this._reveal = this._blockOfOrigin();
					this._schedule();
				}, store, this._hoverService).disabled = !this._isChosen;
			}
		}

		append(this._toolbar, $('.core-view-space'));
		if (this._regions?.notShown) {
			append(this._toolbar, $('span.core-view-hint')).textContent = localize('notShown', "{0} more changed files are not shown", this._regions.notShown);
		}
		const changes = this._regions?.regions.reduce((sum, region) => sum + region.hunks.length, 0) ?? 0;
		if (changes) {
			const review = append(this._toolbar, $('.core-view-group.review'));
			append(review, $('span.count')).textContent = changes === 1 ? localize('oneChange', "1 AI change") : localize('changes', "{0} AI changes", changes);
			iconButton(review, Codicon.arrowUp, localize('previousChange', "Previous AI Change"), () => this.goToChange('previous'), store, this._hoverService);
			iconButton(review, Codicon.arrowDown, localize('nextChange', "Next AI Change"), () => this.goToChange('next'), store, this._hoverService);
			addButton(review, 'text.primary', localize('acceptAll', "Accept All"), undefined, () => this._commandService.executeCommand(AiReviewCommandId.AcceptAll), store, this._hoverService);
			addButton(review, 'text', localize('rejectAll', "Reject All"), undefined, () => this._commandService.executeCommand(AiReviewCommandId.RejectAll), store, this._hoverService);
		}
		const zoom = append(this._toolbar, $('.core-view-group'));
		iconButton(zoom, Codicon.zoomOut, localize('zoomOut', "Zoom Out"), () => this._setZoom(this._zoom.get() / 1.2), store, this._hoverService);
		addButton(zoom, 'text', `${Math.round(this._zoom.get() * 100)}%`, localize('resetZoom', "Reset Zoom"), () => this._setZoom(1), store, this._hoverService);
		iconButton(zoom, Codicon.zoomIn, localize('zoomIn', "Zoom In"), () => this._setZoom(this._zoom.get() * 1.2), store, this._hoverService);
		iconButton(zoom, Codicon.screenFull, localize('fit', "Fit Into the Window"), () => this._fit(), store, this._hoverService);
		if (hadFocus) {
			this._root.focus();
		}
	}

	private _renderMessage(): void {
		const state = this._symbolMapService.state.get();
		const text = state === SymbolMapState.Loading ? localize('loading', "Reading the classes of the project…")
			: state === SymbolMapState.Missing ? localize('missing', "The classes are not known yet. AI Assist reads them once it runs in a folder you trust.")
				: state === SymbolMapState.Failed ? localize('failed', "The classes of the project could not be read.")
					: state === SymbolMapState.Ready && !this._blocks.size ? localize('nothing', "No classes or functions were found in this project.") : '';
		this._message.textContent = text;
		this._message.classList.toggle('empty', !text);
		this._message.classList.toggle('over', !this._blocks.size);
	}
}

/** The way of a line from the bottom of the upper block to the top of the lower one. */
function route(from: IPlacedNode, to: IPlacedNode, kind: ILine['kind']): { points: [number, number][]; middle: [number, number]; end: [number, number] } {
	// The two kinds start at different places, so that their ends do not cover each other.
	const start: [number, number] = [from.x + from.width / 2 + (kind === 'has' ? -10 : kind === 'inherits' ? 10 : 0), from.y + from.height];
	const end: [number, number] = [to.x + to.width / 2 + (kind === 'inherits' ? 10 : kind === 'has' ? -10 : 0), to.y];
	const isNext = end[1] - start[1] <= verticalGap * 1.5;
	// A longer way goes down next to its end: under its start there usually is another block.
	const turn = isNext ? end[1] - verticalGap / 2 : start[1] + verticalGap / 3;
	const points: [number, number][] = Math.abs(start[0] - end[0]) < 2 ? [start, [start[0], end[1]]] : [start, [start[0], turn], [end[0], turn], end];
	return { points, middle: [end[0], isNext ? end[1] - verticalGap / 4 : (Math.max(turn, end[1] - verticalGap) + end[1]) / 2], end };
}
