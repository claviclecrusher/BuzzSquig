/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, append } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived } from '../../../../base/common/observable.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor, IOverlayWidget } from '../../../../editor/browser/editorBrowser.js';
import { ObservableCodeEditor, observableCodeEditor } from '../../../../editor/browser/observableCodeEditor.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { Range } from '../../../../editor/common/core/range.js';
import { IEditorContribution } from '../../../../editor/common/editorCommon.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { localize } from '../../../../nls.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ReviewButtons } from '../../aiReview/browser/aiReviewBar.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { compareMarks, ILines } from '../common/coreMarks.js';
import { CoreViewCommandId, ctxInCoreView, ctxOnCoreMark, ICoreMarksService, ICoreSymbolMapService, IPlacedMark } from '../common/coreView.js';

const shownDecoration = ModelDecorationOptions.register({ description: 'core-view-mark-shown', isWholeLine: true, className: 'core-view-mark-shown' });
const functionDecoration = ModelDecorationOptions.register({ description: 'core-view-function', stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });

/** The marks whose code is there, in the order in which they are gone through. */
export function orderedMarks(marks: readonly IPlacedMark[]): (IPlacedMark & { readonly file: string })[] {
	return marks.filter(mark => !mark.isLost).map(mark => ({ ...mark, file: mark.uri.toString() })).sort(compareMarks);
}

/** The lines the user means: those of the selection, or undefined without one. */
export function selectedLines(editor: ICodeEditor): ILines | undefined {
	const selection = editor.getSelection();
	if (!selection || selection.isEmpty()) {
		return undefined;
	}
	// A selection that ends at the start of a line does not mean that line.
	const isAtStart = selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber;
	return { startLine: selection.startLineNumber, endLine: isAtStart ? selection.endLineNumber - 1 : selection.endLineNumber };
}

