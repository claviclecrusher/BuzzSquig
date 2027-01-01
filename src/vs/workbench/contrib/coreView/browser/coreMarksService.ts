/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Sequencer, timeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IObservable, observableValue } from '../../../../base/common/observable.js';
import { basename, isEqual, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
import { themeColorFromId } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { MinimapPosition, OverviewRulerLane, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { FileChangesEvent, FileChangeType, FileOperation, FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { registerColor } from '../../../../platform/theme/common/colorRegistry.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { MovedFiles } from '../../aiReview/browser/movedFiles.js';
import { anchorOf, coreMarksPath, findMark, ICoreMark, parseMarks, serializeMarks, withoutLines } from '../common/coreMarks.js';
import { placeBefore } from '../common/algorithmLayout.js';
import { ICoreMarksService, IPlacedMark } from '../common/coreView.js';
import { hasLink, moveFromAgentFolder, moveMarks } from './agentFolder.js';
import { TrackedLines } from './trackedLines.js';

export const coreMarkColor = registerColor('coreView.importantCode', { dark: '#d7ae3a', light: '#b8860b', hcDark: '#ffd54a', hcLight: '#7a5a00' }, localize('importantCodeColor', "Color of code that is marked as important, in the editor and in the structure view."));

const markDecoration = ModelDecorationOptions.register({
	description: 'core-view-mark',
	isWholeLine: true,
	linesDecorationsClassName: 'core-view-mark-line',
	overviewRuler: { color: themeColorFromId(coreMarkColor), position: OverviewRulerLane.Left },
	minimap: { color: themeColorFromId(coreMarkColor), position: MinimapPosition.Gutter },
	stickiness: TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges,
});

/** A larger file is not read to find out whether it is one that was moved. */
const maxMovedSize = 5_000_000;

interface IFolderState {
	/** What the file says as far as it is known, to tell the changes of others from the own ones. */
	text: string | undefined;
	/** The file is there but cannot be understood. It is not overwritten then. */
	isBroken: boolean;
}

export class CoreMarksService extends Disposable implements ICoreMarksService {

	declare readonly _serviceBrand: undefined;

	private readonly _tracked: TrackedLines<IPlacedMark>;
	readonly marks: IObservable<readonly IPlacedMark[]>;
	readonly isShown = observableValue<boolean>(this, false);

	private readonly _folders = new Map<string, IFolderState>();
	private readonly _queue = new Sequencer();
	private readonly _movedFiles: MovedFiles;
	private readonly _ready: Promise<void>;

	constructor(
		@IFileService private readonly _fileService: IFileService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IModelService modelService: IModelService,
		@ITextModelService private readonly _textModelService: ITextModelService,
		@ITextFileService private readonly _textFileService: ITextFileService,
		@INotificationService private readonly _notificationService: INotificationService,
		@ILogService private readonly _logService: ILogService,
		@IWorkspaceTrustManagementService private readonly _trustService: IWorkspaceTrustManagementService,
	) {
		super();
		this._tracked = this._register(new TrackedLines(markDecoration, modelService));
		this.marks = this._tracked.items;
		this._movedFiles = new MovedFiles(this._fileService);
		this._ready = this._readAll();
		this._register(this._workspaceService.onDidChangeWorkspaceFolders(() => this._readAll()));
		this._register(this._trustService.onDidChangeTrust(() => this._readAll()));
		this._register(this._fileService.onDidFilesChange(event => {
			for (const folder of this._workspaceService.getWorkspace().folders) {
				if (event.contains(this._fileOf(folder))) {
					this._queue.queue(() => this._tryRead(folder));
				}
			}
			this._followMoves(event);
		}));
		this._register(this._fileService.onDidRunOperation(event => {
			if (event.isOperation(FileOperation.MOVE)) {
				this._onDidMove(event.resource, event.target.resource);
			}
		}));
		// Marks move with the code; where they are is saved together with it.
		this._register(this._textFileService.files.onDidSave(({ model }) => {
			this._tracked.keep(model.resource);
			const folder = this._workspaceService.getWorkspaceFolder(model.resource);
			if (folder && this.marks.get().some(mark => isEqual(mark.uri, model.resource))) {
				this._queue.queue(() => this._tryWrite(folder));
			}
		}));
	}

	whenReady(): Promise<void> {
		return this._ready;
	}

	async add(uri: URI, startLine: number, endLine: number, note?: string): Promise<boolean> {
		await this._ready;
		const folder = this._workspaceService.getWorkspaceFolder(uri);
		const path = folder && relativePath(folder.uri, uri);
		if (!folder || !path) {
			this._notificationService.warn(localize('outside', "Only code in the open folder can be marked as important."));
			return false;
		}
		const reference = await this._textModelService.createModelReference(uri);
		try {
			const model = reference.object.textEditorModel;
			const start = Math.max(1, Math.min(startLine, model.getLineCount()));
			const end = Math.max(start, Math.min(endLine, model.getLineCount()));
			return await this._change(folder, marks => {
				// Marks that touch the new one become part of it.
				const joined = marks.filter(mark => isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= end && mark.endLine >= start);
				const from = Math.min(start, ...joined.map(mark => mark.startLine));
				const to = Math.max(end, ...joined.map(mark => mark.endLine));
				const mark: IPlacedMark = {
					id: generateUuid(),
					uri,
					path,
					startLine: from,
					endLine: to,
					firstLine: anchorOf(model.getLineContent(from)),
					lastLine: anchorOf(model.getLineContent(to)),
					note: note ?? joined.find(mark => mark.note)?.note,
					order: joined.find(mark => mark.order !== undefined)?.order,
					isLost: false,
				};
				return [...marks.filter(other => !joined.includes(other)), mark];
			});
		} finally {
			reference.dispose();
		}
	}

	async remove(ids: readonly string[]): Promise<void> {
		await this._ready;
		await this._changeAll(this.marks.get().filter(mark => ids.includes(mark.id)), marks => marks.filter(mark => !ids.includes(mark.id)));
	}

	async moveBefore(ids: readonly string[], target: readonly string[]): Promise<void> {
		await this._ready;
		await this._changeAll(this.marks.get(), marks => {
			const order = new Map(placeBefore(marks.map(mark => ({ ...mark, file: mark.uri.toString() })), ids, target).map((id, index) => [id, index]));
			return marks.map(mark => ({ ...mark, order: order.get(mark.id) }));
		});
	}

	async resetOrder(): Promise<void> {
		await this._ready;
		await this._changeAll(this.marks.get(), marks => marks.map(mark => ({ ...mark, order: undefined })));
	}

	async exclude(uri: URI, startLine: number, endLine: number): Promise<void> {
		await this._ready;
		const folder = this._workspaceService.getWorkspaceFolder(uri);
		if (!folder) {
			return;
		}
		const reference = await this._textModelService.createModelReference(uri);
		try {
			const model = reference.object.textEditorModel;
			const isMeant = (mark: IPlacedMark) => isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= endLine && startLine <= mark.endLine;
			await this._change(folder, marks => marks.flatMap(mark => !isMeant(mark) ? [mark] : withoutLines(mark, { startLine, endLine }).map((lines): IPlacedMark => ({
				...mark,
				...lines,
				id: generateUuid(),
				firstLine: anchorOf(model.getLineContent(lines.startLine)),
				lastLine: anchorOf(model.getLineContent(lines.endLine)),
			}))));
		} finally {
			reference.dispose();
		}
	}

	/** Makes a change that concerns the folders of `concerned`. Making it once more must not matter. */
	private async _changeAll(concerned: readonly IPlacedMark[], change: (marks: readonly IPlacedMark[]) => readonly IPlacedMark[]): Promise<void> {
		for (const folder of new Set(concerned.map(mark => this._workspaceService.getWorkspaceFolder(mark.uri)))) {
			if (folder) {
				await this._change(folder, change);
			}
		}
	}

	/** Changes the marks and saves them. When that fails they are as before. */
	private async _change(folder: IWorkspaceFolder, change: (marks: readonly IPlacedMark[]) => readonly IPlacedMark[]): Promise<boolean> {
		return this._queue.queue(async () => {
			let before: readonly IPlacedMark[] | undefined;
			try {
				await this._read(folder);
				before = this.marks.get();
				this._tracked.set(change(before));
				await this._write(folder);
				return true;
			} catch (error) {
				if (before) {
					this._tracked.set(before);
				}
				this._notificationService.error(localize('notSaved', "The important code could not be saved: {0}", error instanceof Error ? error.message : String(error)));
				return false;
			}
		});
	}

	// --- the file

	private _fileOf(folder: IWorkspaceFolder): URI {
		return joinPath(folder.uri, coreMarksPath);
	}

	private async _readAll(): Promise<void> {
		const { folders } = this._workspaceService.getWorkspace();
		const isOpen = (uri: URI) => folders.some(folder => isEqualOrParent(uri, folder.uri));
		if (this.marks.get().some(mark => !isOpen(mark.uri))) {
			this._tracked.set(this.marks.get().filter(mark => isOpen(mark.uri)));
		}
		await this._trustService.workspaceTrustInitialized;
		await Promise.all(folders.map(folder => this._queue.queue(async () => {
			if (this._trustService.isWorkspaceTrusted()) {
				await moveFromAgentFolder(folder.uri, this._fileService).catch(error => this._logService.warn('[coreView] could not move the files of .agent', error));
				await moveMarks(folder.uri, this._fileService).catch(error => this._logService.warn('[coreView] could not move the marks', error));
			}
			await this._tryRead(folder);
		})));
	}

	/** Without a connection, for example, what is known stays. */
	private async _tryRead(folder: IWorkspaceFolder): Promise<void> {
		await this._read(folder).catch(error => this._logService.warn('[coreView] could not read the marks', error));
	}

	private async _read(folder: IWorkspaceFolder): Promise<void> {
		const key = folder.uri.toString();
		let text: string | undefined;
		try {
			text = (await this._fileService.readFile(this._fileOf(folder))).value.toString();
		} catch (error) {
			if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
				throw error;
			}
		}
		const state = this._folders.get(key);
		if (state && state.text === text) {
			return;
		}
		let marks: ICoreMark[] = [];
		let isBroken = false;
		if (text !== undefined) {
			try {
				marks = parseMarks(text, generateUuid);
			} catch (error) {
				isBroken = true;
				this._logService.warn(`[coreView] ${this._fileOf(folder)} is not understood`, error);
			}
		}
		this._folders.set(key, { text, isBroken });
		const others = this.marks.get().filter(mark => !isEqualOrParent(mark.uri, folder.uri));
		const known = new Map(this.marks.get().filter(mark => !others.includes(mark)).map(mark => [serializeMarks([mark]), mark.id]));
		this._tracked.set([...others, ...marks.map(mark => {
			// The same mark keeps its id, so that what is under way for it still finds it.
			const key = serializeMarks([mark]);
			const id = known.get(key) ?? mark.id;
			known.delete(key);
			return { ...mark, id, uri: joinPath(folder.uri, mark.path), isLost: false };
		})]);
	}

	/** Saves what moved. When that fails it is saved with the next change. */
	private async _tryWrite(folder: IWorkspaceFolder): Promise<void> {
		try {
			await this._read(folder);
			if (!this._folders.get(folder.uri.toString())?.isBroken) {
				await this._write(folder);
			}
		} catch (error) {
			this._logService.warn('[coreView] could not save the marks', error);
		}
	}

	/** Goes after `_read`: a git pull, for example, changes the file as well, and not every change of a file is told. */
	private async _write(folder: IWorkspaceFolder): Promise<void> {
		const key = folder.uri.toString();
		const state = this._folders.get(key);
		if (state?.isBroken) {
			throw new Error(localize('broken', "{0} is damaged. Repair or delete it first.", coreMarksPath));
		}
		const text = serializeMarks(this.marks.get().filter(mark => this._workspaceService.getWorkspaceFolder(mark.uri)?.uri.toString() === key));
		if (text !== state?.text) {
			if (await hasLink(folder.uri, coreMarksPath, this._fileService)) {
				throw new Error(localize('link', "{0} leads elsewhere through a symbolic link.", coreMarksPath));
			}
			await this._fileService.writeFile(this._fileOf(folder), VSBuffer.fromString(text));
			this._folders.set(key, { text, isBroken: false });
		}
	}

	/** Another program, such as `git mv`, tells no move: a file is gone and another one is new. */
	private _followMoves(event: FileChangesEvent): void {
		const marked = new Map(this.marks.get().map(({ uri }) => [uri.toString(), uri]));
		if (marked.size) {
			this._movedFiles.note(event);
		}
		for (const uri of marked.values()) {
			if (event.contains(uri, FileChangeType.DELETED)) {
				this._followWhenMoved(uri);
			}
		}
	}

	private async _followWhenMoved(uri: URI): Promise<void> {
		// Some tools replace a file by deleting and creating it.
		await timeout(1000);
		if (this._store.isDisposed || await this._fileService.exists(uri)) {
			return;
		}
		const target = await this._movedFiles.find(uri, async (candidate, size) => {
			const marks = this.marks.get().filter(mark => isEqual(mark.uri, uri) && !mark.isLost);
			if (!marks.length || size > maxMovedSize || !this._workspaceService.getWorkspaceFolder(candidate)) {
				return false;
			}
			const lines = (await this._textFileService.read(candidate)).value.split(/\r\n|\r|\n/);
			const hasSameName = basename(candidate) === basename(uri);
			// Under another name only the same code at the same lines tells that it is the file.
			return marks.every(mark => {
				const place = findMark(mark, lines);
				return !!place && (hasSameName || place.startLine === mark.startLine && place.endLine === mark.endLine);
			});
		});
		if (target && !this._store.isDisposed) {
			this._onDidMove(uri, target);
		}
	}

	private _onDidMove(from: URI, to: URI): void {
		const moved = (uri: URI) => isEqualOrParent(uri, from) ? joinPath(to, relativePath(from, uri) ?? '') : undefined;
		if (!this.marks.get().some(mark => moved(mark.uri))) {
			return;
		}
		this._tracked.set(this.marks.get().map(mark => {
			const uri = moved(mark.uri);
			const folder = uri && this._workspaceService.getWorkspaceFolder(uri);
			const path = folder && relativePath(folder.uri, uri);
			return path ? { ...mark, uri, path } : mark;
		}));
		for (const folder of this._workspaceService.getWorkspace().folders) {
			this._queue.queue(() => this._tryWrite(folder));
		}
	}
}
