/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import './media/coreView.css';
import { $, append, Dimension, getWindow, isHTMLElement, reset, scheduleAtNextAnimationFrame } from '../../../../base/browser/dom.js';
import { DisposableMap, DisposableStore, IDisposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ITextEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AiReviewController } from '../../aiReview/browser/aiReviewController.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { shownRange } from '../common/shownCode.js';
import { CoreRegions, ICoreRegion } from './coreRegions.js';
import { CoreViewCodeEditor } from './coreViewCodeEditor.js';
import { WaitingSection } from './waitingSection.js';

interface IProjectViewPart extends IDisposable {
	/** Draws what changed while the view was hidden, since a code editor outside of the page draws nothing. */
	redraw(): void;
	readonly editors: readonly CoreViewCodeEditor[];
}

/** What the views of the project have in common: a bar over a part that scrolls, in the structure view and the algorithm view with code editors that are only there while they are visible. */
export abstract class ProjectViewPane<TView extends IProjectViewPart = IProjectViewPart> extends EditorPane {

	protected _root!: HTMLElement;
	protected _toolbar!: HTMLElement;
	protected _message!: HTMLElement;
	protected _scroller!: HTMLElement;
	/** For lists and hovers of the code editors, which would be cut off or misplaced in the part that scrolls. */
	protected _overflow!: HTMLElement;

	/** The suggestions of the AI, in a view that is not about the code of the project. */
	protected _waiting: WaitingSection | undefined;
	protected readonly _data = this._register(new MutableDisposable<DisposableStore>());
	protected _regions: CoreRegions | undefined;
	protected readonly _views = this._register(new DisposableMap<string, TView>());
	/** How high the code editor of each region wants to be. */
	protected readonly _heights = new Map<string, number>();
	protected _dimension = new Dimension(0, 0);
	/** The code editor with the AI change that the user went to last. */
	private _changeEditor: ICodeEditor | undefined;
	private readonly _toolbarStore = this._register(new DisposableStore());
	private readonly _frame = this._register(new MutableDisposable<IDisposable>());
	private _needsUpdate = false;
	/** Where the cursor was in a code editor that went away while the user was in it. */
	private _lostCursor: { readonly model: ITextModel; readonly selection: Selection } | undefined;

	constructor(
		id: string,
		group: IEditorGroup,
		telemetryService: ITelemetryService,
		themeService: IThemeService,
		storageService: IStorageService,
		private readonly _editorService: IEditorService,
		protected readonly _reviewService: IAiReviewService,
		protected readonly _commandService: ICommandService,
	) {
		super(id, group, telemetryService, themeService, storageService);
	}

	/** The code editor with the AI change that the user went to last, while it is there. */
	get changeEditor(): ICodeEditor | undefined {
		return this._changeEditor?.hasModel() ? this._changeEditor : undefined;
	}

	protected _revealChange(editor: ICodeEditor, hunk: DetailedLineRangeMapping, keepsFocus: boolean): void {
		this._changeEditor = editor;
		AiReviewController.get(editor)?.reveal(hunk, keepsFocus);
	}

	/** Computes from the data where everything is. */
	protected abstract _update(): void;

	/** Draws what is visible. */
	protected abstract _render(): void;

	protected _createParts(parent: HTMLElement, label: string): void {
		this._root = append(parent, $('.core-view', { tabindex: '-1' }));
		this._toolbar = append(this._root, $('.core-view-toolbar', { role: 'toolbar', 'aria-label': label }));
		this._scroller = append(this._root, $('.core-view-scroller'));
		this._message = append(this._root, $('.core-view-message'));
		this._overflow = append(this._root, $('.core-view-overflow.monaco-editor'));
	}

	/** Puts the suggestions of the AI above `content`. */
	protected _addWaitingSection(store: DisposableStore, content: HTMLElement, instantiationService: IInstantiationService): void {
		this._waiting = store.add(instantiationService.createInstance(WaitingSection, {
			overflowNode: this._overflow,
			scroller: this._scroller,
			openCode: (uri, line) => this._openCode(uri, line),
			schedule: () => this._schedule(),
		}));
		content.before(this._waiting.domNode);
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		if (visible) {
			for (const [, view] of this._views) {
				view.redraw();
			}
			this._schedule();
		} else {
			// Hidden code editors would still work with every key in the files they show.
			this._views.clearAndDisposeAll();
			this._waiting?.hide();
		}
	}

	override dispose(): void {
		// The code editors go before the texts they show.
		this._views.clearAndDisposeAll();
		this._waiting?.hide();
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

	protected _openCode(uri: URI, line: number): void {
		if (this._reviewService.getFile(uri)?.isDeleted) {
			// There is no such file. The editor shows what was in it.
			this._commandService.executeCommand('_aiReview.reveal', uri, false);
			return;
		}
		const options: ITextEditorOptions = { selection: { startLineNumber: line, startColumn: 1 }, pinned: true };
		this._editorService.openEditor({ resource: uri, options }, this.group);
	}

	/** Updates and draws with the next frame. */
	protected _schedule(): void {
		this._needsUpdate = true;
		this._scheduleRender();
	}

	protected _scheduleRender(): void {
		if (!this._frame.value && this._root && this.isVisible()) {
			this._frame.value = scheduleAtNextAnimationFrame(getWindow(this._root), () => {
				this._frame.clear();
				if (this._needsUpdate) {
					this._needsUpdate = false;
					this._update();
				}
				this._keepCursor(() => this._render());
			});
		}
	}

	/**
	 * The code of a class or function gets a new editor when its name changes, also while the user types that name.
	 * What they type next has to arrive there. For a moment the symbol map can be without the code.
	 */
	private _keepCursor(render: () => void): void {
		const { ownerDocument } = this._root;
		const editors = () => [...this._views].flatMap(([, view]) => view.editors);
		const focused = editors().find(editor => editor.hasWidgetFocus());
		const model = focused?.getModel();
		const selection = focused?.getSelection();
		if (model && selection) {
			this._lostCursor = { model, selection };
		} else if (ownerDocument.activeElement !== this._root) {
			this._lostCursor = undefined;
		}
		render();
		const lost = this._lostCursor;
		if (!lost || ownerDocument.activeElement !== this._root && ownerDocument.activeElement !== ownerDocument.body) {
			return;
		}
		const line = lost.selection.positionLineNumber;
		const editor = editors().find(editor => {
			const shown = editor.getModel() === lost.model && !lost.model.isDisposed() ? shownRange(lost.model, editor.getHiddenAreas()) ?? lost.model.getFullModelRange() : undefined;
			return !!shown && shown.startLineNumber <= line && line <= shown.endLineNumber;
		});
		if (editor) {
			editor.setSelection(lost.selection);
			editor.focus();
		}
	}

	protected _setEditorHeight(id: string, height: number): void {
		if (this._heights.get(id) !== height) {
			this._heights.set(id, height);
			this._schedule();
		}
	}

	protected _forgetHeightsExcept(regions: readonly ICoreRegion[]): void {
		const ids = new Set(regions.map(region => region.id));
		for (const id of [...this._heights.keys()]) {
			if (!ids.has(id)) {
				this._heights.delete(id);
			}
		}
	}

	/** Fills the bar anew. A button in it that had the focus is gone then, so the view gets it. */
	protected _fillToolbar(fill: (store: DisposableStore) => void): void {
		const active = this._root.ownerDocument.activeElement;
		const hadFocus = isHTMLElement(active) && this._toolbar.contains(active);
		this._toolbarStore.clear();
		reset(this._toolbar);
		fill(this._toolbarStore);
		if (hadFocus) {
			this._root.focus();
		}
	}
}
