/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ThrottledDelayer } from '../../../../base/common/async.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived, observableValue } from '../../../../base/common/observable.js';
import { LineRange } from '../../../../editor/common/core/ranges/lineRange.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { ICoreSymbolMapService, SymbolMapState } from '../common/coreView.js';
import { editedSymbols, IFileBefore, withChanges } from '../common/structureChanges.js';
import { ISymbolFile } from '../common/symbolMap.js';

/** Registered by the AI Assist extension. */
const symbolMapWithoutCommand = '_aiAssist.symbolMapWithout';

/** The structure of the project together with what the changes of the AI that wait for review add and remove. */
export class CoreChanges extends Disposable {

	private readonly _before = observableValue<ReadonlyMap<string, IFileBefore>>(this, new Map());
	/** Anew after each change of the map or of what waits for review. */
	readonly structure = derived(this, reader => withChanges(this._symbolMapService.files.read(reader), this._symbolMapService.calls.read(reader), this._before.read(reader)));

	/** The ids of the classes and functions that are neither added nor removed, but have other content. */
	readonly edited = derived(this, reader => {
		const { changes } = this.structure.read(reader);
		const files = this._symbolMapService.files.read(reader);
		const before = this._before.read(reader);
		const edited = new Set<string>();
		for (const file of this._reviewService.pendingFiles.read(reader)) {
			const key = file.uri.toString();
			const hunks = file.hunks.read(reader);
			const symbols = files.get(key) ?? [];
			for (const id of [
				...editedSymbols(symbols, linesWithText(file.modified, hunks.map(({ modified }) => modified)), changes),
				...editedSymbols(before.get(key)?.symbols ?? symbols, linesWithText(file.original, hunks.map(({ original }) => original)), changes),
			]) {
				edited.add(id);
			}
		}
		return edited;
	});

	private readonly _delayer = this._register(new ThrottledDelayer<void>(100));

	constructor(
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@ICommandService private readonly _commandService: ICommandService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._register(autorun(reader => {
			this._symbolMapService.files.read(reader);
			this._symbolMapService.calls.read(reader);
			for (const file of this._reviewService.pendingFiles.read(reader)) {
				file.hunks.read(reader);
				file.isNew.read(reader);
			}
			if (this._symbolMapService.state.read(reader) === SymbolMapState.Ready) {
				this._delayer.trigger(() => this._update()).catch(error => {
					if (!this._store.isDisposed) {
						onUnexpectedError(error);
					}
				});
			}
		}));
	}

	private async _update(): Promise<void> {
		// The cells of a notebook are not in the map.
		const originals = this._reviewService.pendingFiles.get().filter(file => isEqual(file.uri, file.resource))
			.map(file => ({ uri: file.uri.toJSON(), text: file.isNew.get() ? undefined : file.original.getValue() }));
		if (!originals.length && !this._before.get().size || !CommandsRegistry.getCommand(symbolMapWithoutCommand)) {
			return;
		}
		try {
			// Also when nothing waits any more: the answer comes after the map has the decision.
			const files = await this._commandService.executeCommand<readonly ISymbolFile[]>(symbolMapWithoutCommand, originals);
			if (!this._store.isDisposed) {
				this._before.set(new Map((files ?? []).map(({ uri, symbols, calls }) => [URI.revive(uri).toString(), { symbols, calls }])), undefined);
			}
		} catch (error) {
			this._logService.error('[coreView] no structure before the changes', error);
			this._before.set(new Map(), undefined);
		}
	}
}

function linesWithText(model: ITextModel, ranges: readonly LineRange[]): number[] {
	const last = model.isDisposed() ? 0 : model.getLineCount();
	return ranges.flatMap(range => range.mapToLineArray(line => line)).filter(line => line <= last && model.getLineContent(line).trim());
}
