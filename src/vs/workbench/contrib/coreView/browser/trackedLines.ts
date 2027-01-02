/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { IObservable, observableValue } from '../../../../base/common/observable.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { IModelDecorationOptions, ITextModel } from '../../../../editor/common/model.js';
import { IModelContentChange } from '../../../../editor/common/model/mirrorTextModel.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { anchorOf, findMark, ILineAnchors, ILines } from '../common/coreMarks.js';

/** Lines of a file that are remembered. */
export interface ITrackedLines extends ILineAnchors {
	readonly id: string;
	readonly uri: URI;
	/** The code was not found in the file any more. */
	readonly isLost: boolean;
}

/** Lines of files that move with the text of the files that are loaded. */
export class TrackedLines<T extends ITrackedLines> extends Disposable {

	private readonly _items = observableValue<readonly T[]>(this, []);
	readonly items: IObservable<readonly T[]> = this._items;
	/** The files with such lines that are loaded, and the decoration of each item in them. */
	private readonly _models = this._register(new DisposableMap<string>());
	private readonly _decorations = new Map<string, { readonly model: ITextModel; readonly id: string }>();

	/** The items as they were given or last kept. Edits that are not saved can be dropped. */
	private readonly _saved = new Map<string, T>();

	constructor(
		private readonly _options: IModelDecorationOptions,
		private readonly _modelService: IModelService,
		/** Lines that the user types at an end of an item become a part of it. */
		private readonly _growsByHand = false,
	) {
		super();
		this._register(this._modelService.onModelAdded(model => this._watch(model)));
		this._register(this._modelService.onModelRemoved(model => this._models.deleteAndDispose(model.uri.toString())));
	}

	set(items: readonly T[]): void {
		const kept = new Set(items.map(item => `${item.id} ${item.uri}`));
		for (const [id, { model, id: decoration }] of [...this._decorations]) {
			if (!kept.has(`${id} ${model.uri}`)) {
				this._decorations.delete(id);
				if (!model.isDisposed()) {
					model.deltaDecorations([decoration], []);
				}
			}
		}
		const ids = new Set(items.map(({ id }) => id));
		for (const id of [...this._saved.keys()]) {
			if (!ids.has(id)) {
				this._saved.delete(id);
			}
		}
		for (const item of items) {
			if (!this._saved.has(item.id)) {
				this._saved.set(item.id, item);
			}
		}
		this._items.set(items, undefined);
		for (const uri of new Set(items.map(item => item.uri.toString()))) {
			const model = this._modelService.getModel(URI.parse(uri));
			if (model) {
				this._watch(model);
			}
		}
	}

	/** Called when a file is saved: its lines are then those on disk. */
	keep(uri: URI): void {
		for (const item of this._items.get()) {
			if (!item.isLost && isEqual(item.uri, uri)) {
				this._saved.set(item.id, item);
			}
		}
	}

	/** Finds the items of a loaded file in its text and lets them move with it. */
	private _watch(model: ITextModel): void {
		const key = model.uri.toString();
		if (!this._items.get().some(item => item.uri.toString() === key)) {
			return;
		}
		this._find(model);
		if (!this._models.has(key)) {
			const store = new DisposableStore();
			const cuts: Cuts = new Map();
			let version = model.getAlternativeVersionId();
			store.add(model.onDidChangeContent(event => {
				this._onDidChangeContent(model, event, version, cuts);
				version = model.getAlternativeVersionId();
			}));
			store.add(toDisposable(() => {
				for (const [id, decoration] of [...this._decorations]) {
					if (decoration.model === model) {
						this._decorations.delete(id);
					}
				}
			}));
			this._models.set(key, store);
		}
	}

	/** Finds the items that have no place in the text yet, or lost it. */
	private _find(model: ITextModel): void {
		const key = model.uri.toString();
		const missing = this._items.get().filter(item => item.uri.toString() === key && !this._decorations.has(item.id));
		if (!missing.length) {
			return;
		}
		const lines = model.getLinesContent();
		const found = new Map(missing.map(item => [item.id, findMark(item, lines) ?? findMark(this._saved.get(item.id)!, lines)]));
		for (const [id, range] of found) {
			if (range) {
				this._place(model, id, range);
			}
		}
		if (missing.some(item => !item.isLost || found.get(item.id))) {
			this._items.set(this._items.get().map(item => found.has(item.id) ? { ...item, ...found.get(item.id), isLost: !found.get(item.id) } : item), undefined);
		}
	}

