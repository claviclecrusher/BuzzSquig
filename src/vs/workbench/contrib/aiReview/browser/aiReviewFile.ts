/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { derived, IObservable, observableValue, transaction } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { EditOperation } from '../../../../editor/common/core/editOperation.js';
import { StringEdit, StringReplacement } from '../../../../editor/common/core/edits/stringEdit.js';
import { IRange } from '../../../../editor/common/core/range.js';
import { OffsetRange } from '../../../../editor/common/core/ranges/offsetRange.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { offsetEditFromContentChanges, offsetEditFromLineRangeMapping, offsetEditToEditOperations } from '../../../../editor/common/model/textModelStringEdit.js';
import { IEditorWorkerService } from '../../../../editor/common/services/editorWorker.js';
import { EditSources } from '../../../../editor/common/textModelEditSource.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { IAiReviewFile, resourceOf } from '../common/aiReview.js';

/** The original that belonged to a state of the file, for when undo or redo returns to that state. */
interface IStoredOriginal {
	readonly text: string;
	readonly reason: 'edit' | 'reject';
}

const maxStoredOriginals = 200;

/** Follows the AI changes of one file: which there are, and what the file would be without them. */
export class AiReviewFile extends Disposable implements IAiReviewFile {

	private readonly _hunks = observableValue<readonly DetailedLineRangeMapping[]>(this, []);
	readonly hunks: IObservable<readonly DetailedLineRangeMapping[]> = this._hunks;

	private readonly _isNew = observableValue<boolean>(this, false);
	readonly isNew: IObservable<boolean> = this._isNew;

	private readonly _removal = observableValue<boolean>(this, false);
	/** With text in it, from the user or by undo, the cell is one with changes like any other. */
	readonly isRemoved: IObservable<boolean> = derived(this, reader => this._removal.read(reader) && this._hunks.read(reader).length > 0 && !this.modified.getValueLength());

	readonly pending = derived(this, reader => this._isNew.read(reader) || this._hunks.read(reader).length > 0);

	/** Turns the original into the modified text. Until the next diff is known it can be coarser than the diff. */
	private _edit = StringEdit.empty;
	/** Nothing waits for review and the original was not kept up to date with the file since. */
	private _originalIsStale = false;
	/** The change being made to the modified model comes from the AI or from a decision about its changes. */
	private _isOwnChange = false;

	private readonly _storedOriginals = new Map<number /* alternative version id */, IStoredOriginal>();

	private _diffId = 0;
	private _diff: Promise<void> = Promise.resolve();

	constructor(
		readonly original: ITextModel,
		readonly modified: ITextModel,
		isNew: boolean,
		public by: string,
		@IEditorWorkerService private readonly _editorWorkerService: IEditorWorkerService,
	) {
		super();
		this._isNew.set(isNew, undefined);
		this.original.setEOL(this.modified.getEndOfLineSequence());
		this._edit = this._coarseEdit();
		this._register(this.modified.onDidChangeContent(event => this._onDidChangeModified(event)));
		this._updateDiff();
	}

	get uri(): URI {
		return this.modified.uri;
	}

	get resource(): URI {
		return resourceOf(this.uri);
	}

	/** Resolves when `hunks` describes the current text. */
	async settled(): Promise<void> {
		let diff: Promise<void> | undefined;
		while (diff !== this._diff) {
			diff = this._diff;
			await diff;
		}
	}

	// --- changes by the AI and decisions about them

	/** Makes a change that waits for review. Returns the range of the new text. */
	applyAiEdit(range: IRange, newText: string, by: string): IRange {
		if (this._originalIsStale) {
			this._setOriginal(this.modified.getValue());
		}
		this.by = by;
		this._removal.set(false, undefined);
		return this._applyToModified('edit', [{ range, text: newText }])[0];
	}

	/** Takes the text away until the removal of the cell is accepted. */
	removeAll(by: string): void {
		this.applyAiEdit(this.modified.getFullModelRange(), '', by);
		this.markRemoved();
	}

	/** The text is gone because the cell is to be removed. */
	markRemoved(): void {
		this._removal.set(true, undefined);
	}

	/** Goes back to an earlier state. Undo takes that back. */
	restore(text: string, original: string, isNew: boolean): void {
		if (this._originalIsStale) {
			this._setOriginal(this.modified.getValue());
		}
		this._applyToModified('edit', [{ range: this.modified.getFullModelRange(), text }]);
		this._setOriginal(original);
		this._isNew.set(isNew, undefined);
		this._storeOriginal('edit');
		this._edit = this._coarseEdit();
		this._updateDiff();
	}

	acceptHunk(hunk: DetailedLineRangeMapping): boolean {
		if (!this._hunks.get().includes(hunk)) {
			return false;
		}
		if (this._hunks.get().length === 1) {
			this.acceptAll();
			return true;
		}
		const { originalRange, modifiedRange } = this._rangesOf(hunk);
		const before = this.original.getValue();
		this.original.applyEdits([EditOperation.replace(originalRange, this.modified.getValueInRange(modifiedRange))]);
		this._onDidAccept(before);
		return true;
	}

	acceptAll(): void {
		const before = this.original.getValue();
		this._setOriginal(this.modified.getValue());
		this._isNew.set(false, undefined);
		this._onDidAccept(before);
	}

	rejectHunk(hunk: DetailedLineRangeMapping): boolean {
		if (!this._hunks.get().includes(hunk)) {
			return false;
		}
		this._reject([hunk]);
		return true;
	}

	rejectAll(): void {
		this._reject(this._hunks.get());
	}

	private _reject(hunks: readonly DetailedLineRangeMapping[]): void {
		this._applyToModified('reject', hunks.map(hunk => {
			const { originalRange, modifiedRange } = this._rangesOf(hunk);
			return { range: modifiedRange, text: this.original.getValueInRange(originalRange) };
		}));
	}

