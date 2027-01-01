/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, append, isHTMLElement, reset } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableMap, DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ITextResourceConfigurationService } from '../../../../editor/common/services/textResourceConfiguration.js';
import { localize } from '../../../../nls.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { hunkLines } from '../../aiReview/browser/aiReviewController.js';
import { ICoreProjectService } from '../common/coreView.js';
import { CoreRegions, ICoreRegion } from './coreRegions.js';
import { addButton, estimateEditorHeight, IRegionHost, maxEditorHeight, regionHeaderHeight, RegionView } from './coreViewBlocks.js';
import { codeLineHeight, renderReviewGroup } from './coreViewToolbar.js';

/** Code this far outside of the visible part is there already. */
const overscan = 600;

interface IPlace {
	readonly node: HTMLElement;
	region: ICoreRegion;
}

export interface IWaitingSectionHost {
	readonly overflowNode: HTMLElement;
	/** The part of the view that scrolls. */
	readonly scroller: HTMLElement;
	openCode(uri: URI, line: number): void;
	/** Called when `update` and `render` have something to do. */
	schedule(): void;
}

/** The AI changes of the project that wait for review, above what a view is about: for the views that show other things than the code of the project. */
export class WaitingSection extends Disposable {

	readonly domNode = $('.waiting-section', { role: 'group', 'aria-label': localize('waiting', "AI changes that wait for review") });
	private readonly _head = append(this.domNode, $('.waiting-section-head'));
	private readonly _list = append(this.domNode, $('.waiting-section-list'));

	private readonly _regions: CoreRegions;
	private readonly _views = this._register(new DisposableMap<string, RegionView>());
	private readonly _headStore = this._register(new DisposableStore());
	private readonly _listStore = this._register(new DisposableStore());
	private readonly _places = new Map<string, IPlace>();
	private readonly _heights = new Map<string, number>();
	private _shown = '';
	private _isFolded = false;
	private _width = 0;
	private _current: string | undefined;
	private readonly _regionHost: IRegionHost;

	constructor(
		private readonly _host: IWaitingSectionHost,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@ILabelService private readonly _labelService: ILabelService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ITextResourceConfigurationService private readonly _configurationService: ITextResourceConfigurationService,
	) {
		super();
		const section = this;
		this._regionHost = {
			overflowNode: this._host.overflowNode,
			get editorWidth() { return section._width; },
			maxEditorHeight,
			openCode: (uri, line) => this._host.openCode(uri, line),
			setEditorHeight: (id, height) => {
				if (this._heights.get(id) !== height) {
					this._heights.set(id, height);
					this._host.schedule();
				}
			},
			hold: region => this._regions.hold(region),
			release: () => this._regions.release(),
		};
		this._regions = this._register(this._instantiationService.createInstance(CoreRegions, true, undefined));
		this._register(this._regions.onDidChange(() => this._host.schedule()));
		this.update();
	}

	override dispose(): void {
		// The code editors go before the texts they show.
		this._views.clearAndDisposeAll();
		this.domNode.remove();
		super.dispose();
	}

	get isEmpty(): boolean {
		return !this._places.size;
	}

	/** Hidden code editors would still work with every key in the files they show. */
	hide(): void {
		this._views.clearAndDisposeAll();
	}

