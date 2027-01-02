/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { commonPrefixLength, commonSuffixLength, isHighSurrogate, isLowSurrogate } from '../../../../base/common/strings.js';
import { distinct } from '../../../../base/common/arrays.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { derived, IObservable, IReader, ITransaction, observableValue, transaction } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { EditOperation } from '../../../../editor/common/core/editOperation.js';
import { StringEdit, StringReplacement } from '../../../../editor/common/core/edits/stringEdit.js';
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { OffsetRange } from '../../../../editor/common/core/ranges/offsetRange.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { offsetEditFromContentChanges, offsetEditToEditOperations } from '../../../../editor/common/model/textModelStringEdit.js';
import { IEditorWorkerService } from '../../../../editor/common/services/editorWorker.js';
import { EditSources } from '../../../../editor/common/textModelEditSource.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { IAiReviewFile, IAiReviewReason } from '../common/aiReview.js';
import { applyUserEdit, divide, IFoundChange, IReviewedText, overlaps, withEol, withText } from './aiReviewText.js';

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
	readonly isEdited: boolean;
	readonly hasOwnText: boolean;
}

const maxStoredStates = 200;
/** The user changes text with every key, so a state with more changed text than this is not stored each time. */
const maxUserStateLength = 100_000;

/** Why the AI made the change at a place of the file. */
interface IReason {
	/** Follows the place while the text changes. */
	readonly decorationId: string;
	readonly id: number;
	readonly text: string;
	readonly isDismissed: boolean;
	readonly removesLines: boolean;
}

/** A reason with what tells it from others with the same text. */
type IKnownReason = IAiReviewReason & { readonly id?: number };

/** An edit of the AI that is not in the hunks yet. */
interface INewEdit {
	/** Follows what the edit made different, and all of what it replaced. */
	readonly decorationIds: readonly [string, string];
	/** It only took whole lines away. */
	readonly removesLines: boolean;
	readonly reason: string | undefined;
}

/** Changes that waited in the file until another program took them away. */
export interface ILostChanges {
	readonly reviewed: IReviewedText;
	/** By the lines of `reviewed.text`. */
	readonly reasons: readonly IAiReviewReason[];
}

/** An undo or redo between the text before and after a rejection. */
export interface IRejectionStep {
	/** Another one after each change, while `from` and `to` come again. */
	readonly versionId: number;
	readonly from: number;
	readonly to: number;
}

const reasonDecoration = ModelDecorationOptions.register({ description: 'ai-review-reason', stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });

/** Follows the AI changes of one file: which there are, and what the file would be without them. */
export class AiReviewFile extends Disposable implements IAiReviewFile {

	private readonly _hunks = observableValue<readonly DetailedLineRangeMapping[]>(this, []);
	readonly hunks: IObservable<readonly DetailedLineRangeMapping[]> = this._hunks;

	private readonly _isNew = observableValue<boolean>(this, false);
	readonly isNew: IObservable<boolean> = this._isNew;

	private _isEdited = false;
	private _hasOwnText = false;

	readonly pending = derived(this, reader => this.isDeleted || this._isNew.read(reader) || this._hunks.read(reader).length > 0);

	/** Turns the original into the modified text. Until the next diff is known it can be coarser than the diff. */
	private _edit = StringEdit.empty;
	/** Nothing waits for review and the original was not kept up to date with the file since. */
	private _originalIsStale = false;
	/** The change being made to the modified model comes from the AI or from a decision about its changes. */
	private _isOwnChange = false;

	private readonly _storedStates = new Map<number /* alternative version id */, IStoredState>();
	/** The same for what the user changed. */
	private readonly _userStates = new Map<number, IStoredState>();

	/** The version of the text after each rejection, and the one before it. */
	private readonly _rejections = new Map<number, number>();
	private readonly _onDidStepOverRejection = this._register(new Emitter<IRejectionStep>());
	/** The user took back a rejection with undo, or made it again with redo. */
	readonly onDidStepOverRejection = this._onDidStepOverRejection.event;

