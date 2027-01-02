/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/aiReview.css';
import { $, append, DisposableResizeObserver, getWindow } from '../../../../base/browser/dom.js';
import { structuralEquals } from '../../../../base/common/equals.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived, derivedOpts, IObservable, IReader, observableSignalFromEvent, observableValue } from '../../../../base/common/observable.js';
import { themeColorFromId } from '../../../../base/common/themables.js';
import { ICodeEditor, IOverlayWidget, IOverlayWidgetPosition, MouseTargetType } from '../../../../editor/browser/editorBrowser.js';
import { ObservableCodeEditor, observableCodeEditor } from '../../../../editor/browser/observableCodeEditor.js';
import { LineSource, renderLines, RenderOptions } from '../../../../editor/browser/widget/diffEditor/components/diffEditorViewZones/renderLines.js';
import { diffAddDecoration, diffDeleteDecoration, diffLineAddDecorationBackground } from '../../../../editor/browser/widget/diffEditor/registrations.contribution.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { CursorColumns } from '../../../../editor/common/core/cursorColumns.js';
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { IEditorContribution, ScrollType } from '../../../../editor/common/editorCommon.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { TokenizationRegistry } from '../../../../editor/common/languages.js';
import { IModelDeltaDecoration, ITextModel, MinimapPosition, OverviewRulerLane, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { InlineDecoration, InlineDecorationType } from '../../../../editor/common/viewModel/inlineDecorations.js';
import { localize } from '../../../../nls.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { minimapGutterAddedBackground, minimapGutterDeletedBackground, minimapGutterModifiedBackground, overviewRulerAddedForeground, overviewRulerDeletedForeground, overviewRulerModifiedForeground } from '../../scm/common/quickDiff.js';
import { AiReviewCommandId, ctxAiReviewFilePending, IAiReviewFile, IAiReviewService } from '../common/aiReview.js';
import { ctxInCoreView } from '../../coreView/common/coreView.js';
import { AiReviewBar, ReviewButtons } from './aiReviewBar.js';

export const lineAddDecoration = ModelDecorationOptions.createDynamic({ ...diffLineAddDecorationBackground, stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });
const addDecoration = ModelDecorationOptions.createDynamic({ ...diffAddDecoration, stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });

function rulerDecoration(overviewRulerColor: string, minimapColor: string): ModelDecorationOptions {
	return ModelDecorationOptions.createDynamic({
		description: 'ai-review-ruler',
		overviewRuler: { color: themeColorFromId(overviewRulerColor), position: OverviewRulerLane.Left },
		minimap: { color: themeColorFromId(minimapColor), position: MinimapPosition.Gutter },
	});
}

const addedRuler = rulerDecoration(overviewRulerAddedForeground, minimapGutterAddedBackground);
const removedRuler = rulerDecoration(overviewRulerDeletedForeground, minimapGutterDeletedBackground);
const modifiedRuler = rulerDecoration(overviewRulerModifiedForeground, minimapGutterModifiedBackground);

/** The lines a cursor is on when it is at `hunk`. Removed lines are not in the text: the line below them stands for them. */
export function hunkLines(hunk: DetailedLineRangeMapping, model: ITextModel): { first: number; last: number } {
	if (hunk.modified.isEmpty) {
		const line = Math.min(hunk.modified.startLineNumber, model.getLineCount());
		return { first: line, last: line };
	}
	return { first: hunk.modified.startLineNumber, last: hunk.modified.endLineNumberExclusive - 1 };
}

/**
 * Whether to mark what differs within the lines. That helps to compare a line with the one it became;
 * where the number of lines is different the marks fall on unrelated pieces of text.
 */
function hasMarksWithinLines(hunk: DetailedLineRangeMapping): boolean {
	return hunk.original.length === hunk.modified.length;
}

/** Fills `domNode` with the lines that `hunk` took away. Returns how many lines high that is. */
export function renderRemovedLines(editor: ICodeEditor, original: ITextModel, hunk: DetailedLineRangeMapping, domNode: HTMLElement): number {
	original.tokenization.forceTokenization(Math.max(1, hunk.original.endLineNumberExclusive - 1));
	const source = new LineSource(
		hunk.original.mapToLineArray(line => original.tokenization.getLineTokens(line)),
		[],
		original.mightContainNonBasicASCII(),
		original.mightContainRTL(),
	);
	const inline = !hasMarksWithinLines(hunk) ? [] : (hunk.innerChanges ?? [])
		.filter(change => !change.originalRange.isEmpty())
		.map(change => new InlineDecoration(change.originalRange.delta(-(hunk.original.startLineNumber - 1)), diffDeleteDecoration.className!, InlineDecorationType.Regular));
	return renderLines(source, RenderOptions.fromEditor(editor), inline, domNode, true).heightInLines;
}

/** The theme gave the code other colors, and the texts have them. Removed lines are drawn only once, so they have to be drawn again. */
export const onDidChangeTokenColors = Event.debounce(Event.filter(TokenizationRegistry.onDidChange, event => event.changedColorMap), () => undefined, 0);

/** How long after a key the user still counts as typing. */
const typingPause = 10_000;

/** Shows the AI changes in an editor and lets the user go through them. */
export class AiReviewController extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.aiReview';

	static get(editor: ICodeEditor): AiReviewController | null {
		return editor.getContribution<AiReviewController>(AiReviewController.ID);
	}

	/** The review of the file in the editor, also when nothing in it waits any more. */
	readonly file: IObservable<IAiReviewFile | undefined>;

	private readonly _editorObs: ObservableCodeEditor;
	/** There an editor shows only a part of the file, and the changes are gone through from outside. */
	private readonly _isInCoreView: boolean;
	private _lastKeyTime = -Infinity;
	private readonly _hoveredHunk = observableValue<DetailedLineRangeMapping | undefined>(this, undefined);

	constructor(
		private readonly _editor: ICodeEditor,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IHoverService private readonly _hoverService: IHoverService,
	) {
		super();
		this._editorObs = observableCodeEditor(_editor);
		this._register(_editor.onKeyDown(() => this._lastKeyTime = Date.now()));
		this._isInCoreView = !!ctxInCoreView.getValue(contextKeyService);
		this.file = derived(this, reader => {
			const model = this._editorObs.model.read(reader);
			return model ? this._reviewService.getFile(model.uri, reader) : undefined;
		});

		const filePending = ctxAiReviewFilePending.bindTo(contextKeyService);
		this._register(toDisposable(() => filePending.reset()));
		this._register(autorun(reader => filePending.set(!!this.file.read(reader)?.pending.read(reader))));

		const tokenColors = observableSignalFromEvent(this, onDidChangeTokenColors);
		this._register(autorun(reader => {
			const file = this.file.read(reader);
			if (file?.pending.read(reader)) {
				tokenColors.read(reader);
				this._editorObs.getOption(EditorOption.fontInfo).read(reader);
				this._editorObs.getOption(EditorOption.lineHeight).read(reader);
				this._renderHunks(file, file.hunks.read(reader), reader.store);
			}
		}));

		const isInMultiDiffEditor = !!EditorContextKeys.inMultiDiffEditor.getValue(contextKeyService);
		if (!isInMultiDiffEditor && !this._isInCoreView) {
			this._register(autorun(reader => {
				const file = this.file.read(reader);
				if (file && this._reviewService.pendingFiles.read(reader).length) {
					this._renderBar(file, reader.store);
				}
			}));
		}
	}

	// --- going through the changes

	/** The change at the cursor. */
	currentHunk(reader?: IReader): DetailedLineRangeMapping | undefined {
		const file = this.file.read(reader);
		const position = reader ? this._editorObs.cursorPosition.read(reader) : this._editor.getPosition();
		return position ? file?.hunks.read(reader).find(hunk => {
			const { first, last } = hunkLines(hunk, file.modified);
			return first <= position.lineNumber && position.lineNumber <= last;
		}) : undefined;
	}

	/** Goes to the next or previous change. Returns false when there is none in that direction. */
	go(direction: 'next' | 'previous', wrap: boolean, keepsFocus = false): boolean {
		const file = this.file.get();
		const line = this._editor.getPosition()?.lineNumber;
		const hunks = file?.hunks.get() ?? [];
		if (!file || line === undefined || !hunks.length) {
			return false;
		}
		const target = direction === 'next'
			? hunks.find(hunk => hunkLines(hunk, file.modified).first > line) ?? (wrap ? hunks[0] : undefined)
			: hunks.findLast(hunk => hunkLines(hunk, file.modified).last < line) ?? (wrap ? hunks[hunks.length - 1] : undefined);
		if (!target) {
			return false;
		}
		this.reveal(target, keepsFocus);
		return true;
	}

	get isUserTyping(): boolean {
		return Date.now() - this._lastKeyTime < typingPause;
	}

	/** Puts the cursor on `hunk`. With `keepsFocus` the user can go on typing where they are, such as in the chat. */
	reveal(hunk: DetailedLineRangeMapping, keepsFocus = false): void {
		const { first, last } = hunkLines(hunk, this._editor.getModel()!);
		this._editor.setPosition(new Position(first, 1));
		// The reason and the removed lines are above the first line of the change, and lines that stick to the top may cover them.
		const top = this._editor.getTopForLineNumber(first, true);
		const height = this._editor.getBottomForLineNumber(last) - top;
		const { height: viewHeight } = this._editor.getLayoutInfo();
		const margin = Math.min(viewHeight / 4, 5 * this._editor.getOption(EditorOption.lineHeight));
		const scrollTop = this._editor.getScrollTop();
		if (top < scrollTop + margin || top + height > scrollTop + viewHeight) {
			this._editor.setScrollPosition({ scrollTop: top - Math.max(margin, (viewHeight - height) / 2), scrollLeft: 0 }, ScrollType.Smooth);
		}
		if (!keepsFocus) {
			this._editor.focus();
		}
	}

	/** Decides about `hunk` and goes to the next one. */
	async decide(decision: 'accept' | 'reject', hunk: DetailedLineRangeMapping, keepsFocus = false): Promise<void> {
		const file = this.file.get();
		if (!file) {
			return;
		}
		const { first } = hunkLines(hunk, file.modified);
		const goOn = () => {
			if (this.file.get() !== file || !file.hunks.get().length || this._isInCoreView) {
				return;
			}
			const next = file.hunks.get().find(other => hunkLines(other, file.modified).last >= first) ?? file.hunks.get()[0];
			this.reveal(next, keepsFocus);
		};
		if (decision === 'reject') {
			await this._reviewService.rejectHunk(file, hunk, goOn);
		} else if (await this._reviewService.acceptHunk(file, hunk)) {
			goOn();
		}
	}

	// --- the changes in the text

	private _renderHunks(file: IAiReviewFile, hunks: readonly DetailedLineRangeMapping[], store: DisposableStore): void {
		// A diff editor shows the changes itself.
		const inDiffEditor = this._editor.getOption(EditorOption.inDiffEditor);
		const isNew = file.isNew.get();
		/** The change that a zone belongs to: its removed lines or its reason. */
		const zones = new Map<string, DetailedLineRangeMapping>();
		const zoneHeights = new Map<DetailedLineRangeMapping, number>();

		if (!inDiffEditor) {
			const decorations: IModelDeltaDecoration[] = [];
			for (const hunk of hunks) {
				// The one line of an empty text is not new.
				const range = file.isDeleted ? undefined : hunk.modified.toInclusiveRange();
				if (range) {
					decorations.push({ range, options: lineAddDecoration });
					decorations.push({ range, options: isNew || hunk.original.isEmpty ? addedRuler : modifiedRuler });
				} else {
					const { first } = hunkLines(hunk, file.modified);
					decorations.push({ range: new Range(first, 1, first, 1), options: removedRuler });
				}
				if (hasMarksWithinLines(hunk) && !isNew) {
					for (const change of hunk.innerChanges ?? []) {
						if (!change.modifiedRange.isEmpty()) {
							decorations.push({ range: change.modifiedRange, options: addDecoration });
						}
					}
				}
			}
			const collection = this._editor.createDecorationsCollection(decorations);
			store.add(toDisposable(() => collection.clear()));

			this._editor.changeViewZones(accessor => {
				for (const hunk of hunks) {
					if (isNew || hunk.original.isEmpty) {
						continue;
					}
					const domNode = $('.ai-review-removed-lines.view-lines.line-delete.monaco-mouse-cursor-text');
					const heightInLines = renderRemovedLines(this._editor, file.original, hunk, domNode);
					zoneHeights.set(hunk, heightInLines);
					zones.set(accessor.addZone({ afterLineNumber: hunk.modified.startLineNumber - 1, heightInLines, domNode, marginDomNode: $('.gutter-delete'), ordinal: 50000 }), hunk);
				}
			});
			const removedIds = [...zones.keys()];
			store.add(toDisposable(() => this._editor.changeViewZones(accessor => removedIds.forEach(id => accessor.removeZone(id)))));
		}
		this._renderReasons(file, hunks, zones, store);

		// Accept and Reject of the change at the mouse or the cursor, or else of the first one.
		this._hoveredHunk.set(undefined, undefined);
		const hunkAt = (line: number) => hunks.find(hunk => {
			const { first, last } = hunkLines(hunk, file.modified);
			return first <= line && line <= last;
		});
		const versionId = file.modified.getVersionId();
		store.add(this._editor.onMouseMove(event => {
			if (event.target.type === MouseTargetType.OVERLAY_WIDGET) {
				return;
			}
			const zone = event.target.type === MouseTargetType.CONTENT_VIEW_ZONE || event.target.type === MouseTargetType.GUTTER_VIEW_ZONE ? zones.get(event.target.detail.viewZoneId) : undefined;
			this._hoveredHunk.set(zone ?? (event.target.position ? hunkAt(event.target.position.lineNumber) : undefined), undefined);
		}));
		store.add(this._editor.onMouseLeave(() => this._hoveredHunk.set(undefined, undefined)));
		store.add(this._editor.onMouseDown(event => {
			// The removed lines are not text: a click on them goes to their change.
			const hunk = event.target.type === MouseTargetType.CONTENT_VIEW_ZONE ? zones.get(event.target.detail.viewZoneId) : undefined;
			if (hunk) {
				this._editor.setPosition(new Position(hunkLines(hunk, file.modified).first, 1));
				this._editor.focus();
			}
		}));

		store.add(autorun(reader => {
			const hovered = this._hoveredHunk.read(reader);
			const current = this.currentHunk(reader);
			// Away from all changes, as in a file that has just been opened, the first one shows what can be done.
			const shown = new Set(hovered || current ? [hovered, current] : [hunks.find(hunk => !this._isHidden(hunkLines(hunk, file.modified).first))]);
			for (const hunk of shown) {
				if (hunk && hunks.includes(hunk) && file.modified.getVersionId() === versionId) {
					this._renderHunkButtons(hunk, zoneHeights.get(hunk) ?? 0, reader.store);
				}
			}
		}));
	}

	/** Says above each change why the AI made it, with a line for each of its edits, until the change is decided or the user closes that. */
	private _renderReasons(file: IAiReviewFile, hunks: readonly DetailedLineRangeMapping[], zones: Map<string, DetailedLineRangeMapping>, store: DisposableStore): void {
		for (const hunk of hunks) {
			const reasons = derivedOpts<readonly string[]>({ owner: this, equalsFn: structuralEquals }, reader => file.reasonsOf(hunk, reader));
			store.add(autorun(reader => {
				const texts = reasons.read(reader);
				if (!texts.length) {
					return;
				}
				const domNode = $('.ai-review-reason', { role: 'note', 'aria-label': localize('reasonLabel', "Why the AI made this change: {0}", texts.join('; ')) });
				const list = append(domNode, $('.texts'));
				for (const text of texts) {
					const label = append(list, $('span.text'));
					label.textContent = text;
					reader.store.add(this._hoverService.setupDelayedHover(label, () => ({ content: text })));
				}
				const buttons = this._instantiationService.createInstance(ReviewButtons, () => this._editor.focus());
				buttons.iconFor(domNode, reader.store, Codicon.close, localize('closeReason', "Close"), () => file.dismissReasons(hunk));

				// The zone makes room; what is in it lies below the text and gets no clicks, so the bubble is above it.
				const widget = new ReasonBubble(this._editor, domNode, this._indentationOf(hunk, file));
				this._editor.addOverlayWidget(widget);
				let id = '';
				this._editor.changeViewZones(accessor => {
					id = accessor.addZone({
						afterLineNumber: hunk.modified.startLineNumber - 1,
						heightInPx: reasonHeight(texts.length),
						domNode: $('div'),
						// Above the removed lines, also those of a diff editor.
						ordinal: 1,
						onDomNodeTop: top => widget.setTop(top),
					});
				});
				zones.set(id, hunk);
				reader.store.add(toDisposable(() => {
					zones.delete(id);
					this._editor.changeViewZones(accessor => accessor.removeZone(id));
					this._editor.removeOverlayWidget(widget);
				}));
				reader.store.add(this._editor.onDidLayoutChange(() => this._editor.layoutOverlayWidget(widget)));
			}));
		}
	}

	/** Where the text of a change starts, in columns. */
	private _indentationOf(hunk: DetailedLineRangeMapping, file: IAiReviewFile): number {
		const [model, lines] = hunk.modified.isEmpty ? [file.original, hunk.original] : [file.modified, hunk.modified];
		const { tabSize } = file.modified.getOptions();
		const line = lines.mapToLineArray(line => model.getLineContent(line)).find(text => text.trim()) ?? '';
		return CursorColumns.visibleColumnFromColumn(line, line.length - line.trimStart().length + 1, tabSize);
	}

	/** Whether `line` is folded or, in the structure view, in another part of the file. */
	private _isHidden(line: number): boolean {
		return !!this._editor._getViewModel()?.getHiddenAreas().some(range => range.startLineNumber <= line && line <= range.endLineNumber);
	}

	private _renderHunkButtons(hunk: DetailedLineRangeMapping, removedLines: number, store: DisposableStore): void {
		const domNode = $('.ai-review-hunk-buttons');
		const buttons = this._instantiationService.createInstance(ReviewButtons, () => this._editor.focus());
		buttons.text(domNode, store, AiReviewCommandId.AcceptHunk, localize('accept', "Accept"), () => this.decide('accept', hunk), true);
		buttons.text(domNode, store, AiReviewCommandId.RejectHunk, localize('reject', "Reject"), () => this.decide('reject', hunk));
		const widget = new HunkButtons(this._editor, hunk, removedLines, () => reasonHeight(this.file.get()?.reasonsOf(hunk).length ?? 0), domNode);
		this._editor.addOverlayWidget(widget);
		store.add(toDisposable(() => this._editor.removeOverlayWidget(widget)));
		store.add(Event.any<unknown>(this._editor.onDidScrollChange, this._editor.onDidLayoutChange)(() => this._editor.layoutOverlayWidget(widget)));
		// Made in a hidden editor, as when the AI edits behind another tab, they have no size until it is shown.
		const sizeObserver = store.add(new DisposableResizeObserver('AiReviewController.hunkButtons', () => this._editor.layoutOverlayWidget(widget), getWindow(this._editor.getContainerDomNode())));
		store.add(sizeObserver.observe(domNode));
		this._editor.layoutOverlayWidget(widget);
	}

	// --- the bar at the bottom

	private _renderBar(file: IAiReviewFile, store: DisposableStore): void {
		let widget: IOverlayWidget | undefined = undefined;
		const layout = () => widget && this._editor.layoutOverlayWidget(widget);
		const bar = store.add(this._instantiationService.createInstance(AiReviewBar, file.uri, {
			hunks: reader => file.hunks.read(reader).length,
			current: reader => {
				const current = this.currentHunk(reader);
				return current ? file.hunks.read(reader).indexOf(current) : -1;
			},
			focus: () => this._editor.focus(),
			onDidChangeSize: () => layout(),
		}));
		const added: IOverlayWidget = {
			getId: () => 'aiReview.bar',
			getDomNode: () => bar.domNode,
			getPosition: () => {
				const { contentLeft, contentWidth, height, horizontalScrollbarHeight } = this._editor.getLayoutInfo();
				return {
					stackOrdinal: 2,
					preference: {
						top: height - bar.domNode.offsetHeight - horizontalScrollbarHeight - 12,
						left: contentLeft + Math.max(0, (contentWidth - bar.domNode.offsetWidth) / 2),
					},
				};
			},
		};
		this._editor.addOverlayWidget(added);
		widget = added;
		store.add(toDisposable(() => this._editor.removeOverlayWidget(added)));
		store.add(this._editor.onDidLayoutChange(layout));
		layout();
	}
}

