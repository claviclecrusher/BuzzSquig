/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Sequencer } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../base/common/observable.js';
import { isEqual, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
import { themeColorFromId } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ITextModel, MinimapPosition, OverviewRulerLane, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { FileOperation, FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { registerColor } from '../../../../platform/theme/common/colorRegistry.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { anchorOf, coreMarksPath, findMark, ICoreMark, parseMarks, serializeMarks, withoutLines } from '../common/coreMarks.js';
import { placeBefore } from '../common/algorithmLayout.js';
import { ICoreMarksService, IPlacedMark } from '../common/coreView.js';
import { moveFromAgentFolder } from './agentFolder.js';

export const coreMarkColor = registerColor('coreView.importantCode', { dark: '#d7ae3a', light: '#b8860b', hcDark: '#ffd54a', hcLight: '#7a5a00' }, localize('importantCodeColor', "Color of code that is marked as important, in the editor and in the structure view."));

const markDecoration = ModelDecorationOptions.register({
	description: 'core-view-mark',
	isWholeLine: true,
	linesDecorationsClassName: 'core-view-mark-line',
	overviewRuler: { color: themeColorFromId(coreMarkColor), position: OverviewRulerLane.Left },
	minimap: { color: themeColorFromId(coreMarkColor), position: MinimapPosition.Gutter },
	stickiness: TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges,
});

interface IFolderState {
	/** What the file says as far as it is known, to tell the changes of others from the own ones. */
	text: string | undefined;
	/** The file is there but cannot be understood. It is not overwritten then. */
	isBroken: boolean;
}

export class CoreMarksService extends Disposable implements ICoreMarksService {

	declare readonly _serviceBrand: undefined;

	private readonly _marks = observableValue<readonly IPlacedMark[]>(this, []);
	readonly marks = this._marks;
	readonly isShown = observableValue<boolean>(this, false);

	private readonly _folders = new Map<string, IFolderState>();
	/** The files with marks that are loaded, and the decoration of each mark in them. */
	private readonly _models = this._register(new DisposableMap<string>());
	private readonly _decorations = new Map<string, { readonly model: ITextModel; readonly id: string }>();
	private readonly _queue = new Sequencer();
	private readonly _ready: Promise<void>;

	constructor(
		@IFileService private readonly _fileService: IFileService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IModelService private readonly _modelService: IModelService,
		@ITextModelService private readonly _textModelService: ITextModelService,
		@ITextFileService private readonly _textFileService: ITextFileService,
		@INotificationService private readonly _notificationService: INotificationService,
		@ILogService private readonly _logService: ILogService,
		@IWorkspaceTrustManagementService private readonly _trustService: IWorkspaceTrustManagementService,
	) {
		super();
		this._ready = this._readAll();
		this._register(this._workspaceService.onDidChangeWorkspaceFolders(() => this._readAll()));
		this._register(this._trustService.onDidChangeTrust(() => this._readAll()));
		this._register(this._fileService.onDidFilesChange(event => {
			for (const folder of this._workspaceService.getWorkspace().folders) {
				if (event.contains(this._fileOf(folder))) {
					this._queue.queue(() => this._read(folder));
				}
			}
		}));
		this._register(this._fileService.onDidRunOperation(event => {
			if (event.isOperation(FileOperation.MOVE)) {
				this._onDidMove(event.resource, event.target.resource);
			}
		}));
		this._register(this._modelService.onModelAdded(model => this._watch(model)));
		this._register(this._modelService.onModelRemoved(model => this._models.deleteAndDispose(model.uri.toString())));
		// Marks move with the code; where they are is saved together with it.
		this._register(this._textFileService.files.onDidSave(({ model }) => {
			const folder = this._workspaceService.getWorkspaceFolder(model.resource);
			if (folder && this._marks.get().some(mark => isEqual(mark.uri, model.resource))) {
				this._queue.queue(() => this._write(folder));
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
			// Marks that touch the new one become part of it.
			const joined = this._marks.get().filter(mark => isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= end && mark.endLine >= start);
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
			return await this._change(folder, marks => [...marks.filter(other => !joined.includes(other)), mark]);
		} finally {
			reference.dispose();
		}
	}

	async remove(ids: readonly string[]): Promise<void> {
		await this._ready;
		await this._changeAll(this._marks.get().filter(mark => ids.includes(mark.id)), marks => marks.filter(mark => !ids.includes(mark.id)));
	}

	async moveBefore(ids: readonly string[], target: readonly string[]): Promise<void> {
		await this._ready;
		await this._changeAll(this._marks.get(), marks => {
			const order = new Map(placeBefore(marks.map(mark => ({ ...mark, file: mark.uri.toString() })), ids, target).map((id, index) => [id, index]));
			return marks.map(mark => ({ ...mark, order: order.get(mark.id) }));
		});
	}

	async resetOrder(): Promise<void> {
		await this._ready;
		await this._changeAll(this._marks.get(), marks => marks.map(mark => ({ ...mark, order: undefined })));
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
			const before = this._marks.get();
			this._set(change(before));
			try {
				await this._write(folder, true);
				return true;
			} catch (error) {
				this._set(before);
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
		if (this._marks.get().some(mark => !isOpen(mark.uri))) {
			this._set(this._marks.get().filter(mark => isOpen(mark.uri)));
		}
		await this._trustService.workspaceTrustInitialized;
		await Promise.all(folders.map(folder => this._queue.queue(async () => {
			if (this._trustService.isWorkspaceTrusted()) {
				await moveFromAgentFolder(folder.uri, this._fileService).catch(error => this._logService.warn('[coreView] could not move the files of .agent', error));
			}
			await this._read(folder);
		})));
	}

	private async _read(folder: IWorkspaceFolder): Promise<void> {
		const key = folder.uri.toString();
		let text: string | undefined;
		try {
			text = (await this._fileService.readFile(this._fileOf(folder))).value.toString();
		} catch (error) {
			if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
				// For example a lost connection: what is known stays.
				this._logService.warn('[coreView] could not read the marks', error);
				return;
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
		const others = this._marks.get().filter(mark => !isEqualOrParent(mark.uri, folder.uri));
		this._set([...others, ...marks.map(mark => ({ ...mark, uri: joinPath(folder.uri, mark.path), isLost: false }))]);
	}

	private async _write(folder: IWorkspaceFolder, mustSucceed = false): Promise<void> {
		const key = folder.uri.toString();
		const state = this._folders.get(key);
		if (state?.isBroken) {
			if (mustSucceed) {
				throw new Error(localize('broken', "{0} is damaged. Repair or delete it first.", coreMarksPath));
			}
			return;
		}
		this._readDecorations();
		const text = serializeMarks(this._marks.get().filter(mark => this._workspaceService.getWorkspaceFolder(mark.uri)?.uri.toString() === key));
		if (text === state?.text) {
			return;
		}
		try {
			await this._fileService.writeFile(this._fileOf(folder), VSBuffer.fromString(text));
			this._folders.set(key, { text, isBroken: false });
		} catch (error) {
			if (mustSucceed) {
				throw error;
			}
			this._logService.warn('[coreView] could not save the marks', error);
		}
	}

	private _onDidMove(from: URI, to: URI): void {
		const moved = (uri: URI) => isEqualOrParent(uri, from) ? joinPath(to, relativePath(from, uri) ?? '') : undefined;
		if (!this._marks.get().some(mark => moved(mark.uri))) {
			return;
		}
		this._set(this._marks.get().map(mark => {
			const uri = moved(mark.uri);
			const folder = uri && this._workspaceService.getWorkspaceFolder(uri);
			const path = folder && relativePath(folder.uri, uri);
			return path ? { ...mark, uri, path } : mark;
		}));
		for (const folder of this._workspaceService.getWorkspace().folders) {
			this._queue.queue(() => this._write(folder));
		}
	}

	// --- the marks in the text

	private _set(marks: readonly IPlacedMark[]): void {
		const kept = new Set(marks.map(mark => `${mark.id} ${mark.uri}`));
		for (const [id, { model, id: decoration }] of [...this._decorations]) {
			if (!kept.has(`${id} ${model.uri}`)) {
				this._decorations.delete(id);
				if (!model.isDisposed()) {
					model.deltaDecorations([decoration], []);
				}
			}
		}
		this._marks.set(marks, undefined);
		for (const uri of new Set(marks.map(mark => mark.uri.toString()))) {
			const model = this._modelService.getModel(URI.parse(uri));
			if (model) {
				this._watch(model);
			}
		}
	}

	/** Finds the marks of a loaded file in its text and lets them move with it. */
	private _watch(model: ITextModel): void {
		const key = model.uri.toString();
		const missing = this._marks.get().filter(mark => mark.uri.toString() === key && !mark.isLost && !this._decorations.has(mark.id));
		if (!missing.length) {
			return;
		}
		const lines = model.getLinesContent();
		const found = new Map(missing.map(mark => [mark.id, findMark(mark, lines)]));
		for (const [id, range] of found) {
			if (range) {
				const [decoration] = model.deltaDecorations([], [{ range: new Range(range.startLine, 1, range.endLine, model.getLineMaxColumn(range.endLine)), options: markDecoration }]);
				this._decorations.set(id, { model, id: decoration });
			}
		}
		this._marks.set(this._marks.get().map(mark => {
			const range = found.get(mark.id);
			return range ? { ...mark, ...range } : found.has(mark.id) ? { ...mark, isLost: true } : mark;
		}), undefined);
		if (!this._models.has(key)) {
			const store = new DisposableStore();
			store.add(model.onDidChangeContent(() => this._readDecorations()));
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

	/** Takes over where the marks are in the loaded files. */
	private _readDecorations(): void {
		let isChanged = false;
		const marks = this._marks.get().map(mark => {
			const decoration = this._decorations.get(mark.id);
			const range = decoration && !decoration.model.isDisposed() ? decoration.model.getDecorationRange(decoration.id) : undefined;
			if (!decoration || !range) {
				return mark;
			}
			const firstLine = anchorOf(decoration.model.getLineContent(range.startLineNumber));
			const lastLine = anchorOf(decoration.model.getLineContent(range.endLineNumber));
			if (mark.startLine === range.startLineNumber && mark.endLine === range.endLineNumber && mark.firstLine === firstLine && mark.lastLine === lastLine) {
				return mark;
			}
			isChanged = true;
			return { ...mark, startLine: range.startLineNumber, endLine: range.endLineNumber, firstLine, lastLine };
		});
		if (isChanged) {
			this._marks.set(marks, undefined);
		}
	}
}