	/** The version of the modified text that `_edit` belongs to. */
	private _version: number;

	/** One for each edit in a hunk. Those of decided changes are only in `_reasonsOfVersions`, for when undo brings the change back. */
	private readonly _reasons = observableValue<readonly IReason[]>(this, []);
	/** What the user closed stays closed when undo brings it back. */
	private readonly _dismissed = new Set<number>();
	private _lastReason = 0;
	private _newEdits: INewEdit[] = [];
	/** Those of the changes in `hunks`, by the lines they had then. */
	private _knownReasons: readonly IKnownReason[] = [];
	/** The same for earlier versions of the text. */
	private readonly _reasonsOfVersions = new Map<number, readonly IKnownReason[]>();

	private readonly _onDidLose = this._register(new Emitter<ILostChanges>());
	/** Another program, such as `git stash`, wrote the file without changes that waited. `bringBack` makes them wait again once they are back. */
	readonly onDidLose = this._onDidLose.event;

	private _diffId = 0;
	/** The diff that `hunks` comes from. */
	private _hunksDiffId = 0;
	private _diff: Promise<void> = Promise.resolve();

	constructor(
		readonly original: ITextModel,
		readonly modified: ITextModel,
		isNew: boolean,
		public by: string,
		/** Set when the file is deleted: `modified` is an empty text then. */
		private readonly _deleted: URI | undefined,
		@IEditorWorkerService private readonly _editorWorkerService: IEditorWorkerService,
	) {
		super();
		this._isNew.set(isNew, undefined);
		this._version = this.modified.getAlternativeVersionId();
		this.original.setEOL(this.modified.getEndOfLineSequence());
		this._edit = this._coarseEdit();
		if (isNew) {
			this._storeState();
		}
		this._register(this.modified.onDidChangeContent(event => this._onDidChangeModified(event)));
		this._updateDiff();
	}

	get uri(): URI {
		return this._deleted ?? this.modified.uri;
	}

