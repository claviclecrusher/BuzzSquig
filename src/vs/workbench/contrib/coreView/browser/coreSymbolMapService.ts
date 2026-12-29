/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Disposable } from '../../../../base/common/lifecycle.js';
import { observableValue, transaction } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ICoreSymbolMapService, ISymbolMapProgress, SymbolMapState } from '../common/coreView.js';
import { ISymbolCall, ISymbolEntry, ISymbolFile, ISymbolMap } from '../common/symbolMap.js';

/** Registered by the AI Assist extension. */
export const symbolMapCommand = '_aiAssist.symbolMap';

export class CoreSymbolMapService extends Disposable implements ICoreSymbolMapService {

	declare readonly _serviceBrand: undefined;

	private readonly _state = observableValue(this, SymbolMapState.Idle);
	readonly state = this._state;
	private readonly _progress = observableValue<ISymbolMapProgress | undefined>(this, undefined);
	readonly progress = this._progress;
	private readonly _files = observableValue<ReadonlyMap<string, readonly ISymbolEntry[]>>(this, new Map());
	readonly files = this._files;
	private readonly _calls = observableValue<ReadonlyMap<string, readonly ISymbolCall[]>>(this, new Map());
	readonly calls = this._calls;
	/** Changes that came while the map was on its way. */
	private _early: ISymbolFile[] = [];

	constructor(
		@ICommandService private readonly _commandService: ICommandService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		// The extension starts after the window, and only once the folder is trusted.
		this._register(CommandsRegistry.onDidRegisterCommand(id => {
			if (id === symbolMapCommand && this._state.get() !== SymbolMapState.Idle) {
				this._load();
			}
		}));
	}

	load(): void {
		const state = this._state.get();
		if (state === SymbolMapState.Idle || state === SymbolMapState.Failed) {
			this._load();
		}
	}

	private async _load(): Promise<void> {
		if (this._state.get() === SymbolMapState.Loading) {
			return;
		}
		if (!CommandsRegistry.getCommand(symbolMapCommand)) {
			this._state.set(SymbolMapState.Missing, undefined);
			return;
		}
		this._state.set(SymbolMapState.Loading, undefined);
		this._early = [];
		try {
			const map = await this._commandService.executeCommand<ISymbolMap>(symbolMapCommand);
			this._take([...map?.files ?? [], ...this._early], true);
			this._state.set(SymbolMapState.Ready, undefined);
		} catch (error) {
			this._logService.error('[coreView] no symbol map', error);
			this._state.set(SymbolMapState.Failed, undefined);
		}
		this._progress.set(undefined, undefined);
		this._early = [];
	}

	/** Hears how far the reading of the project is. */
	setProgress(progress: ISymbolMapProgress): void {
		if (this._state.get() === SymbolMapState.Loading) {
			this._progress.set(progress, undefined);
		}
	}

	/** Takes over the new entries of files that changed. */
	update(files: readonly ISymbolFile[]): void {
		if (this._state.get() === SymbolMapState.Loading) {
			this._early.push(...files);
		} else if (this._state.get() === SymbolMapState.Ready) {
			this._take(files, false);
		}
	}

	private _take(files: readonly ISymbolFile[], isAll: boolean): void {
		const symbolsOf = new Map(isAll ? [] : this._files.get());
		const callsOf = new Map(isAll ? [] : this._calls.get());
		for (const { uri, symbols, calls } of files) {
			const key = URI.revive(uri).toString();
			if (symbols) {
				symbolsOf.set(key, symbols);
			} else {
				symbolsOf.delete(key);
			}
			if (symbols && calls?.length) {
				callsOf.set(key, calls);
			} else {
				callsOf.delete(key);
			}
		}
		transaction(tx => {
			this._files.set(symbolsOf, tx);
			this._calls.set(callsOf, tx);
		});
	}
}
