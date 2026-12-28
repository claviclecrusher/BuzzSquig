/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/aiReview.css';
import { $, addDisposableListener, append, EventType } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived, IObservable, IReader, observableValue } from '../../../../base/common/observable.js';
import { themeColorFromId, ThemeIcon } from '../../../../base/common/themables.js';
import { ICodeEditor, IOverlayWidget, IOverlayWidgetPosition, MouseTargetType } from '../../../../editor/browser/editorBrowser.js';
import { ObservableCodeEditor, observableCodeEditor } from '../../../../editor/browser/observableCodeEditor.js';
import { LineSource, renderLines, RenderOptions } from '../../../../editor/browser/widget/diffEditor/components/diffEditorViewZones/renderLines.js';
import { diffAddDecoration, diffDeleteDecoration, diffLineAddDecorationBackground } from '../../../../editor/browser/widget/diffEditor/registrations.contribution.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { IEditorContribution, ScrollType } from '../../../../editor/common/editorCommon.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { IModelDeltaDecoration, ITextModel, MinimapPosition, OverviewRulerLane, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { InlineDecoration, InlineDecorationType } from '../../../../editor/common/viewModel/inlineDecorations.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { minimapGutterAddedBackground, minimapGutterDeletedBackground, minimapGutterModifiedBackground, overviewRulerAddedForeground, overviewRulerDeletedForeground, overviewRulerModifiedForeground } from '../../scm/common/quickDiff.js';
import { AiReviewCommandId, ctxAiReviewFilePending, IAiReviewFile, IAiReviewService } from '../common/aiReview.js';

const lineAddDecoration = ModelDecorationOptions.createDynamic({ ...diffLineAddDecorationBackground, stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });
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

/** Shows the AI changes in an editor and lets the user go through them. */
export class AiReviewController extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.aiReview';

	static get(editor: ICodeEditor): AiReviewController | null {
		return editor.getContribution<AiReviewController>(AiReviewController.ID);
	}

	/** The review of the file in the editor, also when nothing in it waits any more. */
	readonly file: IObservable<IAiReviewFile | undefined>;

	private readonly _editorObs: ObservableCodeEditor;
	private readonly _hoveredHunk = observableValue<DetailedLineRangeMapping | undefined>(this, undefined);

	constructor(
		private readonly _editor: ICodeEditor,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IKeybindingService private readonly _keybindingService: IKeybindingService,
		@IHoverService private readonly _hoverService: IHoverService,
		@ICommandService private readonly _commandService: ICommandService,
	) {
		super();
		this._editorObs = observableCodeEditor(_editor);
		this.file = derived(this, reader => {
			const model = this._editorObs.model.read(reader);
			return model ? this._reviewService.getFile(model.uri, reader) : undefined;
		});

		const filePending = ctxAiReviewFilePending.bindTo(contextKeyService);
		this._register(toDisposable(() => filePending.reset()));
		this._register(autorun(reader => filePending.set(!!this.file.read(reader)?.pending.read(reader))));

		this._register(autorun(reader => {
			const file = this.file.read(reader);
			if (file?.pending.read(reader)) {
				this._editorObs.getOption(EditorOption.fontInfo).read(reader);
				this._editorObs.getOption(EditorOption.lineHeight).read(reader);
				this._renderHunks(file, file.hunks.read(reader), reader.store);
			}
		}));

		const isInMultiDiffEditor = !!EditorContextKeys.inMultiDiffEditor.getValue(contextKeyService);
		if (!isInMultiDiffEditor) {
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
	go(direction: 'next' | 'previous', wrap: boolean): boolean {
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
		this.reveal(target);
		return true;
	}

	reveal(hunk: DetailedLineRangeMapping): void {
		const { first, last } = hunkLines(hunk, this._editor.getModel()!);
		this._editor.setPosition(new Position(first, 1));
		// The removed lines are above the first line of the change.
		this._editor.revealRangeInCenterIfOutsideViewport(new Range(Math.max(1, first - 1), 1, last, 1), ScrollType.Smooth);
		this._editor.focus();
	}

	/** Decides about `hunk` and goes to the next one. */
	async decide(decision: 'accept' | 'reject', hunk: DetailedLineRangeMapping): Promise<void> {
		const file = this.file.get();
		if (!file) {
			return;
		}
		const { first } = hunkLines(hunk, file.modified);
		const done = decision === 'accept' ? await this._reviewService.acceptHunk(file, hunk) : await this._reviewService.rejectHunk(file, hunk);
		if (!done || this.file.get() !== file || !file.hunks.get().length) {
			return;
		}
		const next = file.hunks.get().find(other => hunkLines(other, file.modified).last >= first) ?? file.hunks.get()[0];
		this.reveal(next);
	}

	// --- the changes in the text

	private _renderHunks(file: IAiReviewFile, hunks: readonly DetailedLineRangeMapping[], store: DisposableStore): void {
		// A diff editor shows the changes itself.
		const inDiffEditor = this._editor.getOption(EditorOption.inDiffEditor);
		const isNew = file.isNew.get();
		const zoneIds: string[] = [];
		const zoneHeights = new Map<DetailedLineRangeMapping, number>();

		if (!inDiffEditor) {
			const decorations: IModelDeltaDecoration[] = [];
			for (const hunk of hunks) {
				const range = hunk.modified.toInclusiveRange();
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
						zoneIds.push('');
						continue;
					}
					const domNode = $('.ai-review-removed-lines.view-lines.line-delete.monaco-mouse-cursor-text');
					const heightInLines = this._renderRemovedLines(file.original, hunk, domNode);
					zoneHeights.set(hunk, heightInLines);
					zoneIds.push(accessor.addZone({ afterLineNumber: hunk.modified.startLineNumber - 1, heightInLines, domNode, marginDomNode: $('.gutter-delete'), ordinal: 50000 }));
				}
			});
			store.add(toDisposable(() => this._editor.changeViewZones(accessor => {
				for (const id of zoneIds) {
					if (id) {
						accessor.removeZone(id);
					}
				}
			})));
		}

		// Accept and Reject of the change at the mouse or the cursor.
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
			const zone = event.target.type === MouseTargetType.CONTENT_VIEW_ZONE || event.target.type === MouseTargetType.GUTTER_VIEW_ZONE ? zoneIds.indexOf(event.target.detail.viewZoneId) : -1;
			this._hoveredHunk.set(zone >= 0 ? hunks[zone] : event.target.position ? hunkAt(event.target.position.lineNumber) : undefined, undefined);
		}));
		store.add(this._editor.onMouseLeave(() => this._hoveredHunk.set(undefined, undefined)));
		store.add(this._editor.onMouseDown(event => {
			// The removed lines are not text: a click on them goes to their change.
			const zone = event.target.type === MouseTargetType.CONTENT_VIEW_ZONE ? zoneIds.indexOf(event.target.detail.viewZoneId) : -1;
			if (zone >= 0) {
				this._editor.setPosition(new Position(hunkLines(hunks[zone], file.modified).first, 1));
				this._editor.focus();
			}
		}));

		store.add(autorun(reader => {
			const shown = new Set([this._hoveredHunk.read(reader), this.currentHunk(reader)]);
			for (const hunk of shown) {
				if (hunk && hunks.includes(hunk) && file.modified.getVersionId() === versionId) {
					this._renderHunkButtons(hunk, zoneHeights.get(hunk) ?? 0, reader.store);
				}
			}
		}));
	}

	private _renderRemovedLines(original: ITextModel, hunk: DetailedLineRangeMapping, domNode: HTMLElement): number {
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
		return renderLines(source, RenderOptions.fromEditor(this._editor), inline, domNode, true).heightInLines;
	}

	private _renderHunkButtons(hunk: DetailedLineRangeMapping, removedLines: number, store: DisposableStore): void {
		const domNode = $('.ai-review-hunk-buttons');
		this._button(domNode, store, AiReviewCommandId.AcceptHunk, localize('accept', "Accept"), () => this.decide('accept', hunk), true);
		this._button(domNode, store, AiReviewCommandId.RejectHunk, localize('reject', "Reject"), () => this.decide('reject', hunk));
		const widget = new HunkButtons(this._editor, hunk, removedLines, domNode);
		this._editor.addOverlayWidget(widget);
		store.add(toDisposable(() => this._editor.removeOverlayWidget(widget)));
		store.add(Event.any<unknown>(this._editor.onDidScrollChange, this._editor.onDidLayoutChange)(() => this._editor.layoutOverlayWidget(widget)));
		this._editor.layoutOverlayWidget(widget);
	}

	// --- the bar at the bottom

	private _renderBar(file: IAiReviewFile, store: DisposableStore): void {
		const domNode = $('.ai-review-bar', { role: 'toolbar', 'aria-label': localize('bar', "AI Changes") });
		const widget: IOverlayWidget = {
			getId: () => 'aiReview.bar',
			getDomNode: () => domNode,
			getPosition: () => {
				const { contentLeft, contentWidth, height, horizontalScrollbarHeight } = this._editor.getLayoutInfo();
				return {
					stackOrdinal: 2,
					preference: {
						top: height - domNode.offsetHeight - horizontalScrollbarHeight - 12,
						left: contentLeft + Math.max(0, (contentWidth - domNode.offsetWidth) / 2),
					},
				};
			},
		};
		this._editor.addOverlayWidget(widget);
		store.add(toDisposable(() => this._editor.removeOverlayWidget(widget)));
		store.add(this._editor.onDidLayoutChange(() => this._editor.layoutOverlayWidget(widget)));

		store.add(autorun(reader => {
			domNode.replaceChildren();
			const files = this._reviewService.pendingFiles.read(reader);
			const hunks = file.hunks.read(reader);
			const fileIndex = files.indexOf(file);

			if (fileIndex < 0) {
				append(domNode, $('span.label')).textContent = localize('fileDone', "Nothing left in this file");
				this._button(domNode, reader.store, AiReviewCommandId.NextFile, files.length === 1 ? localize('nextFileOne', "Next File (1 Left)") : localize('nextFile', "Next File ({0} Left)", files.length), undefined, true);
				this._editor.layoutOverlayWidget(widget);
				return;
			}

			if (hunks.length) {
				this._iconButton(domNode, reader.store, AiReviewCommandId.PreviousHunk, Codicon.arrowUp, localize('previousChange', "Previous Change"));
				const label = append(domNode, $('span.label.count'));
				reader.store.add(autorun(reader => {
					const current = this.currentHunk(reader);
					label.textContent = current
						? localize('changeOf', "{0} of {1}", hunks.indexOf(current) + 1, hunks.length)
						: hunks.length === 1 ? localize('oneChange', "1 change") : localize('changes', "{0} changes", hunks.length);
					this._editor.layoutOverlayWidget(widget);
				}));
				this._iconButton(domNode, reader.store, AiReviewCommandId.NextHunk, Codicon.arrowDown, localize('nextChange', "Next Change"));
				append(domNode, $('span.separator'));
			}
			this._button(domNode, reader.store, AiReviewCommandId.AcceptFile, localize('acceptFile', "Accept File"), undefined, true);
			this._button(domNode, reader.store, AiReviewCommandId.RejectFile, localize('rejectFile', "Reject File"));
			if (files.length > 1) {
				append(domNode, $('span.separator'));
				this._iconButton(domNode, reader.store, AiReviewCommandId.PreviousFile, Codicon.chevronLeft, localize('previousFile', "Previous File"));
				append(domNode, $('span.label.count')).textContent = localize('fileOf', "File {0} of {1}", fileIndex + 1, files.length);
				this._iconButton(domNode, reader.store, AiReviewCommandId.NextFile, Codicon.chevronRight, localize('nextFileTip', "Next File"));
			}
			this._editor.layoutOverlayWidget(widget);
		}));
	}

	private _button(container: HTMLElement, store: DisposableStore, commandId: string, label: string, run?: () => void, primary = false): void {
		const button = append(container, $<HTMLButtonElement>('button.text'));
		button.classList.toggle('primary', primary);
		button.textContent = label;
		this._setUpButton(button, store, commandId, label, run);
	}

	private _iconButton(container: HTMLElement, store: DisposableStore, commandId: string, icon: ThemeIcon, label: string): void {
		const button = append(container, $<HTMLButtonElement>('button.icon'));
		button.setAttribute('aria-label', label);
		button.append(renderIcon(icon));
		this._setUpButton(button, store, commandId, label);
	}

	private _setUpButton(button: HTMLButtonElement, store: DisposableStore, commandId: string, label: string, run?: () => void): void {
		button.type = 'button';
		store.add(this._hoverService.setupDelayedHover(button, () => ({ content: this._keybindingService.appendKeybinding(label, commandId) })));
		// The editor keeps the focus, so that the keys go on working.
		store.add(addDisposableListener(button, EventType.MOUSE_DOWN, event => event.preventDefault()));
		store.add(addDisposableListener(button, EventType.CLICK, event => {
			event.stopPropagation();
			if (run) {
				run();
			} else {
				this._editor.focus();
				this._commandService.executeCommand(commandId);
			}
		}));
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
		const textTop = (isAtEnd ? this._editor.getBottomForLineNumber(model.getLineCount()) + removedHeight : this._editor.getTopForLineNumber(start)) - scrollTop;
		const top = textTop - removedHeight;
		const bottom = this._hunk.modified.isEmpty ? textTop : this._editor.getBottomForLineNumber(this._hunk.modified.endLineNumberExclusive - 1) - scrollTop;
		if (bottom <= 0 || top >= height) {
			return { preference: { top: -1000, left: 0 } };
		}
		const buttonsHeight = this._domNode.offsetHeight;
		return {
			stackOrdinal: 1,
			preference: {
				top: Math.max(top, Math.min(0, bottom - buttonsHeight)),
				left: contentLeft + contentWidth - 2 * verticalScrollbarWidth - this._domNode.offsetWidth,
			},
		};
	}
}
