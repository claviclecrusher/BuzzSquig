/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, addDisposableListener, append, EventType, isHTMLElement, reset } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { raceTimeout } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun, waitForState } from '../../../../base/common/observable.js';
import { basename, isEqual, isEqualOrParent } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { observableConfigValue } from '../../../../platform/observable/common/platformObservableUtils.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { autoCheckSetting, comparisonViewEditorId, IComparedBlock, IComparedPlace, IComparedRule, ICoreComparisonService, ICoreProjectService, ICoreSymbolMapService, RuleState, SymbolMapState } from '../common/coreView.js';
import { ISymbolEntry } from '../common/symbolMap.js';
import { folderOf, rulesInProject } from './coreComparisonService.js';
import { ICoreRegion } from './coreRegions.js';
import { addButton, estimateEditorHeight, iconButton, IRegionHost, maxEditorHeight, regionHeaderHeight, RegionView } from './coreViewBlocks.js';
import { ComparisonViewInput, ICoreViewOptions } from './coreViewInput.js';
import { codeLineHeight, ProjectButton } from './coreViewToolbar.js';
import { loadMath, renderMathText } from './mathText.js';
import { ProjectViewPane } from './projectViewPane.js';

/** Code this far outside of the visible part is there already. */
const overscan = 600;
/** Of code that is not loaded yet. */
const unknownHeight = 80;

const stateIcons: Record<RuleState, ThemeIcon> = { kept: Codicon.pass, broken: Codicon.error, check: Codicon.question };
const stateLabels: Record<RuleState, string> = {
	kept: localize('kept', "Kept"),
	broken: localize('isBroken', "Broken"),
	check: localize('needsCheck', "Needs a check"),
};
const states: readonly RuleState[] = ['kept', 'broken', 'check'];

/** The place in the view where a piece of code is, or will be once it is near the visible part. */
interface ISlot {
	readonly node: HTMLElement;
	place: IComparedPlace;
	/** How many pieces of code its block has. */
	readonly siblings: number;
	region?: ICoreRegion;
}

/** The rules of the project, in their order, each next to the code that belongs to it. */
export class ComparisonViewPane extends ProjectViewPane<RegionView> {

	static readonly ID = comparisonViewEditorId;