/** The bubble with a line for each of `count` reasons, its tip, and the space around it. */
function reasonHeight(count: number): number {
	return count && 34 + (count - 1) * 18;
}

/** Why the AI made a change, above it. */
class ReasonBubble implements IOverlayWidget {

	private static _lastId = 0;
	private readonly _id = `aiReview.reason.${ReasonBubble._lastId++}`;
	private _top = -1000;

	constructor(
		private readonly _editor: ICodeEditor,
		private readonly _domNode: HTMLElement,
		private readonly _indentation: number,
	) { }

	/** `top` is far outside when the zone is out of view. */
	setTop(top: number): void {
		this._top = top;
		this._editor.layoutOverlayWidget(this);
	}

	getId(): string {
		return this._id;
	}

	getDomNode(): HTMLElement {
		return this._domNode;
	}

	getPosition(): IOverlayWidgetPosition {
		const { contentLeft, contentWidth, verticalScrollbarWidth } = this._editor.getLayoutInfo();
		const { spaceWidth } = this._editor.getOption(EditorOption.fontInfo);
		// Deep in the code there is still room for some words.
		const indentation = Math.min(this._indentation * spaceWidth, contentWidth / 3);
		this._domNode.style.maxWidth = `${Math.max(0, contentWidth - indentation - 2 * verticalScrollbarWidth)}px`;
		return { stackOrdinal: 0, preference: { top: this._top + 2, left: contentLeft + indentation } };
	}
}

