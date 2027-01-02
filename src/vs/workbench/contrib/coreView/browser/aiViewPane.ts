/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, addDisposableListener, append, EventType, isHTMLElement, reset } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { InputBox } from '../../../../base/browser/ui/inputbox/inputBox.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { safeIntl } from '../../../../base/common/date.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { defaultInputBoxStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { actionLabel, connected, findInText, hasText, ILogPlace, ILogRequest, oneLine } from '../common/aiLog.js';
import { aiViewEditorId, ICoreProjectService } from '../common/coreView.js';
import { AiLogReader } from './aiLogReader.js';
import { addButton, isBackground } from './coreViewBlocks.js';
import { AiViewInput, ICoreViewOptions } from './coreViewInput.js';
import { ProjectButton } from './coreViewToolbar.js';
import { ProjectViewPane } from './projectViewPane.js';

/** So many of the newest requests are unfolded until the user folds them. */
const unfoldedRequests = 2;
/** The same for what a search finds. */
const unfoldedResults = 20;
/** Between the ends of the arrows that come to the same decision. */
const arrowGap = 10;
const arrowLength = 9;
const svgNamespace = 'http://www.w3.org/2000/svg';

const timeFormat = safeIntl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayFormat = safeIntl.DateTimeFormat(undefined, { dateStyle: 'full' });

type BlockKind = 'reason' | 'decision';

/** An unfolded request: its blocks, by id, and the arrows between them. */
interface IGraph {
	readonly request: ILogRequest;
	readonly domNode: HTMLElement;
	readonly svg: SVGSVGElement;
	readonly reasons: ReadonlyMap<string, HTMLElement>;
	readonly decisions: ReadonlyMap<string, HTMLElement>;
}

/** The decisions of the assistant and the reasons they rest on, joined by arrows, the newest at the top. */
export class AiViewPane extends ProjectViewPane {

	static readonly ID = aiViewEditorId;

	private _content!: HTMLElement;
	private _summary!: HTMLElement;
	private _search!: InputBox;
	/** What the user looks for, or empty. */
	private _query = '';
	private _reader: AiLogReader | undefined;
	private readonly _contentStore = this._register(new DisposableStore());
	private _isOutdated = true;
	private _emptyText = '';
	private _graphs: IGraph[] = [];
	/** What gets the focus again when the blocks are made anew. */
	private readonly _focusable = new Map<string, HTMLElement>();
	/** What the user folded or unfolded, by the id of the request. */
	private readonly _folded = new Map<string, boolean>();
	private readonly _foldedResults = new Map<string, boolean>();
	private _selected: { readonly request: string; readonly kind: BlockKind; readonly id: string } | undefined;
	private _scrollTop = 0;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IEditorService editorService: IEditorService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@IOpenerService private readonly _openerService: IOpenerService,
		@IAiReviewService reviewService: IAiReviewService,
		@ICommandService commandService: ICommandService,
	) {
		super(AiViewPane.ID, group, telemetryService, themeService, storageService, editorService, reviewService, commandService);
	}

	protected createEditor(parent: HTMLElement): void {
		this._createParts(parent, localize('toolbar', "AI View"));
		this._root.classList.add('ai-view');
		this._message.classList.add('over');
		this._fillToolbar(store => {
			store.add(this._instantiationService.createInstance(ProjectButton, this._toolbar));
			this._summary = append(this._toolbar, $('span.core-view-hint', { role: 'status' }));
			this._addSearch(store);
		});
		this._content = append(this._scroller, $('.ai-view-content'));
		this._register(addDisposableListener(this._scroller, EventType.SCROLL, () => {
			if (this.isVisible()) {
				this._scrollTop = this._scroller.scrollTop;
				this._scheduleRender();
			}
		}));
		this._register(addDisposableListener(this._scroller, EventType.CLICK, event => {
			if (isBackground(event.target) && isHTMLElement(event.target) && !event.target.closest('.ai-view-block')) {
				this._select(undefined);
			}
		}));
		this._register(addDisposableListener(this._root, EventType.KEY_DOWN, event => {
			const pressed = new StandardKeyboardEvent(event);
			if (pressed.equals(KeyMod.CtrlCmd | KeyCode.KeyF)) {
				event.preventDefault();
				event.stopPropagation();
				this._search.focus();
				this._search.select();
			} else if (this._selected && pressed.equals(KeyCode.Escape)) {
				event.stopPropagation();
				this._select(undefined);
			}
		}));
	}

	private _addSearch(store: DisposableStore): void {
		const node = append(this._toolbar, $('.ai-view-search'));
		const label = localize('search', "Search decisions and reasons");
		this._search = store.add(new InputBox(node, undefined, { placeholder: label, ariaLabel: label, inputBoxStyles: defaultInputBoxStyles }));
		const scheduler = store.add(new RunOnceScheduler(() => this._find(this._search.value.trim()), 150));
		store.add(this._search.onDidChange(() => scheduler.schedule()));
		store.add(addDisposableListener(node, EventType.KEY_DOWN, event => {
			if (new StandardKeyboardEvent(event).equals(KeyCode.Escape)) {
				event.stopPropagation();
				if (this._search.value) {
					this._search.value = '';
				} else {
					this._root.focus();
				}
			}
		}));
	}

	/** Leaves only the requests with `query`, from the whole log. */
	private _find(query: string): void {
		if (query !== this._query) {
			this._query = query;
			this._foldedResults.clear();
			this._scroller.scrollTop = this._scrollTop = 0;
			this._reader?.setReadsAll(!!query);
			this._refill();
		}
	}

	override async setInput(input: AiViewInput, options: ICoreViewOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this._projectService.load(options?.from?.uri);
		if (this._reader) {
			// Not every change of a file is told.
			this._reader.refresh();
		} else {
			this._data.value = new DisposableStore();
			this._reader = this._data.value.add(this._instantiationService.createInstance(AiLogReader));
			this._data.value.add(this._reader.onDidChange(() => this._refill()));
			this._addWaitingSection(this._data.value, this._content, this._instantiationService);
		}
		this._schedule();
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		if (visible) {
			// Out of the window it loses that.
			this._scroller.scrollTop = this._scrollTop;
		}
	}

	private _refill(): void {
		this._isOutdated = true;
		this._schedule();
	}

	// --- the blocks

	protected _update(): void {
		this._waiting?.update();
		this._showMessage();
		if (!this._isOutdated || !this._reader) {
			return;
		}
		this._isOutdated = false;
		const { hasEarlier, isReady } = this._reader;
		const requests = this._query ? this._reader.requests.filter(request => hasText(request, this._query)) : this._reader.requests;
		const isSearching = !!this._query && (hasEarlier || !isReady);
		if (this._query) {
			this._summary.textContent = isSearching ? localize('searching', "Searching…") : localize('found', "Requests found: {0}", requests.length);
		} else {
			const today = requests.filter(({ time }) => daysAgo(time) === 0);
			this._summary.textContent = localize('today', "Today: decisions {0}, reasons {1}", count(today, 'decisions'), count(today, 'reasons'));
		}
		this._emptyText = !isReady || isSearching || requests.length ? ''
			: this._query ? localize('notFound', "No decision or reason has \"{0}\".", this._query)
				: localize('nothing', "No decisions about this project yet. What AI Assist decides while it works, and its reasons, will be here.");
		this._showMessage();

		const active = this._root.ownerDocument.activeElement;
		const focused = isHTMLElement(active) && this._content.contains(active) ? active.dataset.key : undefined;
		// What the user looks at stays where it is when something comes above it.
		const anchor = this._scrollTop > 0 ? this._sections().find(section => section.offsetTop + section.offsetHeight > this._scrollTop) : undefined;
		const anchorTop = anchor?.offsetTop ?? 0;

		this._contentStore.clear();
		this._focusable.clear();
		this._graphs = [];
		reset(this._content);
		if (requests.length) {
			const heads = append(this._content, $('.ai-view-heads'));
			append(heads, $('span')).textContent = localize('reasons', "Reasons");
			append(heads, $('span')).textContent = localize('decisions', "Decisions");
		}
		requests.forEach((request, index) => {
			const day = daysAgo(request.time);
			if (index ? day !== daysAgo(requests[index - 1].time) : day > 0) {
				append(this._content, $('.ai-view-day')).textContent = day === 0 ? localize('dayToday', "Today") : day === 1 ? localize('dayYesterday', "Yesterday") : dayFormat.value.format(request.time);
			}
			this._addRequest(request, this._query ? this._foldedResults.get(request.id) ?? index >= unfoldedResults : this._folded.get(request.id) ?? index >= unfoldedRequests);
		});
		if (hasEarlier && !this._query) {
			addButton(this._content, 'text.ai-view-earlier', localize('earlier', "Show Earlier"), undefined, () => this._reader?.readEarlier(), this._contentStore, this._hoverService);
		}
		this._showSelection();

		const now = anchor && this._sections().find(section => section.dataset.request === anchor.dataset.request);
		if (now) {
			this._scroller.scrollTop = this._scrollTop + now.offsetTop - anchorTop;
			this._scrollTop = this._scroller.scrollTop;
		}
		if (focused) {
			this._focusable.get(focused)?.focus({ preventScroll: true });
		}
	}

	/** The suggestions take its place. */
	private _showMessage(): void {
		this._message.textContent = this._waiting?.isEmpty === false ? '' : this._emptyText;
		this._message.classList.toggle('empty', !this._message.textContent);
	}

	private _sections(): HTMLElement[] {
		return [...this._content.children].filter((node): node is HTMLElement => isHTMLElement(node) && !!node.dataset.request);
	}

	private _addRequest(request: ILogRequest, isFolded: boolean): void {
		const section = append(this._content, $('.ai-view-request'));
		section.dataset.request = request.id;
		section.classList.toggle('folded', isFolded);
		const head = addButton(section, 'ai-view-request-head', '', undefined, () => {
			(this._query ? this._foldedResults : this._folded).set(request.id, !isFolded);
			this._refill();
		}, this._contentStore, this._hoverService);
		head.dataset.key = request.id;
		this._focusable.set(request.id, head);
		head.setAttribute('aria-expanded', String(!isFolded));
		head.append(renderIcon(isFolded ? Codicon.chevronRight : Codicon.chevronDown));
		append(head, $('span.time')).textContent = timeFormat.value.format(request.time);
		append(head, $('span.mode')).textContent = request.mode.charAt(0).toUpperCase() + request.mode.slice(1);
		const text = append(head, $('span.text'));
		this._showText(text, oneLine(request.text) || localize('picture', "Picture"));
		this._showWhenCut(text, request.text);
		append(head, $('span.count')).textContent = localize('counts', "Decisions {0} · Reasons {1}", request.decisions.length, request.reasons.length);
		if (isFolded) {
			return;
		}

		const domNode = append(section, $('.ai-view-graph'));
		const reasonsNode = append(domNode, $('.ai-view-column'));
		const svg = domNode.appendChild(domNode.ownerDocument.createElementNS(svgNamespace, 'svg'));
		svg.setAttribute('aria-hidden', 'true');
		const decisionsNode = append(domNode, $('.ai-view-column'));
		const texts = new Map(request.reasons.map(({ id, text }) => [id, text]));
		const reasons = new Map(request.reasons.map(reason => {
			const block = this._addBlock(reasonsNode, request, 'reason', reason.id, reason.text, localize('reasonLabel', "Reason: {0}", reason.text));
			if (reason.source) {
				const row = append(block, $('.ai-view-details'));
				if (reason.place) {
					this._addPlace(row, reason.source, reason.place);
				} else if (/^https?:\/\/\S+$/i.test(reason.source)) {
					const address = reason.source;
					this._addLink(row, address, () => this._openerService.open(address, { openExternal: true }));
				} else {
					this._addSource(row, reason.source);
				}
			}
			return [reason.id, block];
		}));
		const decisions = new Map(request.decisions.map(decision => {
			const because = decision.reasons.map(id => texts.get(id)).filter(text => text !== undefined);
			const block = this._addBlock(decisionsNode, request, 'decision', decision.id, decision.text, localize('decisionLabel', "Decision: {0}. Reasons: {1}", decision.text, because.join('; ')));
			const row = append(block, $('.ai-view-details'));
			for (const action of decision.actions) {
				if (action.place) {
					this._addPlace(row, actionLabel(action), action.place);
				} else {
					this._addSource(row, actionLabel(action));
				}
			}
			append(row, $('span.time')).textContent = timeFormat.value.format(decision.time);
			return [decision.id, block];
		}));
		this._graphs.push({ request, domNode, svg, reasons, decisions });
	}

	private _addBlock(parent: HTMLElement, request: ILogRequest, kind: BlockKind, id: string, text: string, label: string): HTMLElement {
		const block = append(parent, $(`.ai-view-block.${kind}`, { role: 'group', tabindex: '0', 'aria-label': label }));
		const key = `${request.id} ${kind} ${id}`;
		block.dataset.key = key;
		this._focusable.set(key, block);
		this._showText(append(block, $('.ai-view-text')), text);
		const toggle = () => {
			const isSelected = this._selected?.request === request.id && this._selected.kind === kind && this._selected.id === id;
			this._select(isSelected ? undefined : { request: request.id, kind, id });
		};
		this._contentStore.add(addDisposableListener(block, EventType.CLICK, () => {
			// The text can be selected to copy it.
			if (this._root.ownerDocument.getSelection()?.isCollapsed !== false) {
				toggle();
			}
		}));
		this._contentStore.add(addDisposableListener(block, EventType.KEY_DOWN, event => {
			const pressed = new StandardKeyboardEvent(event);
			if (event.target === block && (pressed.equals(KeyCode.Enter) || pressed.equals(KeyCode.Space))) {
				event.preventDefault();
				toggle();
			}
		}));
		return block;
	}

	private _addPlace(parent: HTMLElement, label: string, place: ILogPlace): void {
		this._addLink(parent, label, () => {
			const uri = this._reader?.resolve(place);
			if (uri) {
				this._openCode(uri, place.line ?? 1);
			}
		});
	}

	private _addLink(parent: HTMLElement, label: string, open: () => void): void {
		const button = addButton(parent, 'ai-view-link', '', localize('openPlace', "Open {0}", label), open, this._contentStore, this._hoverService);
		this._showText(append(button, $('span')), label);
	}

	private _addSource(parent: HTMLElement, text: string): void {
		const node = append(parent, $('span.source'));
		this._showText(node, text);
		this._showWhenCut(node, text);
	}

	/** Marks what the user looks for in the text. */
	private _showText(node: HTMLElement, text: string): void {
		let shown = 0;
		for (const { start, end } of findInText(text, this._query)) {
			node.append(text.slice(shown, start));
			append(node, $('mark')).textContent = text.slice(start, end);
			shown = end;
		}
		node.append(text.slice(shown));
	}

	/** Shows the whole text over a node that has no room for it. */
	private _showWhenCut(node: HTMLElement, text: string): void {
		this._contentStore.add(this._hoverService.setupDelayedHover(node, () => ({ content: node.scrollWidth > node.clientWidth ? text : '' })));
	}

	// --- the arrows

	protected _render(): void {
		this._waiting?.render();
		for (const graph of this._graphs) {
			this._drawArrows(graph);
		}
		this._showSelection();
	}

	private _drawArrows({ request, domNode, svg, reasons, decisions }: IGraph): void {
		svg.replaceChildren();
		const { left } = domNode.getBoundingClientRect();
		const { left: start, width } = svg.getBoundingClientRect();
		svg.setAttribute('viewBox', `0 0 ${width} ${domNode.offsetHeight}`);
		const middleOf = (block: HTMLElement) => block.offsetTop + block.offsetHeight / 2;
		for (const decision of request.decisions) {
			const target = decisions.get(decision.id)!;
			const sources = decision.reasons.flatMap(id => {
				const block = reasons.get(id);
				return block ? [{ id, y: middleOf(block), x: block.offsetLeft + block.offsetWidth - (start - left) }] : [];
			}).sort((a, b) => a.y - b.y);
			const gap = Math.min(arrowGap, (target.offsetHeight - 12) / sources.length);
			sources.forEach(({ id, x, y }, index) => {
				const end = middleOf(target) + (index - (sources.length - 1) / 2) * gap;
				const tip = target.offsetLeft - (start - left) - 1;
				const line = tip - arrowLength + 1;
				const middle = (x + line) / 2;
				const arrow = svg.appendChild(svg.ownerDocument.createElementNS(svgNamespace, 'g'));
				arrow.dataset.reason = id;
				arrow.dataset.decision = decision.id;
				for (const [name, d] of [['line', `M${x} ${y}C${middle} ${y} ${middle} ${end} ${line} ${end}`], ['head', `M${tip} ${end}L${tip - arrowLength} ${end - 4.5}V${end + 4.5}Z`]]) {
					const path = arrow.appendChild(svg.ownerDocument.createElementNS(svgNamespace, 'path'));
					path.setAttribute('class', name);
					path.setAttribute('d', d);
				}
			});
		}
	}

	// --- what is selected, and what it is joined to

	private _select(selected: typeof this._selected): void {
		this._selected = selected;
		this._showSelection();
	}

	private _showSelection(): void {
		const selected = this._selected;
		for (const { request, svg, reasons, decisions } of this._graphs) {
			const related = selected?.request === request.id ? connected(request, selected.kind, selected.id) : undefined;
			for (const [kind, blocks, ids] of [['reason', reasons, related?.reasons], ['decision', decisions, related?.decisions]] as const) {
				for (const [id, block] of blocks) {
					block.classList.toggle('is-related', !!ids?.has(id));
					block.classList.toggle('is-selected', !!related && selected?.kind === kind && selected.id === id);
				}
			}
			for (const arrow of [...svg.children] as SVGGElement[]) {
				const isRelated = !!related?.reasons.has(arrow.dataset.reason ?? '') && related.decisions.has(arrow.dataset.decision ?? '');
				arrow.classList.toggle('is-related', isRelated);
			}
			// Over the others.
			svg.append(...[...svg.children].filter(arrow => arrow.classList.contains('is-related')));
		}
	}
}

function count(requests: readonly ILogRequest[], what: 'decisions' | 'reasons'): number {
	return requests.reduce((sum, request) => sum + request[what].length, 0);
}

/** How many days ago that was, by the calendar. */
function daysAgo(time: number): number {
	const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	return Math.round((midnight(new Date()) - midnight(new Date(time))) / 86_400_000);
}
