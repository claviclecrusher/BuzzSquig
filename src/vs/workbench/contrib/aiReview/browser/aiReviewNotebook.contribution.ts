/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, IReader, observableFromEvent, observableSignalFromEvent } from '../../../../base/common/observable.js';
import { isEqual } from '../../../../base/common/resources.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { CellEditState, INotebookEditor, INotebookEditorContribution } from '../../notebook/browser/notebookBrowser.js';
import { registerNotebookContribution } from '../../notebook/browser/notebookEditorExtensions.js';
import { NotebookTextModel } from '../../notebook/common/model/notebookTextModel.js';
import { CellKind, CellUri } from '../../notebook/common/notebookCommon.js';
import { IAiReviewFile, IAiReviewService } from '../common/aiReview.js';
import { AiReviewBar } from './aiReviewBar.js';
import { AiReviewController } from './aiReviewController.js';

const editSource = 'aiReview';

/** What the review adds to a notebook as a whole. The changes in the cells are shown by the controllers of their editors. */
class AiReviewNotebookController extends Disposable implements INotebookEditorContribution {

	static readonly ID = 'workbench.notebook.aiReview';

	constructor(
		private readonly _notebookEditor: INotebookEditor,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
		const model = observableFromEvent(this, this._notebookEditor.onDidChangeModel, () => this._notebookEditor.textModel);
		const attached = observableSignalFromEvent(this, this._notebookEditor.onDidAttachViewModel);
		let wasPending = false;
		this._register(autorun(reader => {
			model.read(reader);
			wasPending = false;
		}));
		this._register(autorun(reader => {
			const notebook = model.read(reader);
			const files = this._reviewService.pendingResources.read(reader);
			if (!notebook || !files.length) {
				return;
			}
			// Stays after the last decision, to lead on to the next file.
			wasPending ||= files.some(uri => isEqual(uri, notebook.uri));
			if (wasPending) {
				this._renderBar(notebook, reader.store);
			}
		}));

		// Rendered Markdown cannot show what changed.
		this._register(autorun(reader => {
			const notebook = model.read(reader);
			attached.read(reader);
			if (notebook && this._notebookEditor.hasModel()) {
				this._openMarkdown(this._files(notebook, reader));
			}
		}));
	}

	private _files(notebook: NotebookTextModel, reader: IReader): readonly IAiReviewFile[] {
		return this._reviewService.pendingFiles.read(reader).filter(file => isEqual(file.resource, notebook.uri));
	}

	private _renderBar(notebook: NotebookTextModel, store: DisposableStore): void {
		const activeEditor = observableSignalFromEvent(this, this._notebookEditor.onDidChangeActiveEditor);
		const activeCell = observableSignalFromEvent(this, this._notebookEditor.onDidChangeActiveCell);
		const bar = store.add(this._instantiationService.createInstance(AiReviewBar, notebook.uri, {
			hunks: reader => this._files(notebook, reader).reduce((sum, file) => sum + file.hunks.read(reader).length, 0),
			current: reader => {
				activeEditor.read(reader);
				activeCell.read(reader);
				const editor = this._notebookEditor.activeCodeEditor;
				const controller = editor && AiReviewController.get(editor);
				const file = controller?.file.read(reader);
				const hunk = controller?.currentHunk(reader);
				if (!file || !hunk) {
					return -1;
				}
				const files = this._files(notebook, reader);
				return files.slice(0, files.indexOf(file)).reduce((sum, other) => sum + other.hunks.read(reader).length, 0) + file.hunks.read(reader).indexOf(hunk);
			},
			focus: () => this._notebookEditor.focus(),
			onDidChangeSize: () => { },
		}));
		bar.domNode.classList.add('in-notebook');
		this._notebookEditor.getDomNode().appendChild(bar.domNode);
		store.add(toDisposable(() => bar.domNode.remove()));
	}

	private _openMarkdown(files: readonly IAiReviewFile[]): void {
		const pending = new Set(files.map(file => CellUri.parse(file.uri)?.handle));
		for (const cell of this._notebookEditor.getCellsInRange()) {
			if (cell.cellKind !== CellKind.Markup) {
				continue;
			}
			if (pending.has(cell.handle)) {
				if (cell.getEditState() !== CellEditState.Editing) {
					cell.updateEditState(CellEditState.Editing, editSource);
				}
			} else if (cell.getEditState() === CellEditState.Editing && cell.editStateSource === editSource) {
				cell.updateEditState(CellEditState.Preview, editSource);
			}
		}
	}
}

registerNotebookContribution(AiReviewNotebookController.ID, AiReviewNotebookController);