/** Accept and Reject at the top right of a change. They stay in view while any of the change is. */
class HunkButtons implements IOverlayWidget {

	private static _lastId = 0;
	private readonly _id = `aiReview.hunkButtons.${HunkButtons._lastId++}`;

	constructor(
		private readonly _editor: ICodeEditor,
		private readonly _hunk: DetailedLineRangeMapping,
		private readonly _removedLines: number,
		/** How high the reason above the change is. */
		private readonly _reasonHeight: () => number,
		private readonly _domNode: HTMLElement,
	) { }

	getId(): string {
		return this._id;
	}

	getDomNode(): HTMLElement {
		return this._domNode;
	}

	getPosition(): IOverlayWidgetPosition | null {
		const model = this._editor.getModel();
		if (!model) {
			return null;
		}
		const { contentLeft, contentWidth, verticalScrollbarWidth, height } = this._editor.getLayoutInfo();
		const lineHeight = this._editor.getOption(EditorOption.lineHeight);
		const scrollTop = this._editor.getScrollTop();
		const start = this._hunk.modified.startLineNumber;
		const removedHeight = this._removedLines * lineHeight;
		const isAtEnd = start > model.getLineCount();
		const textTop = (isAtEnd ? this._editor.getBottomForLineNumber(model.getLineCount()) + this._reasonHeight() + removedHeight : this._editor.getTopForLineNumber(start)) - scrollTop;
		const top = textTop - removedHeight;
		const bottom = this._hunk.modified.isEmpty ? textTop : this._editor.getBottomForLineNumber(this._hunk.modified.endLineNumberExclusive - 1) - scrollTop;
		if (bottom <= 0 || top >= height) {
			return { preference: { top: -1000, left: 0 } };
		}
		const buttonsHeight = this._domNode.offsetHeight;
		return {
			stackOrdinal: 1,
			preference: {
				// Nor is it cut off at the bottom, as in an editor of a few lines.
				top: Math.min(Math.max(top, Math.min(0, bottom - buttonsHeight)), Math.max(0, height - buttonsHeight)),
				left: contentLeft + contentWidth - 2 * verticalScrollbarWidth - this._domNode.offsetWidth,
			},
		};
	}
}
