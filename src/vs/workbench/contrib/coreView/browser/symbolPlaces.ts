/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Disposable, IReference, ReferenceCollection, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived } from '../../../../base/common/observable.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { ILines } from '../common/coreMarks.js';
import { ICoreSymbolMapService } from '../common/coreView.js';
import { ISymbolEntry } from '../common/symbolMap.js';

const symbolDecoration = ModelDecorationOptions.register({ description: 'core-view-symbol', stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });

/** Where the classes and functions of a loaded file are. They move with the text until the next symbol map comes. */
export class SymbolPlaces extends Disposable {

	private _symbols: readonly ISymbolEntry[] = [];
	private _decorations: readonly string[] = [];
	/** Whether the text was edited since the last symbol map, which is about the file on the disk. */
	private _isEdited = false;

	constructor(private readonly _model: ITextModel, symbolMapService: ICoreSymbolMapService) {
		super();
		const symbols = derived(this, reader => symbolMapService.files.read(reader).get(_model.uri.toString()));
		this._register(autorun(reader => this._set(symbols.read(reader) ?? [])));
		// The map of a file that changed on the disk can come before its text, and is then on the old text.
		this._register(_model.onDidChangeContent(({ detailedReasons }) => {
			if (!detailedReasons.every(({ metadata }) => metadata.source === 'reloadFromDisk')) {
				this._isEdited = true;
			} else if (!this._isEdited) {
				this._set(this._symbols);
			}
		}));
		this._register(toDisposable(() => this._set([])));
	}

	private _set(symbols: readonly ISymbolEntry[]): void {
		if (this._model.isDisposed()) {
			return;
		}
		const last = this._model.getLineCount();
		this._symbols = symbols;
		this._isEdited = false;
		this._decorations = this._model.deltaDecorations([...this._decorations], symbols.map(symbol => {
			const endLine = Math.min(symbol.endLine, last);
			return { range: new Range(Math.min(symbol.startLine, last), 1, endLine, this._model.getLineMaxColumn(endLine)), options: symbolDecoration };
		}));
	}

	/** The innermost of the wanted symbols around a line. */
	innermostAt(line: number, isWanted: (symbol: ISymbolEntry) => boolean): ILines & { readonly symbol: ISymbolEntry } | undefined {
		let found: ILines & { readonly symbol: ISymbolEntry } | undefined;
		this._symbols.forEach((symbol, index) => {
			const range = isWanted(symbol) ? this._model.getDecorationRange(this._decorations[index]) : undefined;
			if (range && range.startLineNumber <= line && line <= range.endLineNumber && (!found || range.endLineNumber - range.startLineNumber < found.endLine - found.startLine)) {
				found = { symbol, startLine: range.startLineNumber, endLine: range.endLineNumber };
			}
		});
		return found;
	}
}

/** One for all who ask: each editor that shows the text looks through all decorations of it with every key. */
class SymbolPlacesCollection extends ReferenceCollection<SymbolPlaces> {

	protected createReferencedObject(_key: string, model: ITextModel, symbolMapService: ICoreSymbolMapService): SymbolPlaces {
		return new SymbolPlaces(model, symbolMapService);
	}

	protected destroyReferencedObject(_key: string, places: SymbolPlaces): void {
		places.dispose();
	}
}

const collection = new SymbolPlacesCollection();

export function symbolPlacesOf(model: ITextModel, symbolMapService: ICoreSymbolMapService): IReference<SymbolPlaces> {
	return collection.acquire(model.id, model, symbolMapService);
}
