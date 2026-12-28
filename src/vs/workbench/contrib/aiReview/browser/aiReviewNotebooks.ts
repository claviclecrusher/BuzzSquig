/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { streamToBuffer, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Event } from '../../../../base/common/event.js';
import { IReference } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { SaveReason } from '../../../common/editor.js';
import { SnapshotContext } from '../../../services/workingCopy/common/fileWorkingCopy.js';
import { NotebookCellTextModel } from '../../notebook/common/model/notebookCellTextModel.js';
import { NotebookTextModel } from '../../notebook/common/model/notebookTextModel.js';
import { CellEditType, CellKind, CellUri, ICellDto2, IResolvedNotebookEditorModel } from '../../notebook/common/notebookCommon.js';
import { INotebookEditorModelResolverService } from '../../notebook/common/notebookEditorModelResolverService.js';
import { INotebookService } from '../../notebook/common/notebookService.js';
import { IAiReviewNewCell } from '../common/aiReview.js';

/** What the review does with notebooks as a whole: adding and removing cells, saving, and going back. */
export class AiReviewNotebooks {

	constructor(
		@INotebookService private readonly _notebookService: INotebookService,
		@INotebookEditorModelResolverService private readonly _resolverService: INotebookEditorModelResolverService,
	) { }

	isNotebook(uri: URI): boolean {
		return uri.path.toLowerCase().endsWith('.ipynb');
	}

	/** The notebook, kept loaded until the reference is disposed. */
	resolve(uri: URI): Promise<IReference<IResolvedNotebookEditorModel>> {
		return this._resolverService.resolve(uri);
	}

	/** Resolves when the notebook, if it is loaded, is not being loaded again because its file changed. That can replace its cells. */
	async settled(uri: URI): Promise<void> {
		if (this._notebookService.getNotebookTextModel(uri)) {
			const reference = await this.resolve(uri);
			try {
				await reference.object.load({ joinReload: true });
			} finally {
				reference.dispose();
			}
		}
	}

	/** The notebook of a cell, when it is loaded. */
	getModel(cell: URI): NotebookTextModel | undefined {
		const parsed = CellUri.parse(cell);
		return parsed && this._notebookService.getNotebookTextModel(parsed.notebook);
	}

	/** Where a cell is in its notebook, and -1 when it is gone or the notebook is not loaded. */
	indexOf(cell: URI): number {
		return this.getModel(cell)?.cells.findIndex(other => isEqual(other.uri, cell)) ?? -1;
	}

	/** Fires with the address of a notebook that was saved. */
	get onDidSave(): Event<URI> {
		return this._resolverService.onDidSaveNotebook;
	}

	isDirty(uri: URI): boolean {
		return this._resolverService.isDirty(uri);
	}

	async save(uri: URI): Promise<void> {
		const reference = await this.resolve(uri);
		try {
			if (!await reference.object.save({ reason: SaveReason.AUTO, skipSaveParticipants: true })) {
				throw new Error('The notebook was not saved');
			}
		} finally {
			reference.dispose();
		}
	}

	/** Adds a cell. Undo in the notebook takes it away again. */
	insert(notebook: NotebookTextModel, { index, isMarkdown, language, text }: IAiReviewNewCell): NotebookCellTextModel {
		const at = Math.max(0, Math.min(notebook.cells.length, index));
		const cell: ICellDto2 = {
			source: text,
			cellKind: isMarkdown ? CellKind.Markup : CellKind.Code,
			language: isMarkdown ? 'markdown' : language ?? notebook.cells.find(cell => cell.cellKind === CellKind.Code)?.language ?? 'python',
			mime: undefined,
			outputs: [],
		};
		this._replace(notebook, at, 0, [cell]);
		return notebook.cells[at];
	}

	/** Removes a cell. Undo in the notebook brings it back. */
	remove(cell: URI): void {
		const notebook = this.getModel(cell);
		const index = this.indexOf(cell);
		if (notebook && index >= 0) {
			this._replace(notebook, index, 1, []);
		}
	}

	private _replace(notebook: NotebookTextModel, index: number, count: number, cells: ICellDto2[]): void {
		notebook.applyEdits([{ editType: CellEditType.Replace, index, count, cells }], true, undefined, () => undefined, undefined, true);
	}

	/** The notebook as it would be in its file. */
	async getText(uri: URI): Promise<string> {
		const reference = await this.resolve(uri);
		try {
			return (await streamToBuffer(await this._notebookService.createNotebookTextDocumentSnapshot(uri, SnapshotContext.Save, CancellationToken.None))).toString();
		} finally {
			reference.dispose();
		}
	}

	/** Makes the notebook what `text` holds in the format of its file. */
	async setText(notebook: NotebookTextModel, text: string): Promise<void> {
		const { serializer } = await this._notebookService.withNotebookDataProvider(notebook.viewType);
		const data = await serializer.dataToNotebook(VSBuffer.fromString(text));
		notebook.reset(data.cells, data.metadata, serializer.options);
	}
}
