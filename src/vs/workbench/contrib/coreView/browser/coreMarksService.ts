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
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { ITextModel, MinimapPosition, OverviewRulerLane, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { IModelContentChange } from '../../../../editor/common/model/mirrorTextModel.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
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
import { anchorOf, coreMarksPath, findMark, ICoreMark, ILines, parseMarks, serializeMarks, withoutLines } from '../common/coreMarks.js';
import { placeBefore } from '../common/algorithmLayout.js';
import { ICoreMarksService, IPlacedMark } from '../common/coreView.js';
import { moveFromAgentFolder, moveMarks } from './agentFolder.js';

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
					this._queue.queue(() => this._tryRead(folder));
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
			let before: readonly IPlacedMark[] | undefined;
			try {
				await this._read(folder);
				before = this._marks.get();
				this._set(change(before));
				await this._write(folder);
				return true;
			} catch (error) {
				if (before) {
					this._set(before);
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
		if (this._marks.get().some(mark => !isOpen(mark.uri))) {
			this._set(this._marks.get().filter(mark => isOpen(mark.uri)));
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
		const others = this._marks.get().filter(mark => !isEqualOrParent(mark.uri, folder.uri));
		const known = new Map(this._marks.get().filter(mark => !others.includes(mark)).map(mark => [serializeMarks([mark]), mark.id]));
		this._set([...others, ...marks.map(mark => {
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
		const text = serializeMarks(this._marks.get().filter(mark => this._workspaceService.getWorkspaceFolder(mark.uri)?.uri.toString() === key));
		if (text !== state?.text) {
			await this._fileService.writeFile(this._fileOf(folder), VSBuffer.fromString(text));
			this._folders.set(key, { text, isBroken: false });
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
			this._queue.queue(() => this._tryWrite(folder));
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
		if (!this._marks.get().some(mark => mark.uri.toString() === key)) {
			return;
		}
		this._find(model);
		if (!this._models.has(key)) {
			const store = new DisposableStore();
			store.add(model.onDidChangeContent(event => this._onDidChangeContent(model, event)));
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

	/** Finds the marks that have no place in the text yet, or lost it. */
	private _find(model: ITextModel): void {
		const key = model.uri.toString();
		const missing = this._marks.get().filter(mark => mark.uri.toString() === key && !this._decorations.has(mark.id));
		if (!missing.length) {
			return;
		}
		const lines = model.getLinesContent();
		const found = new Map(missing.map(mark => [mark.id, findMark(mark, lines)]));
		for (const [id, range] of found) {
			if (range) {
				this._place(model, id, range);
			}
		}
		if (missing.some(mark => !mark.isLost || found.get(mark.id))) {
			this._marks.set(this._marks.get().map(mark => found.has(mark.id) ? { ...mark, ...found.get(mark.id), isLost: !found.get(mark.id) } : mark), undefined);
		}
	}

	private _place(model: ITextModel, id: string, { startLine, endLine }: ILines): void {
		const old = this._decorations.get(id);
		const [decoration] = model.deltaDecorations(old ? [old.id] : [], [{ range: new Range(startLine, 1, endLine, model.getLineMaxColumn(endLine)), options: markDecoration }]);
		this._decorations.set(id, { model, id: decoration });
	}

	private _onDidChangeContent(model: ITextModel, { changes }: IModelContentChangedEvent): void {
		for (const mark of this._marks.get()) {
			const decoration = this._decorations.get(mark.id);
			const change = decoration?.model === model ? changes.find(({ range }) => isAround(range, mark)) : undefined;
			if (!decoration || !change) {
				continue;
			}
			// The decoration cannot tell where the code is in a text that replaced more than it, or that it is gone.
			const start = changes.reduce((offset, other) => other.rangeOffset < change.rangeOffset ? offset + other.text.length - other.rangeLength : offset, change.rangeOffset);
			const place = findMark(mark, model.getLinesContent()) ?? replacedLines(mark, change, model.getPositionAt(start).lineNumber, model.getPositionAt(start + change.text.length).lineNumber);
			if (place) {
				this._place(model, mark.id, place);
			} else {
				model.deltaDecorations([decoration.id], []);
				this._decorations.delete(mark.id);
			}
		}
		this._readDecorations();
		if (changes.some(({ range, text }) => range.startLineNumber !== range.endLineNumber || text.includes('\n'))) {
			this._find(model);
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

/** Whether a change took away all lines of a mark and more. */
function isAround(range: IRange, { startLine, endLine }: ILines): boolean {
	return range.startLineNumber < startLine && range.endLineNumber >= endLine || range.startLineNumber === startLine && range.startColumn === 1 && range.endLineNumber > endLine;
}

/** The new lines of a change that replaced the lines of a mark and none around them. `first` and `last` are where its text starts and ends. */
function replacedLines({ startLine, endLine }: ILines, { range, text }: IModelContentChange, first: number, last: number): ILines | undefined {
	const isAfterBreak = range.startLineNumber === startLine - 1 && /^\r?\n/.test(text);
	const isBeforeBreak = range.endLineNumber === endLine + 1 && range.endColumn === 1 && text.endsWith('\n');
	if (!text.trim() || !isAfterBreak && range.startLineNumber !== startLine || !isBeforeBreak && range.endLineNumber !== endLine) {
		return undefined;
	}
	return { startLine: isAfterBreak ? first + 1 : first, endLine: isBeforeBreak ? last - 1 : last };
}