	private _content!: HTMLElement;
	private readonly _contentStore = this._register(new DisposableStore());
	private readonly _slots = new Map<string, ISlot>();
	/** What gets the focus again when the blocks are made anew. */
	private readonly _focusable = new Map<string, HTMLElement>();
	private _blocks: { readonly state: RuleState; readonly node: HTMLElement }[] = [];
	private _shown = '';
	private _mathLoading: Promise<void> | undefined;
	private _isReady = false;
	private _showsUnlinked = true;
	private _scrollTop = 0;
	private _editorWidth = 0;
	private readonly _host: IRegionHost;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IEditorService editorService: IEditorService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ICoreComparisonService private readonly _comparisonService: ICoreComparisonService,
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@IAiReviewService reviewService: IAiReviewService,
		@IModelService private readonly _modelService: IModelService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService commandService: ICommandService,
		@ILabelService private readonly _labelService: ILabelService,
		@IConfigurationService private readonly _configurationService: IConfigurationService,
		@ITextResourceConfigurationService private readonly _textConfigurationService: ITextResourceConfigurationService,
		@IQuickInputService private readonly _quickInputService: IQuickInputService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@ILogService private readonly _logService: ILogService,
	) {
		super(ComparisonViewPane.ID, group, telemetryService, themeService, storageService, editorService, reviewService, commandService);
		const pane = this;
		this._host = {
			get overflowNode() { return pane._overflow; },
			get editorWidth() { return pane._editorWidth; },
			maxEditorHeight,
			openCode: (uri, line) => this._openCode(uri, line),
			setEditorHeight: (id, height) => this._setEditorHeight(id, height),
			hold: () => { },
			release: () => { },
			noteOf: ({ id }) => this._slots.get(id)?.place.isByUser ? localize('byUser', "Linked by you") : '',
			removalOf: ({ id }) => (this._slots.get(id)?.siblings ?? 0) > 1 ? () => this._comparisonService.unlink([id]) : undefined,
		};
	}

	protected createEditor(parent: HTMLElement): void {
		this._createParts(parent, localize('toolbar', "Comparison View"));
		this._root.classList.add('comparison-view');
		this._message.classList.add('over');
		this._content = append(this._scroller, $('.comparison-view-content'));
		this._register(addDisposableListener(this._scroller, EventType.SCROLL, () => {
			if (this.isVisible()) {
				this._scrollTop = this._scroller.scrollTop;
				this._scheduleRender();
			}
		}));
	}

	override async setInput(input: ComparisonViewInput, options: ICoreViewOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		// For the names of the functions.
		this._symbolMapService.load();
		this._projectService.load(options?.from?.uri);
		if (this._data.value) {
			this._comparisonService.refresh();
		} else {
			const store = this._data.value = new DisposableStore();
			store.add(this._comparisonService.follow());
			this._addWaitingSection(store, this._content, this._instantiationService);
			const isAutomatic = observableConfigValue(autoCheckSetting, false, this._configurationService);
			store.add(autorun(reader => {
				this._projectService.current.read(reader);
				this._comparisonService.rules.read(reader);
				this._comparisonService.progress.read(reader);
				this._symbolMapService.files.read(reader);
				isAutomatic.read(reader);
				for (const file of this._reviewService.pendingFiles.read(reader)) {
					file.hunks.read(reader);
				}
				this._schedule();
			}));
			this._comparisonService.whenReady().finally(() => {
				this._isReady = true;
				this._schedule();
			});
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

	// --- from the data to the blocks

	protected _update(): void {
		this._waiting?.update();
		const rules = rulesInProject(this._comparisonService.rules.get(), this._projectService.current.get());
		const progress = this._comparisonService.progress.get();
		this._fillToolbar(store => this._fillComparisonToolbar(rules, store));
		this._message.textContent = this._isReady && !rules.length && this._waiting?.isEmpty !== false ? localize('nothing', "No rules yet. Write down what the code of this project has to keep to with Edit Rules.") : '';
		this._message.classList.toggle('empty', !this._message.textContent);

		const shown = JSON.stringify([!!progress, this._showsUnlinked, rules.map(({ id, line, section, isChecked, isChanged, blocks }) => [id, line, section, isChecked, isChanged, blocks.map(({ title, state, note, places }) => [title, state, note, places.map(({ id, isLost, isByUser }) => [id, isLost, isByUser])])])]);
		if (shown === this._shown) {
			for (const place of rules.flatMap(({ blocks }) => blocks.flatMap(({ places }) => places))) {
				const slot = this._slots.get(place.id);
				if (slot) {
					slot.place = place;
				}
			}
			return;
		}
		this._shown = shown;
		this._fill(rules, !!progress);
	}

	private _fill(rules: readonly IComparedRule[], isBusy: boolean): void {
		const active = this._root.ownerDocument.activeElement;
		const focused = isHTMLElement(active) && this._content.contains(active) ? active : undefined;
		// What the user looks at stays where it is when something comes above it.
		const anchor = this._scrollTop > 0 ? this._sections().find(section => section.offsetTop + section.offsetHeight > this._scrollTop) : undefined;
		const anchorTop = anchor?.offsetTop ?? 0;

		this._contentStore.clear();
		this._focusable.clear();
		this._slots.clear();
		this._blocks = [];
		// The code editors are kept and get their new places in `_render`.
		reset(this._content);
		const linked = rules.filter(rule => !isWithoutCode(rule));
		const unlinked = rules.filter(isWithoutCode);
		if (linked.length) {
			const heads = append(this._content, $('.comparison-heads'));
			append(heads, $('span')).textContent = localize('rules', "Rules");
			append(heads, $('span')).textContent = localize('code', "Code");
		}
		const isOneFolder = this._workspaceService.getWorkspace().folders.length < 2 && rules.every(({ uri }) => isEqual(uri, rules[0].uri));
		linked.forEach((rule, index) => {
			const isNewSection = !index || rule.section !== linked[index - 1].section || rule.uri.toString() !== linked[index - 1].uri.toString();
			const names = [isOneFolder ? '' : this._folderName(rule), rule.section].filter(name => name);
			if (isNewSection && names.length) {
				this._addText(append(this._content, $('.comparison-section')), names.join(' · '));
			}
			this._addRule(rule, isBusy);
		});
		if (unlinked.length) {
			this._addUnlinked(unlinked);
		}

		const now = anchor && this._sections().find(section => section.dataset.rule === anchor.dataset.rule);
		if (now) {
			this._scroller.scrollTop = this._scrollTop + now.offsetTop - anchorTop;
			this._scrollTop = this._scroller.scrollTop;
		}
		this._place();
		if (focused) {
			(this._content.contains(focused) ? focused : this._focusable.get(focused.dataset.key ?? '') ?? this._root).focus({ preventScroll: true });
		}
	}

	/** Text with its LaTeX drawn as formulas, at once or as soon as that can be done. */
	private _addText(parent: HTMLElement, text: string, isOneLine = false): void {
		if (!renderMathText(parent, text, isOneLine)) {
			this._loadMath();
		}
	}

	private _loadMath(): void {
		this._mathLoading ??= loadMath().then(() => {
			if (!this._store.isDisposed) {
				this._shown = '';
				this._schedule();
			}
		}, error => this._logService.error('[coreView] formulas cannot be drawn', error));
	}

	private _sections(): HTMLElement[] {
		return [...this._content.children].filter((node): node is HTMLElement => isHTMLElement(node) && !!node.dataset.rule);
	}

	private _folderName(rule: IComparedRule): string {
		const uri = folderOf(rule);
		return this._workspaceService.getWorkspace().folders.find(folder => isEqual(folder.uri, uri))?.name ?? basename(uri);
	}

	private _addRule(rule: IComparedRule, isBusy: boolean): void {
		const state: RuleState = rule.blocks.some(block => block.state === 'broken') ? 'broken' : !rule.blocks.length || rule.blocks.some(block => block.state === 'check') ? 'check' : 'kept';
		const section = append(this._content, $('.comparison-rule', { role: 'group', 'aria-label': rule.text }));
		section.dataset.rule = rule.id;
		const card = append(append(section, $('.comparison-side')), $(`.comparison-card.is-${state}`));
		this._addText(append(card, $('.comparison-text')), rule.text);
		const details = append(card, $('.comparison-details'));
		this._addRuleLink(details, rule);
		append(details, $('span.count')).textContent = rule.blocks.length === 1 ? localize('oneBlock', "1 block") : localize('blocks', "{0} blocks", rule.blocks.length);
		const check = iconButton(details, Codicon.refresh, localize('checkRule', "Find the code of this rule and check it again"), () => this._comparisonService.check([rule.id]), this._contentStore, this._hoverService);
		check.disabled = isBusy;
		this._keepFocus(check, `check ${rule.id}`);
		this._addLinkButton(details, rule);

		const blocks = append(section, $('.comparison-blocks'));
		if (!rule.blocks.length) {
			const node = append(blocks, $('.comparison-empty', { tabindex: '-1' }));
			this._blocks.push({ state: 'check', node });
			node.textContent = rule.isChanged ? localize('ruleChanged', "The rule changed after the check.") : localize('notChecked', "Not checked yet.");
		}
		for (const block of rule.blocks) {
			this._addBlock(blocks, block);
		}
	}

	private _addBlock(parent: HTMLElement, block: IComparedBlock): void {
		const { title, state, note, places } = block;
		const label = title || localize('linkedCode', "Code that you linked");
		const node = append(parent, $(`.comparison-block.is-${state}`, { role: 'group', 'aria-label': `${label}: ${stateLabels[state]}`, tabindex: '-1' }));
		this._blocks.push({ state, node });
		const head = append(node, $('.comparison-block-head'));
		this._addText(append(head, $('.title')), label);
		const tag = append(head, $('span.state'));
		tag.append(renderIcon(stateIcons[state]));
		append(tag, $('span')).textContent = stateLabels[state];
		iconButton(head, Codicon.close, localize('unlinkBlock', "Take this block out of the rule"), () => this._comparisonService.unlink(places.map(({ id }) => id)), this._contentStore, this._hoverService);
		if (note) {
			this._addText(append(node, $('.note')), note);
		}
		for (const place of places) {
			if (place.isLost) {
				append(node, $('.comparison-lost')).textContent = this._labelService.getUriLabel(place.uri, { relative: true });
			} else {
				this._slots.set(place.id, { node: append(node, $('.comparison-slot')), place, siblings: places.length });
			}
		}
	}

	private _addUnlinked(rules: readonly IComparedRule[]): void {
		const section = append(this._content, $('.comparison-unlinked'));
		section.dataset.rule = 'unlinked';
		const head = addButton(section, 'comparison-unlinked-head', rules.length === 1 ? localize('oneUnlinked', "1 rule without code") : localize('unlinked', "{0} rules without code", rules.length), undefined, () => {
			this._showsUnlinked = !this._showsUnlinked;
			this._schedule();
		}, this._contentStore, this._hoverService);
		head.prepend(renderIcon(this._showsUnlinked ? Codicon.chevronDown : Codicon.chevronRight));
		head.setAttribute('aria-expanded', String(this._showsUnlinked));
		this._keepFocus(head, 'unlinked');
		for (const rule of this._showsUnlinked ? rules : []) {
			const row = append(section, $('.comparison-row'));
			this._addText(append(row, $('span.text')), rule.text, true);
			this._addRuleLink(row, rule);
			this._addLinkButton(row, rule);
		}
	}

	private _addRuleLink(parent: HTMLElement, { id, uri, line }: IComparedRule): void {
		const button = addButton(parent, 'ai-view-link', `${basename(uri)}:${line}`, localize('openRule', "Open the rule"), () => this._openCode(uri, line), this._contentStore, this._hoverService);
		this._keepFocus(button, `open ${id}`);
	}

	private _addLinkButton(parent: HTMLElement, rule: IComparedRule): void {
		const button = iconButton(parent, Codicon.add, localize('linkCode', "Link code to this rule. For single lines, select them in the editor and choose Link to a Rule in the context menu."), () => this._pickCode(rule), this._contentStore, this._hoverService);
		this._keepFocus(button, `link ${rule.id}`);
	}

	private _keepFocus(node: HTMLElement, key: string): void {
		node.dataset.key = key;
		this._focusable.set(key, node);
	}

	/** Lets the user choose a function or class. */
	private async _pickCode(rule: IComparedRule): Promise<void> {
		const folder = folderOf(rule);
		const items = (async () => {
			this._symbolMapService.load();
			await raceTimeout(waitForState(this._symbolMapService.state, state => state !== SymbolMapState.Loading && state !== SymbolMapState.Idle), 20_000);
			return [...this._symbolMapService.files.get()].flatMap(([key, symbols]) => {
				const uri = URI.parse(key);
				const path = this._labelService.getUriLabel(uri, { relative: true });
				return isEqualOrParent(uri, folder) && this._projectService.contains(uri) ? symbols.map((symbol): IQuickPickItem & { readonly uri: URI; readonly symbol: ISymbolEntry } => ({ label: symbol.name, description: `${path}:${symbol.startLine}`, uri, symbol })) : [];
			});
		})();
		const picked = await this._quickInputService.pick(items, { placeHolder: localize('pickCode', "The function or class that belongs to the rule"), matchOnDescription: true });
		if (picked) {
			await this._comparisonService.link(rule.id, picked.uri, picked.symbol.startLine, picked.symbol.endLine);
		}
	}

	// --- the bar

	private _fillComparisonToolbar(rules: readonly IComparedRule[], store: DisposableStore): void {
		const progress = this._comparisonService.progress.get();
		store.add(this._instantiationService.createInstance(ProjectButton, this._toolbar));
		append(this._toolbar, $('span.core-view-hint')).textContent = rules.length === 1 ? localize('oneRule', "1 rule") : localize('ruleCount', "{0} rules", rules.length);
		// A rule without blocks is one thing to check itself, unless it was found to have no code.
		const found = rules.flatMap((rule): RuleState[] => rule.blocks.length || isWithoutCode(rule) ? rule.blocks.map(({ state }) => state) : ['check']);
		for (const state of states) {
			const count = found.filter(other => other === state).length;
			if (count) {
				const button = addButton(this._toolbar, `text.comparison-count.is-${state}`, stateLabels[state], localize('goToNext', "Go to the next block: {0}", stateLabels[state]), () => this._goTo(state), store, this._hoverService);
				button.prepend(renderIcon(stateIcons[state]));
				append(button, $('span')).textContent = String(count);
				button.setAttribute('aria-label', localize('goToNextOf', "Go to the next block: {0} ({1})", stateLabels[state], count));
			}
		}
		append(this._toolbar, $('.core-view-space'));
		addButton(this._toolbar, 'text', localize('editRules', "Edit Rules"), localize('editRulesTip', "Open .nazar/rules.md, the rules of this project"), () => this._commandService.executeCommand('aiAssist.openProjectRules'), store, this._hoverService);
		const isAutomatic = this._configurationService.getValue<boolean>(autoCheckSetting) === true;
		addButton(this._toolbar, 'toggle', localize('auto', "Auto"), localize('autoTip', "Check rules and blocks again by itself, ten seconds after they changed. Each time it sends a request to the model of the chat."),
			() => this._configurationService.updateValue(autoCheckSetting, !isAutomatic), store, this._hoverService).setAttribute('aria-pressed', String(isAutomatic));
		if (progress) {
			const label = progress.total ? localize('stopAt', "Stop ({0} of {1})", progress.done, progress.total) : localize('stop', "Stop");
			addButton(this._toolbar, 'text', label, localize('stopTip', "Stop the check. What is done stays."), () => this._comparisonService.stop(), store, this._hoverService);
		} else {
			addButton(this._toolbar, 'text.primary', localize('check', "Find Code and Check"), localize('checkTip', "Have the AI find the code of every rule and check it, with the model of the chat"), () => this._comparisonService.check(), store, this._hoverService).disabled = !rules.length;
		}
	}

	/** Goes to the next block in this state, on from the one the user looks at. */
	private _goTo(state: RuleState): void {
		const wanted = this._blocks.filter(block => block.state === state);
		const active = this._root.ownerDocument.activeElement;
		const from = this._blocks.findIndex(({ node }) => node.contains(active));
		const next = wanted.find(block => this._blocks.indexOf(block) > from) ?? wanted[0];
		if (next) {
			next.node.focus({ preventScroll: true });
			next.node.scrollIntoView({ block: 'nearest' });
			this._scheduleRender();
		}
	}

	// --- the code

	/** Makes room for all code, and puts the editors that are there where they belong now. */
	private _place(): void {
		const lineHeight = codeLineHeight(this._textConfigurationService);
		for (const [id, view] of [...this._views]) {
			const slot = this._slots.get(id);
			if (!slot) {
				this._views.deleteAndDispose(id);
			} else if (view.domNode.parentElement !== slot.node) {
				slot.node.append(view.domNode);
			}
		}
		for (const [id, slot] of this._slots) {
			slot.region = this._regionOf(slot);
			const height = this._heights.get(id) ?? (slot.region ? estimateEditorHeight(slot.region, lineHeight, maxEditorHeight) : unknownHeight);
			slot.node.style.minHeight = `${regionHeaderHeight + 2 + height}px`;
		}
		for (const id of [...this._heights.keys()]) {
			if (!this._slots.has(id)) {
				this._heights.delete(id);
			}
		}
	}

	private _regionOf({ place, region: before }: ISlot): ICoreRegion | undefined {
		const { id, uri, startLine, endLine } = place;
		const model = this._modelService.getModel(uri);
		if (!model) {
			return undefined;
		}
		const review = this._reviewService.getFile(uri);
		const hunks = review?.pending.get() ? review.hunks.get().filter(({ modified }) => modified.startLineNumber <= endLine + 1 && modified.endLineNumberExclusive >= startLine) : [];
		const symbol = this._symbolMapService.files.get().get(uri.toString())
			?.filter(symbol => symbol.startLine <= startLine && startLine <= symbol.endLine)
			.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
		const isSame = before && before.model === model && before.startLine === startLine && before.endLine === endLine && before.symbol === symbol
			&& before.hunks.length === hunks.length && before.hunks.every((hunk, index) => hunk === hunks[index]);
		return isSame ? before : { id, uri, nodeId: uri.toString(), model, startLine, endLine: Math.min(endLine, model.getLineCount()), symbol, marks: [], hunks, own: [], committed: undefined, isNewFile: false };
	}

	protected _render(): void {
		this._waiting?.render();
		this._place();
		const slots = [...this._slots];
		const width = Math.max(0, (slots[0]?.[1].node.clientWidth ?? 0) - 2);
		if (width !== this._editorWidth) {
			this._editorWidth = width;
			for (const [, view] of this._views) {
				view.layout();
			}
		}
		const { top, bottom } = this._scroller.getBoundingClientRect();
		// Read before anything is drawn, so that the places are computed once.
		const near = new Set(slots.filter(([, { node }]) => {
			const box = node.getBoundingClientRect();
			return box.bottom > top - overscan && box.top < bottom + overscan;
		}).map(([id]) => id));
		for (const [id, { node, region }] of slots) {
			let view = this._views.get(id);
			if (!region || !near.has(id) && !view?.editor.hasWidgetFocus()) {
				this._views.deleteAndDispose(id);
				continue;
			}
			if (!view) {
				view = this._instantiationService.createInstance(RegionView, this._host);
				this._views.set(id, view);
				node.append(view.domNode);
			}
			view.update(region);
		}
	}
}

/** Whether the check found that a rule is not about the code. */
function isWithoutCode({ isChecked, isChanged, blocks }: IComparedRule): boolean {
	return isChecked && !isChanged && !blocks.length;
}
