/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Sequencer } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { acceptedChangesPath, IAcceptedChange, viewFolder } from '../common/coreMarks.js';
import { ICoreAcceptedService } from '../common/coreView.js';
import { hasLink } from './agentFolder.js';

/** Where the changes were kept until the end of December 2026. */
const oldStorageKey = 'coreView.acceptedChanges';
/** Beyond this the oldest are forgotten. They then show up as uncommitted changes. */
const maxLines = 20_000;

const ignoreText = `# Written by Nazar. What the structure view remembers changes too often to be committed.
/structure.json
/.gitignore
`;

interface IStoredChange extends IAcceptedChange {
	/** Relative to the folder, with '/'. */
	readonly path: string;
}

/** Keeps the changes in a file of each workspace folder. */
export class CoreAcceptedService extends Disposable implements ICoreAcceptedService {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;
	/** By workspace folder. */
	private readonly _changes = new Map<string, readonly IStoredChange[]>();
	private readonly _queue = new Sequencer();

	constructor(
		@IAiReviewService reviewService: IAiReviewService,
		@IFileService private readonly _fileService: IFileService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IStorageService private readonly _storageService: IStorageService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._readAll();
		this._register(this._workspaceService.onDidChangeWorkspaceFolders(() => this._readAll()));
		this._register(reviewService.onDidAccept(({ uri, changes }) => this._update(uri, (all, path) => [...all, ...changes.map(change => ({ path, ...change }))])));
	}

	get(uri: URI): readonly IAcceptedChange[] {
		const place = this._placeOf(uri);
		return place ? (this._changes.get(place.folder.uri.toString()) ?? []).filter(change => change.path === place.path) : [];
	}

	prune(uri: URI, keep: (change: IAcceptedChange) => boolean): void {
		if (this.get(uri).some(change => !keep(change))) {
			this._update(uri, (all, path) => all.filter(change => change.path !== path || keep(change)));
		}
	}

	private _placeOf(uri: URI): { readonly folder: IWorkspaceFolder; readonly path: string } | undefined {
		const folder = this._workspaceService.getWorkspaceFolder(uri);
		const path = folder && relativePath(folder.uri, uri);
		return path ? { folder, path } : undefined;
	}

	private _readAll(): void {
		for (const folder of this._workspaceService.getWorkspace().folders) {
			this._queue.queue(() => this._read(folder)).then(() => this._onDidChange.fire(), error => this._logService.warn('[coreView] could not read the accepted changes', error));
		}
	}

	/** Reads the file of `folder`, once. */
	private async _read(folder: IWorkspaceFolder): Promise<void> {
		const key = folder.uri.toString();
		if (this._changes.has(key)) {
			return;
		}
		let text: string | undefined;
		try {
			text = (await this._fileService.readFile(joinPath(folder.uri, acceptedChangesPath))).value.toString();
		} catch (error) {
			if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
				throw error;
			}
		}
		this._changes.set(key, text === undefined ? this._readOld(folder) : parseChanges(text));
	}

	/** What the storage of the application has for `folder`. It is in the file after the next change. */
	private _readOld(folder: IWorkspaceFolder): IStoredChange[] {
		const stored = parseList(this._storageService.get(oldStorageKey, StorageScope.WORKSPACE, '[]')) as (IAcceptedChange & { readonly uri: string })[];
		return stored.flatMap(({ uri, added, removed }) => {
			const place = this._placeOf(URI.parse(uri));
			return place?.folder.uri.toString() === folder.uri.toString() ? [{ path: place.path, added, removed }] : [];
		});
	}

	private _update(uri: URI, change: (all: readonly IStoredChange[], path: string) => readonly IStoredChange[]): void {
		const place = this._placeOf(uri);
		if (!place) {
			return;
		}
		this._queue.queue(async () => {
			await this._read(place.folder);
			const key = place.folder.uri.toString();
			const changes = limited(change(this._changes.get(key) ?? [], place.path));
			this._changes.set(key, changes);
			this._onDidChange.fire();
			await this._write(place.folder, changes);
		}).catch(error => this._logService.warn('[coreView] could not save the accepted changes', error));
	}

	private async _write(folder: IWorkspaceFolder, changes: readonly IStoredChange[]): Promise<void> {
		const ignorePath = `${viewFolder}/.gitignore`;
		for (const path of [ignorePath, acceptedChangesPath]) {
			if (await hasLink(folder.uri, path, this._fileService)) {
				throw new Error(`${path} leads elsewhere through a symbolic link`);
			}
		}
		const ignore = joinPath(folder.uri, ignorePath);
		if (!await this._fileService.exists(ignore)) {
			await this._fileService.writeFile(ignore, VSBuffer.fromString(ignoreText));
		}
		await this._fileService.writeFile(joinPath(folder.uri, acceptedChangesPath), VSBuffer.fromString(JSON.stringify({ version: 1, accepted: changes }) + '\n'));
	}
}

function limited(changes: readonly IStoredChange[]): readonly IStoredChange[] {
	let lines = 0;
	const first = changes.findLastIndex(change => (lines += change.added.length + change.removed.length) > maxLines);
	return changes.slice(first + 1);
}

function parseChanges(text: string): IStoredChange[] {
	return parseList(text, 'accepted') as IStoredChange[];
}

/** The changes in `text`, a list or an object that has it as `property`. None when it is damaged. */
function parseList(text: string, property?: string): object[] {
	try {
		const content = JSON.parse(text);
		const list: unknown = property ? content?.[property] : content;
		return Array.isArray(list) ? list.filter(change => typeof (change?.path ?? change?.uri) === 'string' && isLines(change.added) && isLines(change.removed)) : [];
	} catch {
		return [];
	}
}

function isLines(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(line => typeof line === 'string');
}
