/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { derived, IObservable, observableValue, transaction } from '../../../../base/common/observable.js';
import { splitLines } from '../../../../base/common/strings.js';
import { URI } from '../../../../base/common/uri.js';
import { EditOperation } from '../../../../editor/common/core/editOperation.js';
import { StringEdit, StringReplacement } from '../../../../editor/common/core/edits/stringEdit.js';
import { PositionOffsetTransformer } from '../../../../editor/common/core/text/positionToOffset.js';
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { OffsetRange } from '../../../../editor/common/core/ranges/offsetRange.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { offsetEditFromContentChanges, offsetEditToEditOperations } from '../../../../editor/common/model/textModelStringEdit.js';
import { IEditorWorkerService } from '../../../../editor/common/services/editorWorker.js';
import { EditSources } from '../../../../editor/common/textModelEditSource.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { IAiReviewFile, resourceOf } from '../common/aiReview.js';

/** One difference between the original and the file, by its place in both. */
interface IStoredDifference {
	readonly originalRange: OffsetRange;
	readonly originalText: string;
	readonly modifiedRange: OffsetRange;
	readonly modifiedText: string;
}

/** What waited for review in a state of the file, for when undo or redo returns to that state. */
interface IStoredState {
	readonly differences: readonly IStoredDifference[];
	/** The version of the original that the state belongs to. */
	readonly originalVersion: number;
	readonly isNew: boolean;
}