	private _place(model: ITextModel, id: string, { startLine, endLine }: ILines): void {
		const old = this._decorations.get(id);
		const [decoration] = model.deltaDecorations(old ? [old.id] : [], [{ range: new Range(startLine, 1, endLine, model.getLineMaxColumn(endLine)), options: this._options }]);
		this._decorations.set(id, { model, id: decoration });
	}

	/** `version` is the version of the text before the change. */
	private _onDidChangeContent(model: ITextModel, { changes, isUndoing, isRedoing, detailedReasons }: IModelContentChangedEvent, version: number, cuts: Cuts): void {
		const isByHand = this._growsByHand && detailedReasons.length > 0 && detailedReasons.every(({ metadata }) => handSources.has(metadata.source));
		const cutLines = isUndoing || isRedoing ? cuts.get(model.getAlternativeVersionId()) : undefined;
		const placed = this._items.get().filter(({ id }) => this._decorations.get(id)?.model === model);
		const changesEnd = placed.some(item => changes.some(change => isAcrossEnd(change, item)));
		if (changesEnd) {
			cuts.set(version, new Map(placed.map(item => [item.id, item])));
		}
		for (const item of this._items.get()) {
			const decoration = this._decorations.get(item.id);
			const lines = cutLines?.get(item.id);
			if (decoration?.model === model && lines) {
				this._place(model, item.id, lines);
				continue;
			}
			if (decoration?.model !== model) {
				continue;
			}
			const textOf = (change: IModelContentChange): ILines => {
				const start = changes.reduce((offset, other) => other.rangeOffset < change.rangeOffset ? offset + other.text.length - other.rangeLength : offset, change.rangeOffset);
				return { startLine: model.getPositionAt(start).lineNumber, endLine: model.getPositionAt(start + change.text.length).lineNumber };
			};
			const change = changes.find(({ range }) => isAround(range, item));
			if (!change) {
				this._keepEnds(model, item, decoration.id, changes, textOf, isByHand);
				continue;
			}
			// The decoration cannot tell where the code is in a text that replaced more than it, or that it is gone.
			const text = textOf(change);
			const place = findMark(item, model.getLinesContent()) ?? replacedLines(item, change, text.startLine, text.endLine);
			if (place) {
				this._place(model, item.id, place);
			} else {
				model.deltaDecorations([decoration.id], []);
				this._decorations.delete(item.id);
			}
		}
		this._readDecorations();
		if (changesEnd) {
			cuts.set(model.getAlternativeVersionId(), new Map(this._items.get().filter(({ id }) => this._decorations.get(id)?.model === model).map(item => [item.id, item])));
		}
		if (changes.some(({ range, text }) => range.startLineNumber !== range.endLineNumber || text.includes('\n'))) {
			this._find(model);
		}
	}

	/**
	 * A file that is loaded again is one change, from its first to its last line that is different. When an end of
	 * the item is among the replaced lines, the decoration leaves out all of them, also those that are as before.
	 * What the user types at an end belongs to the item. What somebody else adds there does not.
	 */
	private _keepEnds(model: ITextModel, item: T, decoration: string, changes: readonly IModelContentChange[], textOf: (change: IModelContentChange) => ILines, isByHand: boolean): void {
		const atStart = changes.find(({ range, text }) => text.trim() && range.startLineNumber < item.startLine && range.endLineNumber >= item.startLine);
		const atEnd = changes.find(({ range, text }) => text.trim() && range.startLineNumber <= item.endLine && range.endLineNumber > item.endLine);
		const within = changes.filter(change => change !== atStart && change !== atEnd && change.text && change.range.startLineNumber <= item.endLine && change.range.endLineNumber >= item.startLine);
		const range = atStart || atEnd || within.length ? model.getDecorationRange(decoration) : undefined;
		if (!range) {
			return;
		}
		let { startLineNumber: startLine, endLineNumber: endLine } = range;
		for (const change of within) {
			const text = textOf(change);
			if (isByHand) {
				startLine = Math.min(startLine, text.startLine);
				endLine = Math.max(endLine, text.endLine);
			} else if (!Range.isEmpty(change.range) && change.text.trim()) {
				// The decoration ends before the text that took the place of its last line, and starts after the one of its first.
				if (change.range.startLineNumber === item.startLine && startLine > text.startLine) {
					startLine = lineOf(model, item.firstLine, text, 'first') ?? text.startLine;
				}
				if (change.range.endLineNumber === item.endLine && endLine < text.endLine) {
					endLine = lineOf(model, item.lastLine, text, 'last') ?? text.endLine;
				}
			}
		}
		if (atStart) {
			const text = textOf(atStart);
			startLine = nearestLine(model, item.firstLine, text, text.endLine - (atStart.range.endLineNumber - item.startLine));
		}
		if (atEnd) {
			const text = textOf(atEnd);
			endLine = nearestLine(model, item.lastLine, text, text.startLine + item.endLine - atEnd.range.startLineNumber);
		}
		if (startLine <= endLine && (startLine !== range.startLineNumber || endLine !== range.endLineNumber || atStart || atEnd)) {
			this._place(model, item.id, { startLine, endLine });
		}
	}

