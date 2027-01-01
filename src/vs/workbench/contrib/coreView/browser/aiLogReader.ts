/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Throttler } from '../../../../base/common/async.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileService, IFileStatWithMetadata } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { aiLogFolder, ILogPlace, ILogRequest, parseAiLog, placesOf } from '../common/aiLog.js';
import { ICoreProjectService } from '../common/coreView.js';

/** How many requests are read at first, and with each step back. */
const pageSize = 30;

/** Reads the log of decisions from the newest day back, and follows it. */
export class AiLogReader extends Disposable {

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	/** The newest first. */
	requests: readonly ILogRequest[] = [];
	hasEarlier = false;
	isReady = false;

	private _wanted = pageSize;
	private _readsAll = false;
	private readonly _days = new Map<string, { readonly etag: string; readonly requests: readonly ILogRequest[] }>();
	private readonly _throttler = this._register(new Throttler());

	constructor(
		@IFileService private readonly _fileService: IFileService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._register(this._workspaceService.onDidChangeWorkspaceFolders(() => this.refresh()));
		this._register(this._fileService.onDidFilesChange(event => {
			if (this._folders().some(folder => event.affects(folder))) {
				this.refresh();
			}
		}));
		this._register(autorun(reader => {
			this._projectService.current.read(reader);
			this._wanted = pageSize;
			this.refresh();
		}));
	}

	/** What names no file, such as an answer about commands, belongs to every project. */
	private _isShown(request: ILogRequest): boolean {
		const uris = placesOf(request).map(place => this.resolve(place)).filter(uri => uri !== undefined);
		return !uris.length || uris.some(uri => this._projectService.contains(uri));
	}

	readEarlier(): void {
		this._wanted = this.requests.length + pageSize;
		this.refresh();
	}

	/** Whether to read the whole log, for a search. */
	setReadsAll(readsAll: boolean): void {
		if (this._readsAll !== readsAll) {
			this._readsAll = readsAll;
			this.refresh();
		}
	}

	refresh(): void {
		this._throttler.queue(() => this._read()).catch(error => {
			if (!this._store.isDisposed) {
				this._logService.warn('[coreView] could not read the log of decisions', error);
			}
		});
	}

	/** The file of a place in the log. With several folders its path starts with the name of one. */
	resolve({ path }: ILogPlace): URI | undefined {
		const { folders } = this._workspaceService.getWorkspace();
		const named = folders.length > 1 ? folders.find(({ name }) => path.startsWith(`${name}/`)) : undefined;
		return named ? joinPath(named.uri, path.slice(named.name.length + 1)) : folders.length ? joinPath(folders[0].uri, path) : undefined;
	}

	private _folders(): URI[] {
		return this._workspaceService.getWorkspace().folders.map(({ uri }) => joinPath(uri, aiLogFolder));
	}

	private async _read(): Promise<void> {
		const files: IFileStatWithMetadata[] = [];
		for (const folder of this._folders()) {
			if (await this._fileService.exists(folder)) {
				const { children } = await this._fileService.resolve(folder, { resolveMetadata: true });
				files.push(...(children ?? []).filter(({ name }) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name)));
			}
		}
		files.sort((a, b) => a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
		const requests: ILogRequest[] = [];
		let read = 0;
		if (this._readsAll) {
			// Over SSH, one after the other would take a round trip each.
			requests.push(...(await Promise.all(files.map(file => this._readDay(file)))).flat().filter(request => this._isShown(request)));
			read = files.length;
		}
		for (; read < files.length && (requests.length < this._wanted || files[read].name === files[read - 1].name); read++) {
			requests.push(...(await this._readDay(files[read])).filter(request => this._isShown(request)));
		}
		if (this._store.isDisposed) {
			return;
		}
		this.requests = requests.sort((a, b) => b.time - a.time);
		this.hasEarlier = read < files.length;
		this.isReady = true;
		this._onDidChange.fire();
	}

	private async _readDay({ resource, etag }: IFileStatWithMetadata): Promise<readonly ILogRequest[]> {
		const key = resource.toString();
		const known = this._days.get(key);
		if (known?.etag === etag) {
			return known.requests;
		}
		const requests = parseAiLog((await this._fileService.readFile(resource)).value.toString()).filter(({ decisions }) => decisions.length);
		this._days.set(key, { etag, requests });
		return requests;
	}
}