const maxStoredStates = 200;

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

	private readonly _storedStates = new Map<number /* alternative version id */, IStoredState>();

	private _diffId = 0;
	/** The diff that `hunks` comes from. */
	private _hunksDiffId = 0;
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
		return this._applyToModified([{ range, text: newText }])[0];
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

	/** Turns the original into the text of the file. */
	get edit(): StringEdit {
		return this._edit;
	}

	/**
	 * What changed in the file since `edit` led from the original to it, for example by a git pull while no
	 * window was open, counts as changed by the user.
	 */
	takeOver(edit: StringEdit): void {
		const before = edit.apply(this.original.getValue());
		const after = this.modified.getValue();
		this._edit = edit;
		if (before !== after) {
			const offsetsBefore = new PositionOffsetTransformer(before);
			const offsetsAfter = new PositionOffsetTransformer(after);
			const linesBefore = splitLines(before);
			const linesAfter = splitLines(after);
			const { changes } = linesDiffComputers.getDefault().computeDiff(linesBefore, linesAfter, { ignoreTrimWhitespace: false, computeMoves: false, maxComputationTimeMs: 1000 });
			const replacements = changes.flatMap(change => (change.innerChanges ?? [change.toRangeMapping2(linesBefore, linesAfter)]).map(({ originalRange, modifiedRange }) =>
				new StringReplacement(offsetsBefore.getOffsetRange(originalRange), offsetsAfter.getOffsetRange(modifiedRange).substring(after))));
			// From the last to the first, so that each can be taken on its own.
			for (const replacement of replacements.reverse()) {
				this._applyUserEdit(StringEdit.single(replacement));
			}
		}
		this._updateDiff();
	}

	/** Goes back to an earlier state. Undo takes that back. */
	restore(text: string, original: string, isNew: boolean): void {
		if (this._originalIsStale) {
			this._setOriginal(this.modified.getValue());
		}
		this._applyToModified([{ range: this.modified.getFullModelRange(), text }]);
		this._setOriginal(original);
		this._isNew.set(isNew, undefined);
		this._edit = this._coarseEdit();
		this._storeState();
		this._updateDiff();
	}

	/** Whether `hunk` is a waiting change of the text as it is now. A hunk stays in `hunks` until the diff of a newer text is known, and its lines are other ones by then. */
	private _isCurrent(hunk: DetailedLineRangeMapping): boolean {
		return this._hunksDiffId === this._diffId && this._hunks.get().includes(hunk);
	}

	acceptHunk(hunk: DetailedLineRangeMapping): boolean {
		if (!this._isCurrent(hunk)) {
			return false;
		}
		if (this._hunks.get().length === 1) {
			this.acceptAll();
			return true;
		}
		const { originalRange, modifiedRange } = this._rangesOf(hunk);
		const acceptedRange = this._offsetsIn(this.original, originalRange);
		this._forgetAccepted(acceptedRange);
		this._edit = this._edit.decomposeSplit(({ replaceRange }) => acceptedRange.containsRange(replaceRange)).e2;
		this.original.applyEdits([EditOperation.replace(originalRange, this.modified.getValueInRange(modifiedRange))]);
		this._updateDiff();
		return true;
	}

	acceptAll(): void {
		this._forgetAccepted(new OffsetRange(0, this.original.getValueLength()));
		this._setOriginal(this.modified.getValue());
		this._isNew.set(false, undefined);
		this._edit = StringEdit.empty;
		this._updateDiff();
	}

	rejectHunk(hunk: DetailedLineRangeMapping): boolean {
		if (!this._isCurrent(hunk)) {
			return false;
		}
		this._reject([hunk]);
		return true;
	}

	rejectAll(): void {
		this._reject(this._hunks.get());
	}

	private _reject(hunks: readonly DetailedLineRangeMapping[]): void {
		this._applyToModified(hunks.map(hunk => {
			const { originalRange, modifiedRange } = this._rangesOf(hunk);
			return { range: modifiedRange, text: this.original.getValueInRange(originalRange) };
		}));
	}

	private _rangesOf(hunk: DetailedLineRangeMapping) {
		return hunk.toRangeMapping2(this.original.getLinesContent(), this.modified.getLinesContent());
	}

	private _offsetsIn(model: ITextModel, range: Range): OffsetRange {
		return new OffsetRange(model.getOffsetAt(range.getStartPosition()), model.getOffsetAt(range.getEndPosition()));
	}

	/**
	 * What is accepted now must not wait again when undo or redo returns to an earlier state, and
	 * everything else that waited there must. Where the two cannot be told apart it waits.
	 */
	private _forgetAccepted(acceptedRange: OffsetRange): void {
		const originalVersion = this.original.getVersionId();
		const accepted = this._differences().filter(({ originalRange }) => acceptedRange.containsRange(originalRange));
		const acceptedLines = accepted.map(({ originalRange }) => {
			const last = this.original.getPositionAt(originalRange.endExclusive).lineNumber;
			return this._offsetsIn(this.original, new Range(this.original.getPositionAt(originalRange.start).lineNumber, 1, last, this.original.getLineMaxColumn(last)));
		});
		for (const [version, state] of this._storedStates) {
			let differences = state.differences;
			if (state.originalVersion === originalVersion) {
				differences = differences.filter(({ originalRange }) => !acceptedLines.some(lines => lines.containsRange(originalRange)));
			} else {
				for (const { originalText, modifiedText, modifiedRange } of accepted) {
					const distance = (other: IStoredDifference) => Math.abs(other.modifiedRange.start - modifiedRange.start);
					const same = differences.filter(other => other.originalText === originalText && other.modifiedText === modifiedText).sort((a, b) => distance(a) - distance(b))[0];
					differences = differences.filter(other => other !== same);
				}
			}
			this._storedStates.set(version, { ...state, differences, isNew: state.isNew && !acceptedRange.equals(new OffsetRange(0, this.original.getValueLength())) });
		}
	}

	private _applyToModified(edits: { range: IRange; text: string }[]): IRange[] {
		let ranges: IRange[] = [];
		this._storeState();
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
		this._storeState();
		return ranges;
	}

	// --- changes by the user

	private _onDidChangeModified(event: IModelContentChangedEvent): void {
		if (this._isOwnChange) {
			// Without what a rejection put back: that is no change any more, and the user can type in it.
			this._edit = this._edit.compose(offsetEditFromContentChanges(event.changes)).removeCommonSuffixPrefix(this.original.getValue());
			this._updateDiff();
			return;
		}

		if (event.isUndoing || event.isRedoing) {
			const stored = this._storedStates.get(this.modified.getAlternativeVersionId());
			if (stored) {
				const modified = this.modified.getValue();
				const toOriginal = new StringEdit(stored.differences.map(({ modifiedRange, originalText }) => new StringReplacement(modifiedRange, originalText)));
				this._setOriginal(toOriginal.apply(modified));
				this._isNew.set(stored.isNew, undefined);
				this._edit = toOriginal.inverse(modified);
				this._storeState();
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

	private _differences(): IStoredDifference[] {
		const original = this.original.getValue();
		const modifiedRanges = this._edit.getNewRanges();
		return this._edit.replacements.map(({ replaceRange, newText }, index) => ({
			originalRange: replaceRange,
			originalText: replaceRange.substring(original),
			modifiedRange: modifiedRanges[index],
			modifiedText: newText,
		}));
	}

	private _storeState(): void {
		const version = this.modified.getAlternativeVersionId();
		this._storedStates.delete(version);
		this._storedStates.set(version, { differences: this._differences(), originalVersion: this.original.getVersionId(), isNew: this._isNew.get() });
		if (this._storedStates.size > maxStoredStates) {
			this._storedStates.delete(this._storedStates.keys().next().value!);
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
			this._setHunks([], id);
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
			}).changes, id);
		}
	}

	private _setHunks(hunks: readonly DetailedLineRangeMapping[], diffId: number): void {
		this._edit = new StringEdit(hunks.flatMap(hunk => {
			// A diff that ran out of time has no changes within lines: the lines as a whole are the change.
			const changes = hunk.innerChanges ?? [this._rangesOf(hunk)];
			return changes.map(({ originalRange, modifiedRange }) => new StringReplacement(this._offsetsIn(this.original, originalRange), this.modified.getValueInRange(modifiedRange)));
		}));
		this._originalIsStale = !hunks.length && !this._isNew.get();
		this._hunksDiffId = diffId;
		if (this._storedStates.has(this.modified.getAlternativeVersionId())) {
			// Now known in more detail.
			this._storeState();
		}
		transaction(tx => this._hunks.set(hunks, tx));
	}
}