	/** Takes over where the items are in the loaded files. */
	private _readDecorations(): void {
		let isChanged = false;
		const items = this._items.get().map(item => {
			const decoration = this._decorations.get(item.id);
			const range = decoration && !decoration.model.isDisposed() ? decoration.model.getDecorationRange(decoration.id) : undefined;
			if (!decoration || !range) {
				return item;
			}
			const firstLine = anchorOf(decoration.model.getLineContent(range.startLineNumber));
			const lastLine = anchorOf(decoration.model.getLineContent(range.endLineNumber));
			if (item.startLine === range.startLineNumber && item.endLine === range.endLineNumber && item.firstLine === firstLine && item.lastLine === lastLine) {
				return item;
			}
			isChanged = true;
			return { ...item, startLine: range.startLineNumber, endLine: range.endLineNumber, firstLine, lastLine };
		});
		if (isChanged) {
			this._items.set(items, undefined);
		}
	}
}

/** Where items were before a change took away their first or last lines, by the version of the text. Undo brings the lines back, but not into the decoration. */
type Cuts = Map<number, ReadonlyMap<string, ILines>>;

/** Changes of the user at the cursor. */
const handSources: ReadonlySet<string> = new Set(['cursor', 'snippet', 'suggest']);

/** Whether a change adds or takes away lines at the start or the end of an item. */
function isAcrossEnd({ range, text }: IModelContentChange, { startLine, endLine }: ILines): boolean {
	return (range.startLineNumber !== range.endLineNumber || text.includes('\n')) && (range.startLineNumber <= startLine && range.endLineNumber >= startLine || range.startLineNumber <= endLine && range.endLineNumber >= endLine);
}

/** Whether a change took away all lines of an item and more. */
function isAround(range: IRange, { startLine, endLine }: ILines): boolean {
	return range.startLineNumber < startLine && range.endLineNumber >= endLine || range.startLineNumber === startLine && range.startColumn === 1 && range.endLineNumber > endLine;
}

/** The first or last line in `text` that reads `anchor`. */
function lineOf(model: ITextModel, anchor: string, { startLine, endLine }: ILines, which: 'first' | 'last'): number | undefined {
	const lines = Array.from({ length: endLine - startLine + 1 }, (_, index) => startLine + index);
	const isAnchor = (line: number) => !!anchor && anchorOf(model.getLineContent(line)) === anchor;
	return which === 'first' ? lines.find(isAnchor) : lines.findLast(isAnchor);
}

/** The line in `text` that reads `anchor` and is the nearest to `expected`, or else `expected` itself. */
function nearestLine(model: ITextModel, anchor: string, { startLine, endLine }: ILines, expected: number): number {
	let nearest: number | undefined;
	for (let line = startLine; anchor && line <= endLine; line++) {
		if (anchorOf(model.getLineContent(line)) === anchor && (nearest === undefined || Math.abs(line - expected) < Math.abs(nearest - expected))) {
			nearest = line;
		}
	}
	return nearest ?? Math.max(startLine, Math.min(expected, endLine));
}

/** The new lines of a change that replaced the lines of an item and none around them. `first` and `last` are where its text starts and ends. */
function replacedLines({ startLine, endLine }: ILines, { range, text }: IModelContentChange, first: number, last: number): ILines | undefined {
	const isAfterBreak = range.startLineNumber === startLine - 1 && /^\r?\n/.test(text);
	const isBeforeBreak = range.endLineNumber === endLine + 1 && range.endColumn === 1 && text.endsWith('\n');
	if (!text.trim() || !isAfterBreak && range.startLineNumber !== startLine || !isBeforeBreak && range.endLineNumber !== endLine) {
		return undefined;
	}
	return { startLine: isAfterBreak ? first + 1 : first, endLine: isBeforeBreak ? last - 1 : last };
}
