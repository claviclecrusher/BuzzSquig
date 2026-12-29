/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../../base/common/arrays.js';
import { LcsDiff } from '../../../../base/common/diff/diff.js';
import { Disposable, DisposableMap, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ISerializedStringEdit, StringEdit } from '../../../../editor/common/core/edits/stringEdit.js';
import { OffsetRange } from '../../../../editor/common/core/ranges/offsetRange.js';
import { NotebookCellTextModel } from '../../notebook/common/model/notebookCellTextModel.js';
import { NotebookTextModel } from '../../notebook/common/model/notebookTextModel.js';
import { NotebookCellsChangeType } from '../../notebook/common/notebookCommon.js';
import { IAiReviewReason } from '../common/aiReview.js';
import { AiReviewFile } from './aiReviewFile.js';
import { AiReviewNotebooks } from './aiReviewNotebooks.js';
import { IReviewedText, join, normalizeEol, pieces, rangesOf, withEol, withText } from './aiReviewText.js';

/** What waits for review in a file or cell that gets followed. */
export interface IPendingState {
	readonly original: string;
	readonly isNew: boolean;
	readonly isEdited?: boolean;
	readonly isRemoved?: boolean;
	readonly edit?: ISerializedStringEdit;
	readonly reasons?: readonly IAiReviewReason[];
}

/** What waits for review in a cell that is not followed at the moment. Its line breaks are all `\n`. */
interface IWaitingCell extends IReviewedText {
	readonly isEdited: boolean;
	readonly isRemoved: boolean;
	readonly by: string;
	readonly reasons?: readonly IAiReviewReason[];
}

/** What this needs from the review. */
interface IReview {
	/** Whether a change of the AI, or one that carries out a decision, is being made. */
	isOwnChange(): boolean;
	getFile(cell: URI): AiReviewFile | undefined;
	/** Follows a cell with what waits in it. */
	track(cell: URI, by: string, from: IPendingState): Promise<AiReviewFile>;
	untrack(cell: URI): void;
	/** Runs `task` when nothing else is done with the notebook. */
	work(notebook: URI, task: () => Promise<void>): Promise<void>;
	save(notebook: URI): Promise<void>;
}

/** Keeps the review of notebooks in the right cells when the user or another program changes which cells there are. */
export class AiReviewCells extends Disposable {

	/** Listeners to the notebooks with cells that are followed. */
	private readonly _listeners = this._register(new DisposableMap<NotebookTextModel>());

	constructor(
		private readonly _notebooks: AiReviewNotebooks,
		private readonly _review: IReview,
	) {
		super();
	}

	/**
	 * Follows the cells when others take their place: a notebook that changed on the disk, for example because
	 * it was run there, comes back with new cells.
	 */
	listenTo(cell: URI): void {
		const notebook = this._notebooks.getModel(cell);
		if (!notebook || this._listeners.has(notebook)) {
			return;
		}
		const store = new DisposableStore();
		this._listeners.set(notebook, store);
		// The Jupyter extension fills in the metadata of a new cell shortly after it was added, while it is saved
		// or later. The notebook must not stay unsaved because of that.
		let hasUserChanges = this._notebooks.isDirty(notebook.uri) && !this._review.isOwnChange();
		store.add(this._notebooks.onDidSave(uri => {
			if (isEqual(uri, notebook.uri) && !this._notebooks.isDirty(uri)) {
				hasUserChanges = false;
			}
		}));
		store.add(notebook.onDidChangeContent(({ rawEvents }) => {
			if (this._review.isOwnChange()) {
				return;
			}
			if (!hasUserChanges && rawEvents.every(event => event.kind === NotebookCellsChangeType.ChangeCellMetadata || event.kind === NotebookCellsChangeType.ChangeDocumentMetadata)) {
				this._review.work(notebook.uri, () => this._review.save(notebook.uri));
			} else if (this._notebooks.isDirty(notebook.uri)) {
				// It is not when the notebook gets loaded again because it changed on the disk.
				hasUserChanges = true;
			}
		}));

		let cells = notebook.cells.slice();
		let changedCell: NotebookCellTextModel | undefined;
		const gone = new Map<NotebookCellTextModel, IWaitingCell>();
		store.add(notebook.onDidChangeContent(({ rawEvents }) => {
			for (const event of rawEvents) {
				if (event.kind === NotebookCellsChangeType.ChangeCellContent) {
					changedCell = notebook.cells[event.index];
				}
			}
			if (!equals(cells, notebook.cells)) {
				const before = cells;
				cells = notebook.cells.slice();
				this._onDidReplaceCells(notebook, before, cells, changedCell, gone);
				changedCell = undefined;
			}
		}));
		store.add(notebook.onWillDispose(() => this._listeners.deleteAndDispose(notebook)));
	}