	/** Makes the places for the changes of now. */
	update(): void {
		const regions = this._regions.regions.filter(({ hunks, isWholeFile }) => hunks.length || isWholeFile);
		const changes = regions.reduce((sum, { hunks }) => sum + Math.max(1, hunks.length), 0);
		const shown = JSON.stringify([this._isFolded, changes, regions.map(({ id, uri }) => [id, uri.toString()])]);
		if (shown === this._shown) {
			for (const region of regions) {
				this._places.get(region.id)!.region = region;
			}
			return;
		}
		this._shown = shown;
		const active = this.domNode.ownerDocument.activeElement;
		const hadFocus = isHTMLElement(active) && this._head.contains(active);
		this.domNode.classList.toggle('empty', !regions.length);
		this._headStore.clear();
		this._listStore.clear();
		reset(this._head);
		this._places.clear();
		const toggle = addButton(this._head, 'waiting-section-toggle', localize('suggestions', "Suggestions"), undefined, () => {
			this._isFolded = !this._isFolded;
			this._host.schedule();
		}, this._headStore, this._hoverService);
		toggle.prepend(renderIcon(this._isFolded ? Codicon.chevronRight : Codicon.chevronDown));
		toggle.setAttribute('aria-expanded', String(!this._isFolded));
		renderReviewGroup(this._head, changes, direction => this._go(direction), this._reviewService, this._projectService, this._headStore, this._hoverService);
		if (hadFocus) {
			toggle.focus({ preventScroll: true });
		}

		const nodes: HTMLElement[] = [];
		regions.forEach((region, index) => {
			if (!this._isFolded && (!index || regions[index - 1].uri.toString() !== region.uri.toString())) {
				const heading = $('.waiting-section-file');
				addButton(heading, 'text', this._labelService.getUriLabel(region.uri, { relative: true }), localize('openFile', "Open in the editor view"), () => this._host.openCode(region.uri, region.startLine), this._listStore, this._hoverService);
				nodes.push(heading);
			}
			const node = $('.waiting-section-slot');
			this._places.set(region.id, { node, region });
			if (!this._isFolded) {
				nodes.push(node);
			}
		});
		for (const [id, view] of [...this._views]) {
			const place = this._places.get(id);
			if (place && !this._isFolded) {
				const hadFocus = view.editor.hasWidgetFocus();
				place.node.append(view.domNode);
				if (hadFocus) {
					queueMicrotask(() => view.editor.focus());
				}
			} else {
				this._views.deleteAndDispose(id);
			}
		}
		reset(this._list, ...nodes);
		for (const id of [...this._heights.keys()]) {
			if (!this._places.has(id)) {
				this._heights.delete(id);
			}
		}
	}

	/** Draws the code near the visible part. */
	render(): void {
		if (this._isFolded) {
			return;
		}
		const places = [...this._places];
		const lineHeight = codeLineHeight(this._configurationService);
		for (const [id, { node, region }] of places) {
			node.style.minHeight = `${regionHeaderHeight + 2 + (this._heights.get(id) ?? estimateEditorHeight(region, lineHeight, maxEditorHeight))}px`;
		}
		const width = Math.max(0, (places[0]?.[1].node.clientWidth ?? 0) - 2);
		if (width !== this._width) {
			this._width = width;
			for (const [, view] of this._views) {
				view.layout();
			}
		}
		const { top, bottom } = this._host.scroller.getBoundingClientRect();
		const near = new Set(places.filter(([, { node }]) => {
			const box = node.getBoundingClientRect();
			return box.bottom > top - overscan && box.top < bottom + overscan;
		}).map(([id]) => id));
		for (const [id, { node, region }] of places) {
			let view = this._views.get(id);
			if (!near.has(id) && !view?.editor.hasWidgetFocus()) {
				this._views.deleteAndDispose(id);
				continue;
			}
			if (!view) {
				view = this._instantiationService.createInstance(RegionView, this._regionHost);
				this._views.set(id, view);
				node.append(view.domNode);
			}
			view.update(region);
		}
	}

	/** Goes to the next or previous block with a change, around at the end. */
	private _go(direction: 'next' | 'previous'): void {
		this._isFolded = false;
		this.update();
		const ids = [...this._places.keys()];
		const index = ids.indexOf(this._current ?? '');
		const next = ids[direction === 'next' ? (index + 1) % ids.length : (Math.max(index, 0) + ids.length - 1) % ids.length];
		const place = this._places.get(next);
		if (!place) {
			return;
		}
		this._current = next;
		place.node.scrollIntoView({ block: 'nearest' });
		this.render();
		const editor = this._views.get(next)?.editor;
		const [hunk] = place.region.hunks;
		if (editor && hunk) {
			editor.setPosition({ lineNumber: hunkLines(hunk, place.region.model).first, column: 1 });
			editor.focus();
		}
	}
}