	private _rangesOf(hunk: DetailedLineRangeMapping) {
		return hunk.toRangeMapping2(this.original.getLinesContent(), this.modified.getLinesContent());
	}

	private _onDidAccept(originalBefore: string): void {
		// Undoing a rejection must bring back only what was rejected, not what is accepted now. Undoing
		// or redoing the edit of the AI itself has nothing to bring back.
		const text = this.original.getValue();
		for (const [version, stored] of this._storedOriginals) {
			if (stored.reason === 'reject' && stored.text === originalBefore) {
				this._storedOriginals.set(version, { text, reason: 'reject' });
			} else {
				this._storedOriginals.delete(version);
			}
		}
		this._edit = this._coarseEdit();
		this._updateDiff();
	}

	private _applyToModified(reason: IStoredOriginal['reason'], edits: { range: IRange; text: string }[]): IRange[] {
		let ranges: IRange[] = [];
		this._storeOriginal(reason);
		this.modified.pushStackElement();
		this._isOwnChange = true;
		try {
			this.modified.pushEditOperations(null, edits, inverse => {
				ranges = inverse.map(operation => operation.range);
				return null;
			}, undefined, EditSources.unknown({ name: 'aiReview' }));
		} finally {
			this._isOwnChange = false;
		}
		this.modified.pushStackElement();
		this._storeOriginal(reason);
		return ranges;
	}

	// --- changes by the user

	private _onDidChangeModified(event: IModelContentChangedEvent): void {
		if (this._isOwnChange) {
			this._edit = this._edit.compose(offsetEditFromContentChanges(event.changes));
			this._updateDiff();
			return;
		}

		if (event.isUndoing || event.isRedoing) {
			const stored = this._storedOriginals.get(this.modified.getAlternativeVersionId());
			if (stored) {
				this._setOriginal(stored.text);
				this._edit = this._coarseEdit();
				this._updateDiff();
				return;
			}
		}

		if (this._originalIsStale) {
			return;
		}

		if (event.isFlush || event.isEolChange) {
			this.original.setEOL(this.modified.getEndOfLineSequence());
			this._edit = this._coarseEdit();
			this._updateDiff();
			return;
		}

		// The changes of one event come from the last to the first and do not overlap, so each can be
		// taken on its own.
		for (const change of event.changes) {
			this._applyUserEdit(offsetEditFromContentChanges([change]));
		}
		this._updateDiff();
	}

	/**
	 * A change of the user outside the AI changes belongs to the original as well: it is not up for
	 * review, and rejecting an AI change must not take it away. A change inside an AI change becomes
	 * part of that.
	 */
	private _applyUserEdit(userEdit: StringEdit): void {
		const onOriginal = userEdit.tryRebase(this._edit.inverse(this.original.getValue()));
		if (onOriginal) {
			this.original.applyEdits(offsetEditToEditOperations(onOriginal, this.original));
			this._edit = this._edit.rebaseSkipConflicting(onOriginal);
		} else {
			this._edit = this._edit.compose(userEdit);
		}
	}

	// --- bookkeeping

	private _setOriginal(text: string): void {
		this._originalIsStale = false;
		this.original.setValue(text);
		this.original.setEOL(this.modified.getEndOfLineSequence());
	}

	private _storeOriginal(reason: IStoredOriginal['reason']): void {
		const version = this.modified.getAlternativeVersionId();
		this._storedOriginals.delete(version);
		this._storedOriginals.set(version, { text: this.original.getValue(), reason });
		if (this._storedOriginals.size > maxStoredOriginals) {
			this._storedOriginals.delete(this._storedOriginals.keys().next().value!);
		}
	}

	/** One replacement from the first to the last difference. */
	private _coarseEdit(): StringEdit {
		const original = this.original.getValue();
		const modified = this.modified.getValue();
		if (original === modified) {
			return StringEdit.empty;
		}
		return StringEdit.single(new StringReplacement(new OffsetRange(0, original.length), modified).removeCommonSuffixPrefix(original));
	}

	private _updateDiff(): void {
		const id = ++this._diffId;
		const previous = this._diff;
		this._diff = (async () => {
			await previous;
			if (id === this._diffId && !this._store.isDisposed) {
				await this._computeDiff(id);
			}
		})();
	}

	private async _computeDiff(id: number): Promise<void> {
		if (this.original.getValueLength() === this.modified.getValueLength() && this.original.getValue() === this.modified.getValue()) {
			this._setHunks([]);
			return;
		}
		const diff = await this._editorWorkerService.computeDiff(this.original.uri, this.modified.uri, {
			ignoreTrimWhitespace: false,
			computeMoves: false,
			maxComputationTimeMs: 3000,
		}, 'advanced');
		// Every change of either text asks for a new diff, so an older one is of no use.
		if (id === this._diffId && !this._store.isDisposed) {
			// The worker does not take very large files.
			this._setHunks(diff?.changes ?? linesDiffComputers.getDefault().computeDiff(this.original.getLinesContent(), this.modified.getLinesContent(), {
				ignoreTrimWhitespace: false,
				computeMoves: false,
				maxComputationTimeMs: 1000,
			}).changes);
		}
	}

	private _setHunks(hunks: readonly DetailedLineRangeMapping[]): void {
		// A diff that ran out of time has no changes within lines: the coarse edit stays.
		if (hunks.every(hunk => hunk.innerChanges)) {
			this._edit = offsetEditFromLineRangeMapping(this.original, this.modified, hunks);
		}
		this._originalIsStale = !hunks.length && !this._isNew.get();
		transaction(tx => this._hunks.set(hunks, tx));
	}
}