/** Knows whether the cursor is in marked code and highlights that code when the user wants it. Asking for the marks also makes them visible in the editors. */
export class CoreMarkController extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.coreMark';

	static get(editor: ICodeEditor): CoreMarkController | null {
		return editor.getContribution<CoreMarkController>(CoreMarkController.ID);
	}

	private readonly _observable: ObservableCodeEditor;
	/** Where the functions of the file are. They move with the text until the next symbol map comes. */
	private _functions: readonly string[] = [];

	constructor(
		private readonly _editor: ICodeEditor,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
		@ICoreSymbolMapService symbolMapService: ICoreSymbolMapService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IWorkspaceContextService workspaceService: IWorkspaceContextService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
		const onMark = ctxOnCoreMark.bindTo(contextKeyService);
		this._observable = observableCodeEditor(_editor);
		this._register(autorun(reader => {
			const uri = this._observable.model.read(reader)?.uri;
			const selection = this._observable.cursorSelection.read(reader);
			onMark.set(!!uri && !!selection && this._marksService.marks.read(reader).some(mark =>
				isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= selection.endLineNumber && selection.startLineNumber <= mark.endLine));
		}));

		const symbols = derived(this, reader => {
			const uri = this._observable.model.read(reader)?.uri;
			return uri && symbolMapService.files.read(reader).get(uri.toString());
		});
		this._register(autorun(reader => {
			const model = this._observable.model.read(reader);
			const functions = (symbols.read(reader) ?? []).filter(symbol => symbol.kind !== 'class' && symbol.endLine <= (model?.getLineCount() ?? 0));
			if (!model || !functions.length) {
				return;
			}
			const ids = model.deltaDecorations([], functions.map(({ startLine, endLine }) => ({ range: new Range(startLine, 1, endLine, model.getLineMaxColumn(endLine)), options: functionDecoration })));
			this._functions = ids;
			reader.store.add(toDisposable(() => {
				this._functions = [];
				if (!model.isDisposed()) {
					model.deltaDecorations(ids, []);
				}
			}));
		}));

		// The structure view and the algorithm view show nothing but such code, and say what is important in another way.
		if (!ctxInCoreView.getValue(contextKeyService) && !EditorContextKeys.inMultiDiffEditor.getValue(contextKeyService) && !_editor.isSimpleWidget) {
			this._register(autorun(reader => {
				const uri = this._observable.model.read(reader)?.uri;
				if (uri && this._marksService.isShown.read(reader) && !this._observable.getOption(EditorOption.inDiffEditor).read(reader) && workspaceService.getWorkspaceFolder(uri)) {
					this._highlight(uri, reader.store);
				}
			}));
		}
	}

	/** The innermost function around the cursor. */
	functionAtCursor(): ILines | undefined {
		const line = this._editor.getPosition()?.lineNumber;
		const model = this._editor.getModel();
		if (!line || !model) {
			return undefined;
		}
		return this._functions
			.map(id => model.getDecorationRange(id))
			.filter(range => !!range && range.startLineNumber <= line && line <= range.endLineNumber)
			.map(range => ({ startLine: range!.startLineNumber, endLine: range!.endLineNumber }))
			.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
	}

	private _highlight(uri: URI, store: DisposableStore): void {
		const decorations = this._editor.createDecorationsCollection();
		store.add(toDisposable(() => decorations.clear()));
		store.add(autorun(reader => {
			decorations.set(this._marksService.marks.read(reader)
				.filter(mark => isEqual(mark.uri, uri) && !mark.isLost)
				.map(mark => ({ range: new Range(mark.startLine, 1, mark.endLine, 1), options: shownDecoration })));
		}));
		this._renderBar(uri, store);
	}

	private _renderBar(uri: URI, store: DisposableStore): void {
		const domNode = $('.ai-review-bar.core-marks-bar', { role: 'toolbar', 'aria-label': localize('bar', "Important Code") });
		const buttons = this._instantiationService.createInstance(ReviewButtons, () => this._editor.focus());
		append(domNode, renderIcon(Codicon.starFull));
		buttons.icon(domNode, store, CoreViewCommandId.PreviousMark, Codicon.arrowUp, localize('previousMark', "Previous Important Code"));
		const label = append(domNode, $('span.label.count'));
		buttons.icon(domNode, store, CoreViewCommandId.NextMark, Codicon.arrowDown, localize('nextMark', "Next Important Code"));
		append(domNode, $('span.separator'));
		buttons.text(domNode, store, CoreViewCommandId.Mark, localize('add', "Add"), undefined, true);
		buttons.text(domNode, store, CoreViewCommandId.Unmark, localize('exclude', "Exclude"));
		const exclude = domNode.lastElementChild as HTMLButtonElement;
		append(domNode, $('span.separator'));
		buttons.iconFor(domNode, store, Codicon.close, localize('close', "Close"), () => this._marksService.isShown.set(false, undefined));

		// The bar of the AI changes has the place at the bottom.
		let isRaised = false;
		const widget: IOverlayWidget = {
			getId: () => 'coreMarks.bar',
			getDomNode: () => domNode,
			getPosition: () => {
				const { contentLeft, contentWidth, height, horizontalScrollbarHeight } = this._editor.getLayoutInfo();
				return {
					stackOrdinal: 2,
					preference: {
						top: height - domNode.offsetHeight - horizontalScrollbarHeight - 12 - (isRaised ? domNode.offsetHeight + 6 : 0),
						left: contentLeft + Math.max(0, (contentWidth - domNode.offsetWidth) / 2),
					},
				};
			},
		};
		this._editor.addOverlayWidget(widget);
		store.add(toDisposable(() => this._editor.removeOverlayWidget(widget)));
		store.add(this._editor.onDidLayoutChange(() => this._editor.layoutOverlayWidget(widget)));
		store.add(autorun(reader => {
			const marks = orderedMarks(this._marksService.marks.read(reader));
			const selection = this._observable.cursorSelection.read(reader);
			const isAtSelection = (mark: IPlacedMark) => !!selection && isEqual(mark.uri, uri) && mark.startLine <= selection.endLineNumber && selection.startLineNumber <= mark.endLine;
			const current = marks.findIndex(isAtSelection);
			label.textContent = current >= 0 ? localize('markOf', "{0} of {1}", current + 1, marks.length)
				: marks.length === 1 ? localize('oneMark', "1 place") : localize('marks', "{0} places", marks.length);
			exclude.disabled = current < 0;
			isRaised = !!this._reviewService.getFile(uri, reader) && this._reviewService.pendingFiles.read(reader).length > 0;
			this._editor.layoutOverlayWidget(widget);
		}));
	}
}