	/**
	 * What waits for review goes on waiting in the cells that took over its text: after a cell was split or
	 * joined with others, or when the notebook was loaded again after another program changed it.
	 *
	 * @param changedCell The cell that was changed last, when nothing else happened since.
	 * @param gone What waited in cells that are not there any more. Undo can bring them back.
	 */
	private _onDidReplaceCells(notebook: NotebookTextModel, before: readonly NotebookCellTextModel[], after: readonly NotebookCellTextModel[], changedCell: NotebookCellTextModel | undefined, gone: Map<NotebookCellTextModel, IWaitingCell>): void {
		const wasThere = new Set(before);
		const isThere = new Set(after);
		const textOf = (cell: NotebookCellTextModel) => normalizeEol(cell.getValue());
		const waiting = new Map<NotebookCellTextModel, IWaitingCell>();
		for (const cell of before) {
			const file = isThere.has(cell) ? undefined : this._review.getFile(cell.uri);
			if (file) {
				if (file.pending.get()) {
					const state = { ...withEol(file.reviewed, '\n'), isEdited: file.isEdited, isRemoved: file.isRemoved.get(), by: file.by, reasons: file.getReasons() };
					waiting.set(cell, state);
					gone.set(cell, state);
				}
				this._review.untrack(cell.uri);
			}
		}

		const follow = (cell: NotebookCellTextModel, state: IWaitingCell, versionBefore?: number) => {
			if (!state.isNew && state.edit.isEmpty()) {
				return;
			}
			this._review.work(notebook.uri, async () => {
				if (!notebook.cells.includes(cell)) {
					gone.set(cell, state);
					return;
				}
				const file = await this._review.track(cell.uri, state.by, { ...state, edit: state.edit.toJson() });
				if (versionBefore !== undefined) {
					file.setNothingWaitedIn(versionBefore);
				}
				await file.settled();
			});
		};
		const stateOf = (cell: NotebookCellTextModel): IReviewedText => {
			const text = textOf(cell);
			return waiting.get(cell) ?? { text, original: text, edit: StringEdit.empty, isNew: false };
		};

		// Cells that are the same, or that others with the same text took the place of.
		const keys = (cells: readonly NotebookCellTextModel[], others: ReadonlySet<NotebookCellTextModel>) => ({ getElements: () => cells.map(cell => others.has(cell) ? `${cell.handle}` : `text ${textOf(cell)}`) });
		const { changes } = new LcsDiff(keys(before, isThere), keys(after, wasThere)).ComputeDiff(false);
		let start = 0;
		for (const { originalStart, originalLength, modifiedStart } of [...changes, { originalStart: before.length, originalLength: 0, modifiedStart: after.length }]) {
			for (let index = start; index < originalStart; index++) {
				const state = waiting.get(before[index]);
				if (state) {
					waiting.delete(before[index]);
					follow(after[modifiedStart - originalStart + index], state);
				}
			}
			start = originalStart + originalLength;
		}

		const added = new Set<NotebookCellTextModel>();
		for (const { originalStart, originalLength, modifiedStart, modifiedLength } of changes) {
			const oldCells = before.slice(originalStart, originalStart + originalLength).filter(cell => !isThere.has(cell));
			const newCells = after.slice(modifiedStart, modifiedStart + modifiedLength).filter(cell => !wasThere.has(cell)).filter(cell => {
				const state = gone.get(cell);
				gone.delete(cell);
				if (state?.text !== textOf(cell)) {
					return true;
				}
				follow(cell, state);
				return false;
			});
			const oldTexts = oldCells.map(textOf);
			const newTexts = newCells.map(textOf);
			const previous = after[modifiedStart - 1];
			const by = oldCells.map(cell => waiting.get(cell)?.by).find(by => by !== undefined);
			if (newCells.length && by !== undefined) {
				const separator = newTexts.join('') === oldTexts.join('\n') ? '' : '\n';
				const text = withText(join(oldCells.map(stateOf), '\n'), newTexts.join(separator));
				pieces(text, rangesOf(newTexts, separator)).forEach((piece, index) => follow(newCells[index], { ...piece, isEdited: true, isRemoved: false, by }));
				oldCells.forEach(cell => waiting.delete(cell));
			} else if (newCells.length && !oldCells.length && previous) {
				// The user split the cell before them.
				const file = this._review.getFile(previous.uri);
				const taken = file?.takeCut(newTexts.join('').replace(/\n/g, file.modified.getEOL()));
				if (file && taken) {
					pieces(withEol(taken, '\n'), rangesOf(newTexts, '')).forEach((piece, index) => follow(newCells[index], { ...piece, isEdited: true, isRemoved: false, by: file.by }));
				} else {
					newCells.forEach(cell => added.add(cell));
				}
			} else if (oldCells.length && !newCells.length && previous === changedCell && previous && oldTexts.join('').trim() && textOf(previous).endsWith(`\n${oldTexts.join('\n')}`)) {
				// The user joined them with the cell before them, which has their text already.
				const file = this._review.getFile(previous.uri);
				if (by === undefined && !file?.pending.get()) {
					continue;
				}
				const text = file ? withEol(file.reviewed, '\n') : stateOf(previous);
				const [head] = pieces(text, [new OffsetRange(0, text.text.length - oldTexts.join('\n').length - 1)]);
				const joined = join([head, ...oldCells.map(stateOf)], '\n');
				if (file) {
					file.adopt(withEol(joined, file.modified.getEOL()));
				} else {
					// Each change of a text has the version after the last one.
					const version = previous.textModel?.getAlternativeVersionId();
					follow(previous, { ...joined, isEdited: true, isRemoved: false, by: by! }, version && version - 1);
				}
				oldCells.forEach(cell => waiting.delete(cell));
			}
		}

		// Another program can also have moved a cell.
		for (const [cell, state] of waiting) {
			const moved = [...added].find(other => textOf(other) === textOf(cell));
			if (moved) {
				added.delete(moved);
				follow(moved, state);
			}
		}
	}
}