	get isDeleted(): boolean {
		return !!this._deleted;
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
	applyAiEdit(range: IRange, newText: string, by: string, reason?: string): IRange {
		if (this._originalIsStale) {
			this._setOriginal(this.modified.getValue());
		}
		this.by = by;
		const oldText = this.modified.getValueInRange(range);
		const start = this.modified.getOffsetAt(Range.getStartPosition(range));
		const text = newText.replace(/\r\n|\r|\n/g, this.modified.getEOL());
		this._applyToModified([{ range, text }]);
		const newRange = Range.fromPositions(this.modified.getPositionAt(start), this.modified.getPositionAt(start + text.length));
		this._newEdits.push({ ...this._trackEdit(oldText, newRange), reason });
		return newRange;
	}

	/** Makes wait what a command of the AI made of the text `before` outside of the editor. `original` is the file without all changes that wait. */
	adoptChange(before: string, original: string, isNew: boolean, by: string, reason: string): void {
		this.by = by;
		const eol = this.modified.getEOL();
		const text = this.modified.getValue();
		original = original.replace(/\r\n|\r|\n/g, eol);
		const changed = linesDiffComputers.getDefault().computeDiff(before.split(/\r\n|\r|\n/), this.modified.getLinesContent(), { ignoreTrimWhitespace: false, computeMoves: false, maxComputationTimeMs: 1000 }).changes;
		for (const hunk of changed) {
			const [first, last] = this._linesOf(hunk);
			const range = new Range(first, 1, last, this.modified.getLineMaxColumn(last));
			const [changedId, wholeId] = this.modified.deltaDecorations([], [range, range].map(range => ({ range, options: reasonDecoration })));
			this._newEdits.push({ decorationIds: [changedId, wholeId], removesLines: hunk.modified.isEmpty, reason });
		}
		const edit = original === text ? StringEdit.empty : StringEdit.single(new StringReplacement(new OffsetRange(0, original.length), text).removeCommonSuffixPrefix(original));
		this.adopt({ text, original, edit, isNew });
	}

	// --- why the AI made the changes

	private _trackEdit(oldText: string, newRange: IRange): Pick<INewEdit, 'decorationIds' | 'removesLines'> {
		// The AI repeats lines around the change to say where it is. Those can belong to another change.
		const newText = this.modified.getValueInRange(newRange);
		const prefix = commonPrefixLength(oldText, newText);
		const suffix = Math.min(commonSuffixLength(oldText, newText), Math.min(oldText.length, newText.length) - prefix);
		const start = this.modified.getOffsetAt(Range.getStartPosition(newRange));
		const changed = Range.fromPositions(this.modified.getPositionAt(start + prefix), this.modified.getPositionAt(start + newText.length - suffix));
		const removed = changed.isEmpty() ? oldText.substring(prefix, oldText.length - suffix) : '';
		const removesLines = /[\r\n]/.test(removed);
		// The line below the removed ones stands for them.
		const below = removesLines && /^[\r\n]/.test(removed) && changed.startColumn > 1 ? Range.fromPositions(this.modified.validatePosition({ lineNumber: changed.startLineNumber + 1, column: 1 })) : changed;
		const [first, second] = this.modified.deltaDecorations([], [below, newRange].map(range => ({ range, options: reasonDecoration })));
		return { decorationIds: [first, second], removesLines };
	}

	/** Gives the hunks that the last edits made or changed the reasons of those edits. */
	private _takeNewEdits(hunks: readonly DetailedLineRangeMapping[], tx: ITransaction): void {
		if (!this._newEdits.length) {
			return;
		}
		let reasons = this._reasons.get();
		for (const { decorationIds, removesLines, reason } of this._newEdits) {
			// Of equal lines the diff can take others for the new ones than the edit did.
			const [changed, whole] = decorationIds.map(id => {
				const range = this.modified.getDecorationRange(id);
				return !range ? [] : hunks.filter(hunk => removesLines
					? isReasonOf({ startLine: range.startLineNumber, endLine: range.endLineNumber, removesLines }, this._linesOf(hunk), hunk.modified.isEmpty)
					: range.startLineNumber <= this._linesOf(hunk)[1] && range.endLineNumber >= hunk.modified.startLineNumber - (hunk.modified.isEmpty ? 1 : 0));
			});
			const range = changed.length ? this.modified.getDecorationRange(decorationIds[0]) : null;
			for (const hunk of changed.length ? changed : whole) {
				const isRemoval = removesLines || hunk.modified.isEmpty;
				const lines = this._linesOf(hunk);
				const [startLine, endLine] = !range || hunk.modified.isEmpty ? lines : within({ startLine: range.startLineNumber, endLine: range.endLineNumber, removesLines }, lines);
				// What the same lines were changed for before is over. The reasons for what is next to them still hold.
				const old = isRemoval ? [] : reasons.filter(other => {
					const place = this._placeOf(other);
					return !other.removesLines && place && place.startLine <= endLine && startLine <= place.endLine;
				});
				this.modified.deltaDecorations(old.map(({ decorationId }) => decorationId), []);
				reasons = reasons.filter(other => !old.includes(other));
				if (reason) {
					reasons = [...reasons, this._addReason({ startLine, endLine, text: reason, ...(isRemoval ? { removesLines: true } : {}) })];
				}
			}
			this.modified.deltaDecorations([...decorationIds], []);
		}
		this._newEdits = [];
		this._reasons.set(reasons, tx);
	}

	private _addReason({ id = ++this._lastReason, startLine, endLine, text, isDismissed, removesLines }: IKnownReason): IReason {
		const range = this.modified.validateRange(new Range(startLine, 1, endLine, Number.MAX_SAFE_INTEGER));
		return { decorationId: this.modified.deltaDecorations([], [{ range, options: reasonDecoration }])[0], id, text, isDismissed: !!isDismissed, removesLines: !!removesLines };
	}

	/** Where `reason` is now. */
	private _placeOf({ decorationId, id, text, isDismissed, removesLines }: IReason): IKnownReason | undefined {
		const range = this.modified.getDecorationRange(decorationId);
		return range ? { id, startLine: range.startLineNumber, endLine: range.endLineNumber, text, ...(isDismissed ? { isDismissed } : {}), ...(removesLines ? { removesLines } : {}) } : undefined;
	}

	/** Removed lines are not in the text: the line below them stands for them. */
	private _linesOf({ modified }: DetailedLineRangeMapping): [number, number] {
		const first = Math.min(modified.startLineNumber, this.modified.getLineCount());
		return [first, Math.max(first, modified.endLineNumberExclusive - 1)];
	}

	/** The reasons of `hunk` from the top, with their lines in it. */
	private _findReasons(hunk: DetailedLineRangeMapping, reader?: IReader): { readonly reason: IReason; readonly place: IKnownReason }[] {
		const lines = this._linesOf(hunk);
		return this._reasons.read(reader).flatMap(reason => {
			const place = this._placeOf(reason);
			if (!place || !isReasonOf(place, lines, hunk.modified.isEmpty)) {
				return [];
			}
			const [startLine, endLine] = within(place, lines);
			return [{ reason, place: { ...place, startLine, endLine } }];
		}).sort((a, b) => a.place.startLine - b.place.startLine);
	}

	reasonsOf(hunk: DetailedLineRangeMapping, reader?: IReader): readonly string[] {
		return distinct(this._findReasons(hunk, reader).filter(({ reason }) => !reason.isDismissed).map(({ reason }) => reason.text));
	}

	dismissReasons(hunk: DetailedLineRangeMapping): void {
		const dismissed = this._findReasons(hunk).map(({ reason }) => reason);
		dismissed.forEach(({ id }) => this._dismissed.add(id));
		this._reasons.set(this._reasons.get().map(reason => dismissed.includes(reason) ? { ...reason, isDismissed: true } : reason), undefined);
	}

	/** Takes away the reasons of changes that are being decided. */
	private _dropReasons(hunks: readonly DetailedLineRangeMapping[]): void {
		const dropped = new Set(hunks.flatMap(hunk => this._findReasons(hunk)).map(({ reason }) => reason));
		if (dropped.size) {
			this.modified.deltaDecorations([...dropped].map(({ decorationId }) => decorationId), []);
			this._reasons.set(this._reasons.get().filter(reason => !dropped.has(reason)), undefined);
		}
	}

	private _readReasons(reader?: IReader): IKnownReason[] {
		return this._hunks.read(reader).flatMap(hunk => this._findReasons(hunk, reader).map(({ place }) => place));
	}

	/** The reasons of the changes that wait, for the text as it is now. */
	getReasons(reader?: IReader): IAiReviewReason[] {
		return withoutIds(this._readReasons(reader));
	}

	setReasons(reasons: readonly IAiReviewReason[]): void {
		this._removeReasonDecorations();
		this._reasons.set(reasons.map(reason => this._addReason(reason)), undefined);
	}

	/** Puts the reasons at the lines of their changes, after a change of the text that replaced more than those lines. */
	private _moveReasons(reasons: readonly IKnownReason[]): void {
		this.modified.deltaDecorations(this._reasons.get().map(({ decorationId }) => decorationId), []);
		this._reasons.set(reasons.map(reason => this._addReason({ ...reason, isDismissed: reason.isDismissed || this._dismissed.has(reason.id ?? 0) })), undefined);
	}

	private _removeReasonDecorations(): void {
		if (!this.modified.isDisposed()) {
			this.modified.deltaDecorations([...this._reasons.get().map(({ decorationId }) => decorationId), ...this._newEdits.flatMap(({ decorationIds }) => decorationIds)], []);
		}
		this._newEdits = [];
	}

	override dispose(): void {
		this._removeReasonDecorations();
		super.dispose();
	}

	/** Somebody other than the AI changed the new file as well, so that its rejection takes more away than what the AI made. */
	get isEdited(): boolean {
		return this._isEdited && this._isNew.get();
	}

	markEdited(): void {
		this._isEdited = true;
	}

	/** The user wrote something inside of the changes that wait. It goes with them when they are rejected. */
	get hasOwnText(): boolean {
		return this._hasOwnText;
	}

	markOwnText(): void {
		this._hasOwnText = true;
	}

	/** Turns the original into the text of the file. */
	get edit(): StringEdit {
		return this._edit;
	}

	/** What waits for review, together with the text. */
	get reviewed(): IReviewedText {
		const text = this.modified.getValue();
		return this._originalIsStale
			? { text, original: text, edit: StringEdit.empty, isNew: false }
			: { text, original: this.original.getValue(), edit: this._edit, isNew: this._isNew.get() };
	}

	/**
	 * What changed in the file since `edit` led from the original to it, for example by a git pull while no
	 * window was open, counts as changed by the user.
	 */
	takeOver(edit: StringEdit, reasons: readonly IKnownReason[] = []): void {
		const original = this.original.getValue();
		const text = this.modified.getValue();
		const before: IReviewedText = { text: edit.apply(original), original, edit, isNew: this._isNew.get() };
		this._isEdited ||= before.text !== text;
		const { found, rest, kept } = divide(before, text);
		this.adopt(withText(kept, text));
		this._moveReasons(movedReasons(reasons, before.text, text, found));
		// A new file waits as a whole, whatever is in it now.
		if (rest && !before.isNew) {
			this._onDidLose.fire({ reviewed: rest, reasons: withoutIds(reasons) });
		}
	}

	/** Makes those of `lost` wait again that are in the text as it is now. Returns the others. */
	bringBack({ reviewed, reasons }: ILostChanges): ILostChanges | undefined {
		const text = this.modified.getValue();
		const lost = withEol(reviewed, this.modified.getEOL());
		const { found, rest } = divide(lost, text);
		if (!found.length) {
			return { reviewed, reasons };
		}
		const current = this.reviewed;
		const waiting = current.edit.inverse(current.original).replacements;
		// A new file waits as a whole already.
		const added = current.isNew ? [] : found.filter(({ back }) => !waiting.some(({ replaceRange }) => overlaps(replaceRange, back.replaceRange) || overlaps(back.replaceRange, replaceRange)));
		if (added.length) {
			const toOriginal = new StringEdit([...waiting, ...added.map(({ back }) => back)].sort((a, b) => a.replaceRange.start - b.replaceRange.start || a.replaceRange.endExclusive - b.replaceRange.endExclusive));
			this.adopt({ text, original: toOriginal.apply(text), edit: toOriginal.inverse(text), isNew: lost.isNew && !waiting.length });
			const back = movedReasons(reasons, lost.text, text, added).map(reason => this._addReason(reason));
			this._reasons.set([...this._reasons.get(), ...back], undefined);
		}
		return rest && { reviewed: rest, reasons };
	}

	/** Makes what waits for review in the text as it is now what `reviewed` says. */
	adopt({ original, edit, isNew }: IReviewedText): void {
		if (original !== this.original.getValue()) {
			this._setOriginal(original);
		}
		this._originalIsStale = false;
		this._isNew.set(isNew, undefined);
		this._edit = edit;
		this._storeState();
		this._updateDiff();
	}

	/** Goes back to an earlier state. Undo takes that back. */
	restore(text: string, original: string, isNew: boolean, reasons: readonly IAiReviewReason[] = []): void {
		if (this._originalIsStale) {
			this._setOriginal(this.modified.getValue());
		}
		this._applyToModified([{ range: this.modified.getFullModelRange(), text }]);
		this.setReasons(reasons);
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
		this._dropReasons([hunk]);
		this._forgetAccepted(acceptedRange);
		this._edit = this._edit.decomposeSplit(({ replaceRange }) => acceptedRange.containsRange(replaceRange)).e2;
		this.original.applyEdits([EditOperation.replace(originalRange, this.modified.getValueInRange(modifiedRange))]);
		// For when the user goes back from here and comes again.
		this._storeState();
		this._updateDiff();
		return true;
	}

	acceptAll(): void {
		this._dropReasons(this._hunks.get());
		this._forgetAccepted(new OffsetRange(0, this.original.getValueLength()));
		this._setOriginal(this.modified.getValue());
		this._isNew.set(false, undefined);
		this._edit = StringEdit.empty;
		this._storeState();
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
		const original = this.original.getLinesContent();
		const modified = this.modified.getLinesContent();
		const before = this._version;
		this._dropReasons(hunks);
		this._applyToModified(hunks.map(hunk => {
			const { originalRange, modifiedRange } = hunk.toRangeMapping2(original, modified);
			return { range: modifiedRange, text: this.original.getValueInRange(originalRange) };
		}));
		this._rejections.set(this._version, before);
	}

	private _rangesOf(hunk: DetailedLineRangeMapping) {
		return hunk.toRangeMapping2(this.original.getLinesContent(), this.modified.getLinesContent());
	}

	private _offsetsIn(model: ITextModel, range: Range): OffsetRange {
		return new OffsetRange(model.getOffsetAt(range.getStartPosition()), model.getOffsetAt(range.getEndPosition()));
	}

	/**
	 * What is accepted now must not wait again when undo or redo returns to an earlier state, and
	 * everything else that waited there must: also an earlier version of the same change, which nobody
	 * accepted. Where the two cannot be told apart it waits.
	 */
	private _forgetAccepted(acceptedRange: OffsetRange): void {
		const originalVersion = this.original.getVersionId();
		const accepted = this._differences().filter(({ originalRange }) => acceptedRange.containsRange(originalRange));
		const acceptedLines = accepted.map(({ originalRange }) => {
			const last = this.original.getPositionAt(originalRange.endExclusive).lineNumber;
			return this._offsetsIn(this.original, new Range(this.original.getPositionAt(originalRange.start).lineNumber, 1, last, this.original.getLineMaxColumn(last)));
		});
		const original = this.original.getValue();
		/** What `differences` make of these lines of the original. */
		const changed = (lines: OffsetRange, differences: readonly IStoredDifference[]) => new StringEdit(differences
			.filter(({ originalRange }) => lines.containsRange(originalRange))
			.map(({ originalRange, modifiedText }) => new StringReplacement(originalRange.delta(-lines.start), modifiedText))).apply(lines.substring(original));
		for (const [states, version, state] of [this._storedStates, this._userStates].flatMap(states => [...states].map(([version, state]) => [states, version, state] as const))) {
			let differences = state.differences;
			if (state.originalVersion === originalVersion) {
				const same = acceptedLines.filter(lines => changed(lines, state.differences) === changed(lines, accepted));
				differences = differences.filter(({ originalRange }) => !same.some(lines => lines.containsRange(originalRange)));
			} else {
				for (const { originalText, modifiedText, modifiedRange } of accepted) {
					const distance = (other: IStoredDifference) => Math.abs(other.modifiedRange.start - modifiedRange.start);
					const same = differences.filter(other => other.originalText === originalText && other.modifiedText === modifiedText).sort((a, b) => distance(a) - distance(b))[0];
					differences = differences.filter(other => other !== same);
				}
			}
			states.set(version, { ...state, differences, isNew: state.isNew && (differences.length > 0 || !acceptedRange.equals(new OffsetRange(0, original.length))) });
		}
	}

	private _applyToModified(edits: { range: IRange; text: string }[]): void {
		this._storeState();
		this.modified.pushStackElement();
		this._isOwnChange = true;
		try {
			this.modified.pushEditOperations(null, edits.map(edit => this._withoutEqualEnds(edit)), () => null, undefined, EditSources.unknown({ name: 'aiReview' }));
		} finally {
			this._isOwnChange = false;
		}
		this.modified.pushStackElement();
		this._storeState();
	}

	/** Only what is different, so that the cursor and the marks of others at the start and the end stay in place. */
	private _withoutEqualEnds({ range, text }: { range: IRange; text: string }): { range: IRange; text: string } {
		const oldText = this.modified.getValueInRange(range);
		const start = this.modified.getOffsetAt(Range.getStartPosition(range));
		let prefix = commonPrefixLength(oldText, text);
		let suffix = Math.min(commonSuffixLength(oldText, text), Math.min(oldText.length, text.length) - prefix);
		// Characters of two code units, such as emoji, stay whole.
		prefix -= prefix && isHighSurrogate(text.charCodeAt(prefix - 1)) ? 1 : 0;
		suffix -= suffix && isLowSurrogate(text.charCodeAt(text.length - suffix)) ? 1 : 0;
		return { range: Range.fromPositions(this.modified.getPositionAt(start + prefix), this.modified.getPositionAt(start + oldText.length - suffix)), text: text.substring(prefix, text.length - suffix) };
	}

	// --- changes by the user

	private _onDidChangeModified(event: IModelContentChangedEvent): void {
		const previousVersion = this._version;
		this._version = this.modified.getAlternativeVersionId();
		if (this._isOwnChange) {
			// Without what a rejection put back: that is no change any more, and the user can type in it.
			this._edit = this._edit.compose(offsetEditFromContentChanges(event.changes)).removeCommonSuffixPrefix(this.original.getValue());
			this._updateDiff();
			return;
		}

		if ((event.isUndoing && this._rejections.get(previousVersion) === this._version) || (event.isRedoing && this._rejections.get(this._version) === previousVersion)) {
			this._onDidStepOverRejection.fire({ versionId: event.versionId, from: previousVersion, to: this._version });
		}

		if (!this._isNew.get() && !this._edit.isEmpty() && !this._storedStates.has(previousVersion)) {
			this._storeUserState(previousVersion);
		}

		if (event.detailedReasons.some(({ metadata }) => metadata.source === 'reloadFromDisk') && !event.isFlush && !this._originalIsStale && this.pending.get()) {
			// It comes as one change from the first to the last difference, with what the AI and the user changed in one.
			this.takeOver(this._edit, this._knownReasons);
			return;
		}

		if (event.isUndoing || event.isRedoing) {
			const own = this._storedStates.get(this._version);
			const stored = own ?? this._userStates.get(this._version);
			if (stored) {
				const modified = this.modified.getValue();
				const toOriginal = new StringEdit(stored.differences.map(({ modifiedRange, originalText }) => new StringReplacement(modifiedRange, originalText)));
				this._setOriginal(toOriginal.apply(modified));
				this._isNew.set(stored.isNew, undefined);
				this._isEdited = stored.isEdited;
				this._hasOwnText = stored.hasOwnText;
				this._edit = toOriginal.inverse(modified);
				if (own) {
					this._storeState();
				}
				const reasons = this._reasonsOfVersions.get(this._version);
				if (reasons) {
					this._moveReasons(reasons);
				}
				this._updateDiff();
				return;
			}
		}

		if (this._originalIsStale) {
			return;
		}

		this._isEdited = true;
		if (event.isFlush || event.isEolChange) {
			this.original.setEOL(this.modified.getEndOfLineSequence());
			this._edit = this._coarseEdit();
			this._updateDiff();
			return;
		}

		// The changes of one event come from the last to the first and do not overlap, so each can be
		// taken on its own.
		for (const change of event.changes) {
			this._applyUserEdit(StringReplacement.replace(OffsetRange.ofStartAndLength(change.rangeOffset, change.rangeLength), change.text));
		}
		this._updateDiff();
	}

	/**
	 * A change of the user outside the AI changes belongs to the original as well: it is not up for
	 * review, and rejecting an AI change must not take it away. A change inside an AI change becomes
	 * part of that.
	 */
	private _applyUserEdit(userEdit: StringReplacement): void {
		const { edit, onOriginal } = applyUserEdit({ original: this.original.getValue(), edit: this._edit }, userEdit);
		this._hasOwnText ||= onOriginal.isEmpty() && !!userEdit.newText.trim();
		this.original.applyEdits(offsetEditToEditOperations(onOriginal, this.original));
		this._edit = edit;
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
		this._storeIn(this._storedStates, this.modified.getAlternativeVersionId());
	}

	private _storeUserState(version: number): void {
		if (this._edit.replacements.reduce((sum, { replaceRange, newText }) => sum + replaceRange.length + newText.length, 0) <= maxUserStateLength) {
			this._storeIn(this._userStates, version);
		}
	}

	private _storeIn(states: Map<number, IStoredState>, version: number): void {
		states.delete(version);
		states.set(version, { differences: this._differences(), originalVersion: this.original.getVersionId(), isNew: this._isNew.get(), isEdited: this._isEdited, hasOwnText: this._hasOwnText });
		if (states.size > maxStoredStates) {
			states.delete(states.keys().next().value!);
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
		// Whole lines, not the differences within them: what the user types between two of those is part of the change.
		const original = this.original.getLinesContent();
		const modified = this.modified.getLinesContent();
		this._edit = new StringEdit(hunks.map(hunk => {
			const { originalRange, modifiedRange } = hunk.toRangeMapping2(original, modified);
			return new StringReplacement(this._offsetsIn(this.original, originalRange), this.modified.getValueInRange(modifiedRange));
		}));
		this._originalIsStale = !hunks.length && !this._isNew.get();
		this._hasOwnText &&= hunks.length > 0;
		this._hunksDiffId = diffId;
		if (this._storedStates.has(this.modified.getAlternativeVersionId())) {
			// Now known in more detail.
			this._storeState();
		}
		transaction(tx => {
			this._takeNewEdits(hunks, tx);
			this._hunks.set(hunks, tx);
		});
		this._knownReasons = this._readReasons();
		const version = this.modified.getAlternativeVersionId();
		this._reasonsOfVersions.delete(version);
		this._reasonsOfVersions.set(version, this._knownReasons);
		if (this._reasonsOfVersions.size > maxStoredStates) {
			this._reasonsOfVersions.delete(this._reasonsOfVersions.keys().next().value!);
		}
	}
}

/** The reasons of the changes `found`, by their lines in `after` instead of those in `before`. */
function movedReasons(reasons: readonly IKnownReason[], before: string, after: string, found: readonly IFoundChange[]): IKnownReason[] {
	return found.flatMap(({ range, back }) => {
		const lines = linesOf(before, range);
		const [first] = linesOf(after, back.replaceRange);
		return reasons.filter(reason => isReasonOf(reason, lines, range.isEmpty)).map(reason => {
			const [startLine, endLine] = within(reason, lines);
			return { ...reason, startLine: first + startLine - lines[0], endLine: first + endLine - lines[0] };
		});
	});
}

/** Without the numbers that only hold here. */
function withoutIds(reasons: readonly IKnownReason[]): IAiReviewReason[] {
	return reasons.map(({ id: _id, ...reason }) => reason);
}

/** Whether `reason` is one of the change at the lines from `first` to `last`. When that removes lines at its end, the one below them comes after it, unless it has no lines of its own. */
function isReasonOf({ startLine, endLine, removesLines }: Pick<IAiReviewReason, 'startLine' | 'endLine' | 'removesLines'>, [first, last]: readonly [number, number], isEmpty: boolean): boolean {
	return startLine <= last + (removesLines && !isEmpty ? 1 : 0) && first <= endLine;
}

/** The lines of `reason` that belong to the change from `first` to `last`. */
function within({ startLine, endLine, removesLines }: Pick<IAiReviewReason, 'startLine' | 'endLine' | 'removesLines'>, [first, last]: readonly [number, number]): [number, number] {
	return removesLines ? [startLine, endLine] : [Math.max(first, startLine), Math.min(last, endLine)];
}

/** The first and the last line that `range` of `text` is in. */
function linesOf(text: string, { start, endExclusive }: OffsetRange): [number, number] {
	const lineAt = (offset: number) => text.substring(0, offset).split('\n').length;
	return [lineAt(start), lineAt(Math.max(start, endExclusive - 1))];
}
