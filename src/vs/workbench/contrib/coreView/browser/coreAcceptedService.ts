/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { IAcceptedChange } from '../common/coreMarks.js';
import { ICoreAcceptedService } from '../common/coreView.js';

const storageKey = 'coreView.acceptedChanges';
/** Beyond this the oldest are forgotten. They then show up as uncommitted changes. */
const maxLines = 20_000;

interface IStoredChange extends IAcceptedChange {
	readonly uri: string;
}

export class CoreAcceptedService extends Disposable implements ICoreAcceptedService {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;
	private _changes: readonly IStoredChange[];

	constructor(
		@IAiReviewService reviewService: IAiReviewService,
		@IStorageService private readonly _storageService: IStorageService,
	) {
		super();
		this._changes = this._read();
		this._register(reviewService.onDidAccept(({ uri, changes }) => this._set([...this._changes, ...changes.map(change => ({ uri: uri.toString(), ...change }))])));
	}

	private _read(): IStoredChange[] {
		try {
			const stored: IStoredChange[] = JSON.parse(this._storageService.get(storageKey, StorageScope.WORKSPACE, '[]'));
			return Array.isArray(stored) ? stored : [];
		} catch {
			return [];
		}
	}

	get(uri: URI): readonly IAcceptedChange[] {
		const key = uri.toString();
		return this._changes.filter(change => change.uri === key);
	}

	prune(uri: URI, keep: (change: IAcceptedChange) => boolean): void {
		const key = uri.toString();
		const kept = this._changes.filter(change => change.uri !== key || keep(change));
		if (kept.length < this._changes.length) {
			this._set(kept);
		}
	}

	private _set(changes: readonly IStoredChange[]): void {
		let lines = 0;
		const first = changes.findLastIndex(change => (lines += change.added.length + change.removed.length) > maxLines);
		this._changes = changes.slice(first + 1);
		if (this._changes.length) {
			this._storageService.store(storageKey, JSON.stringify(this._changes), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		} else {
			this._storageService.remove(storageKey, StorageScope.WORKSPACE);
		}
		this._onDidChange.fire();
	}
}
