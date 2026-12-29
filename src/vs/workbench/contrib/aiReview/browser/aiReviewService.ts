/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceTimeout, RunOnceScheduler, SequencerByKey, timeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable, IReference, toDisposable } from '../../../../base/common/lifecycle.js';
import { ResourceMap, ResourceSet } from '../../../../base/common/map.js';
import { autorun, derived, IObservable, IReader, observableValue } from '../../../../base/common/observable.js';
import { distinct, equals } from '../../../../base/common/arrays.js';
import { isWeb } from '../../../../base/common/platform.js';
import { LcsDiff } from '../../../../base/common/diff/diff.js';
import { basename, isEqual, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ISerializedStringEdit, StringEdit } from '../../../../editor/common/core/edits/stringEdit.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IResolvedTextEditorModel, ITextModelContentProvider, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { getFileNamesMessage, IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { FileChangesEvent, FileChangeType, FileOperation, FileOperationResult, FileSystemProviderCapabilities, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget, WillSaveStateReason } from '../../../../platform/storage/common/storage.js';
import { SaveReason } from '../../../common/editor.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IWorkingCopyFileService, WorkingCopyFileEvent } from '../../../services/workingCopy/common/workingCopyFileService.js';
import { AiReviewEditResult, aiReviewOriginalScheme, IAiReviewAccepted, IAiReviewCellState, IAiReviewEdit, IAiReviewFile, IAiReviewFileSummary, IAiReviewNewCell, IAiReviewReason, IAiReviewService, IAiReviewSnapshot, resourceOf } from '../common/aiReview.js';
import { OffsetRange } from '../../../../editor/common/core/ranges/offsetRange.js';
import { NotebookCellTextModel } from '../../notebook/common/model/notebookCellTextModel.js';
import { NotebookTextModel } from '../../notebook/common/model/notebookTextModel.js';
import { NotebookCellsChangeType } from '../../notebook/common/notebookCommon.js';
import { AiReviewFile } from './aiReviewFile.js';
import { AiReviewNotebooks } from './aiReviewNotebooks.js';
import { IReviewedText, join, pieces, rangesOf, withEol, withText } from './aiReviewText.js';

const storageKey = 'aiReview.pending';

/** A file with undecided changes as it is kept between sessions. The changed text is in the file itself. */
interface IStoredFile {
	readonly uri: UriComponents;
	readonly original: string;
	readonly isNew: boolean;
	readonly isEdited?: boolean;
	readonly by: string;
	readonly reasons?: readonly IAiReviewReason[];
	/** Turns the original into the changed text, to see what changed in the file while no window followed it. */
	readonly edit?: ISerializedStringEdit;
	/** With a cell the entry is about that cell of the notebook `uri`, and `isNew` is about the notebook. */
	readonly cell?: IAiReviewCellState;
}

/** What waits for review in a file or cell that gets followed. */
interface IPendingState {
	readonly original: string;
	readonly isNew: boolean;
	readonly isEdited?: boolean;
	readonly isRemoved?: boolean;
	readonly edit?: ISerializedStringEdit;
	readonly reasons?: readonly IAiReviewReason[];
}

/** What waits for review in a cell that is not followed at the moment. Its line breaks are all `\n`. */
interface IWaitingCell extends IReviewedText {
	readonly isEdited: boolean;
	readonly isRemoved: boolean;
	readonly by: string;
	readonly reasons?: readonly IAiReviewReason[];
}

/** A file under review with what keeps it alive. */
class TrackedFile extends Disposable {

	private _reference: IReference<IResolvedTextEditorModel> | undefined;

	constructor(
		readonly file: AiReviewFile,
		reference: IReference<IResolvedTextEditorModel>,
	) {
		super();
		this._reference = reference;
		this._register(file);
	}

	get isHeld(): boolean {
		return !!this._reference;
	}

	/** Keeps the text model of the file loaded, also when no editor shows it. */
	hold(reference: IReference<IResolvedTextEditorModel>): void {
		this._reference?.dispose();
		this._reference = reference;
	}

	/** Leaves the text model to the editors that show it. */
	release(): void {
		const reference = this._reference;
		this._reference = undefined;
		reference?.dispose();
	}

	override dispose(): void {
		super.dispose();
		this.release();
	}
}

/** The text of `hunks`, before the decision about them. */
function linesOf(file: AiReviewFile, hunks: readonly DetailedLineRangeMapping[]): IAiReviewAccepted['changes'] {
	return hunks.map(hunk => ({
		added: hunk.modified.mapToLineArray(line => file.modified.getLineContent(line)),
		removed: hunk.original.mapToLineArray(line => file.original.getLineContent(line)),
	}));
}

export class AiReviewService extends Disposable implements IAiReviewService, ITextModelContentProvider {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidAccept = this._register(new Emitter<IAiReviewAccepted>());
	readonly onDidAccept = this._onDidAccept.event;

	private readonly _stores = new Map<TrackedFile, IDisposable>();
	private readonly _tracked = observableValue<readonly TrackedFile[]>(this, []);

	readonly pendingFiles: IObservable<readonly AiReviewFile[]> = derived(this, reader => {
		const byResource = new ResourceMap<AiReviewFile[]>();
		for (const { file } of this._tracked.read(reader)) {
			if (file.pending.read(reader)) {
				byResource.set(file.resource, [...byResource.get(file.resource) ?? [], file]);
			}
		}
		return [...byResource.values()].flatMap(files => files.length === 1 ? files : files
			.map(file => ({ file, index: this._notebooks.indexOf(file.uri) }))
			.sort((a, b) => a.index - b.index)
			.map(({ file }) => file));
	});

	readonly pendingResources: IObservable<readonly URI[]> = derived(this, reader =>
		distinct(this.pendingFiles.read(reader).map(file => file.resource), uri => uri.toString()));

	private readonly _notebooks: AiReviewNotebooks;
	/** Notebooks the AI created. Rejecting them deletes them. */
	private readonly _newNotebooks = new ResourceSet();
	/** Listeners to the notebooks with cells that are followed. */
	private readonly _notebookListeners = new Map<NotebookTextModel, IDisposable>();

	/** Work on one file at a time. */
	private readonly _sequencer = new SequencerByKey<string>();
	/** What is being changed and saved now, or waits for that. */
	private readonly _works = new Set<Promise<unknown>>();
	/** Files with work under way; they stay loaded. */
	private readonly _busy = new ResourceMap<number>();
	private readonly _restored: Promise<void>;
	/** Files kept from the last session that could not be opened yet. */
	private _notRestored: IStoredFile[] = [];
	private readonly _saveScheduler: RunOnceScheduler;
	private _lastOriginalId = 0;
	/** A change of the AI, or one that carries out a decision, is being made. */
	private _isOwnChange = false;

	constructor(
		@ITextModelService private readonly _textModelService: ITextModelService,
		@IModelService private readonly _modelService: IModelService,
		@ILanguageService private readonly _languageService: ILanguageService,
		@ITextFileService private readonly _textFileService: ITextFileService,
		@IWorkingCopyFileService private readonly _workingCopyFileService: IWorkingCopyFileService,
		@IFilesConfigurationService private readonly _filesConfigurationService: IFilesConfigurationService,
		@IFileService private readonly _fileService: IFileService,
		@IStorageService private readonly _storageService: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ILogService private readonly _logService: ILogService,
		@IDialogService private readonly _dialogService: IDialogService,
		@ILifecycleService lifecycleService: ILifecycleService,
	) {
		super();
		this._notebooks = this._instantiationService.createInstance(AiReviewNotebooks);
		this._register(this._textModelService.registerTextModelContentProvider(aiReviewOriginalScheme, this));
		this._register(this._workingCopyFileService.onDidRunWorkingCopyFileOperation(event => event.waitUntil(this._onDidRunFileOperation(event))));
		this._register(this._fileService.onDidFilesChange(event => this._onDidFilesChange(event)));

		// A file that is just being saved would count as unsaved and come back that way in the next window, where
		// decisions then leave it unsaved. Without a connection the save does not end: the window closes anyway.
		// A browser does not wait.
		this._register(lifecycleService.onBeforeShutdown(event => {
			if (!isWeb && this._works.size) {
				event.veto(raceTimeout(Promise.allSettled(this._works), 3000).then(() => false), 'veto.aiReview');
			}
		}));

		this._saveScheduler = this._register(new RunOnceScheduler(() => this._save(), 300));
		this._restored = this._restore();
		this._register(this._storageService.onWillSaveState(event => {
			if (event.reason === WillSaveStateReason.SHUTDOWN || this._saveScheduler.isScheduled()) {
				this._save();
			}
		}));
		this._register(autorun(reader => {
			for (const file of this.pendingFiles.read(reader)) {
				file.hunks.read(reader);
				file.isNew.read(reader);
				file.getReasons(reader);
			}
			this._saveScheduler.schedule();
		}));
	}

	override dispose(): void {
		super.dispose();
		for (const { file } of this._tracked.get()) {
			this._untrack(file.uri);
		}
		for (const listener of this._notebookListeners.values()) {
			listener.dispose();
		}
	}

	whenReady(): Promise<void> {
		return this._restored;
	}

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		return this._modelService.getModel(resource);
	}

	getFile(uri: URI, reader?: IReader): AiReviewFile | undefined {
		return this._find(uri, reader)?.file;
	}

	private _find(uri: URI, reader?: IReader): TrackedFile | undefined {
		return this._tracked.read(reader).find(tracked => isEqual(tracked.file.uri, uri));
	}

	summary(reader?: IReader): IAiReviewFileSummary[] {
		const files = this.pendingFiles.read(reader).map(file => {
			const hunks = file.hunks.read(reader);
			return {
				file,
				hunks: hunks.length,
				// A new file ends with a line break, not with one more line, and its original has one empty
				// line that nobody removed. A removed cell has one empty line that nobody added.
				linesAdded: file.isRemoved.read(reader) ? 0 : hunks.reduce((sum, hunk) => sum + hunk.modified.length, 0) - (hunks.length && file.isNew.read(reader) && !file.modified.getLineContent(file.modified.getLineCount()) ? 1 : 0),
				linesRemoved: file.isNew.read(reader) ? 0 : hunks.reduce((sum, hunk) => sum + hunk.original.length, 0),
			};
		});
		return this.pendingResources.read(reader).map(resource => {
			const parts = files.filter(({ file }) => isEqual(file.resource, resource));
			return {
				uri: resource.toJSON(),
				isNew: isEqual(parts[0].file.uri, resource) ? parts[0].file.isNew.read(reader) : this._newNotebooks.has(resource),
				by: parts[parts.length - 1].file.by,
				hunks: parts.reduce((sum, part) => sum + part.hunks, 0),
				linesAdded: parts.reduce((sum, part) => sum + part.linesAdded, 0),
				linesRemoved: parts.reduce((sum, part) => sum + part.linesRemoved, 0),
			};
		});
	}

	/** Unlike `IFileService.exists` this throws when the file cannot be reached, for example over a lost connection. */
	private async _exists(uri: URI): Promise<boolean> {
		try {
			await this._fileService.stat(uri);
			return true;
		} catch (error) {
			if (toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) {
				return false;
			}
			throw error;
		}
	}

	/** Creates a file in the encoding that the settings give it. */
	private async _create(uri: URI, text: string): Promise<void> {
		if (this._notebooks.isNotebook(uri)) {
			await this._workingCopyFileService.create([{ resource: uri, contents: VSBuffer.fromString(text) }], CancellationToken.None);
		} else {
			await this._textFileService.create([{ resource: uri, value: text }]);
		}
	}

	/** Whether the text has replacement characters in place of bytes that its encoding does not know. Saving would lose those bytes. */
	private async _isWronglyDecoded(file: AiReviewFile): Promise<boolean> {
		if (!isEqual(file.uri, file.resource)) {
			return false;
		}
		const inText = file.modified.getValue().split('\ufffd').length - 1;
		if (!inText) {
			return false;
		}
		const { value: { buffer } } = await this._fileService.readFile(file.uri);
		let inFile = 0;
		for (let i = 0; i < buffer.length - 2; i++) {
			// The replacement character itself, in UTF-8.
			if (buffer[i] === 0xef && buffer[i + 1] === 0xbf && buffer[i + 2] === 0xbd) {
				inFile++;
			}
		}
		return inText > inFile;
	}

	// --- changes by the AI

	async applyEdit(uri: URI, edit: IAiReviewEdit): Promise<AiReviewEditResult> {
		await this._restored;
		return this._work(uri, async () => {
			if (this._filesConfigurationService.isReadonly(resourceOf(uri))) {
				return { ok: false, message: 'The file is read-only.' };
			}
			const { file } = await this._track(uri, edit.by);
			if (normalizeEol(file.modified.getValueInRange(edit.range)) !== normalizeEol(edit.oldText)) {
				return { ok: false, message: 'The file changed meanwhile. Read it again.' };
			}
			if (normalizeEol(edit.oldText) === normalizeEol(edit.newText)) {
				return { ok: false, message: 'The replacement is the same as the text it replaces.' };
			}
			if (await this._isWronglyDecoded(file)) {
				return { ok: false, message: 'The file was opened with an encoding that is not its own, and saving it would destroy characters. The user has to open it again with the right one (Reopen with Encoding in the status bar, or the setting files.encoding) before you can edit it.' };
			}
			const range = await this._keepingSaved(uri, () => file.applyAiEdit(edit.range, edit.newText, edit.by, edit.reason), () => this._saveNow([file]));
			await file.settled();
			return { ok: true, startLine: range.startLineNumber, endLine: range.endLineNumber };
		});
	}

	async createFile(uri: URI, content: string, by: string, reason?: string): Promise<AiReviewEditResult> {
		await this._restored;
		return this._work(uri, async () => {
			if (await this._exists(uri)) {
				return { ok: false, message: 'The file exists.' };
			}
			this._untrack(uri);
			await this._create(uri, content);
			try {
				return { ok: true, startLine: 1, endLine: await this._followNew(uri, by, reason) };
			} catch (error) {
				// Nobody would be asked about it.
				await this._delete(uri);
				throw error;
			}
		});
	}

	/** Follows a file that was created just now. Returns how many lines or, in a notebook, cells it has. */
	private async _followNew(uri: URI, by: string, reason: string | undefined): Promise<number> {
		if (this._notebooks.isNotebook(uri)) {
			const reference = await this._notebooks.resolve(uri);
			try {
				const { cells } = reference.object.notebook;
				this._newNotebooks.add(uri);
				for (const [index, cell] of cells.entries()) {
					// It is about the notebook, not about each of its cells.
					const { file } = await this._track(cell.uri, by, newState(index ? undefined : reason));
					await file.settled();
				}
				return cells.length;
			} finally {
				reference.dispose();
			}
		}
		const { file } = await this._track(uri, by, newState(reason));
		await file.settled();
		return file.modified.getLineCount();
	}

	async insertCell(notebook: URI, cell: IAiReviewNewCell): Promise<AiReviewEditResult> {
		await this._restored;
		return this._work(notebook, async () => {
			if (this._filesConfigurationService.isReadonly(notebook)) {
				return { ok: false, message: 'The file is read-only.' };
			}
			const reference = await this._notebooks.resolve(notebook);
			try {
				let file!: AiReviewFile;
				await this._keepingSaved(notebook, () => this._notebooks.insert(reference.object.notebook, cell), async added => {
					file = (await this._track(added.uri, cell.by, newState(cell.reason))).file;
					await this._saveNow([file]);
				});
				return { ok: true, startLine: 1, endLine: file.modified.getLineCount() };
			} finally {
				reference.dispose();
			}
		});
	}

	async removeCell(cell: URI, by: string, reason?: string): Promise<AiReviewEditResult> {
		await this._restored;
		const notebook = resourceOf(cell);
		return this._work(cell, async () => {
			if (this._filesConfigurationService.isReadonly(notebook)) {
				return { ok: false, message: 'The file is read-only.' };
			}
			const { file } = await this._track(cell, by);
			await this._keepingSaved(notebook, () => {
				// There is nothing to show of a cell that was not there before, or that is empty.
				if (file.isNew.get() || (!file.pending.get() && !file.modified.getValueLength())) {
					this._removeCell(file);
				} else {
					file.removeAll(by, reason);
				}
			}, () => this._saveNow([file]));
			await file.settled();
			return { ok: true, startLine: 1, endLine: 1 };
		});
	}

	/** Takes a cell out of its notebook for good. */
	private _removeCell(file: AiReviewFile): void {
		const { uri } = file;
		this._untrack(uri);
		this._notebooks.remove(uri);
	}

	// --- going back to an earlier state

	async snapshot(uri: URI): Promise<IAiReviewSnapshot> {
		await this._restored;
		return this._work(uri, async () => {
			if (this._notebooks.isNotebook(uri)) {
				if (!await this._exists(uri)) {
					return { text: undefined, original: undefined, isNew: false, by: '' };
				}
				const cells = this.pendingFiles.get().filter(file => isEqual(file.resource, uri)).map(file => this._cellState(file));
				return { text: await this._notebooks.getText(uri), original: undefined, isNew: this._newNotebooks.has(uri), by: '', cells };
			}
			const file = this.getFile(uri);
			if (file?.pending.get()) {
				return { text: file.modified.getValue(), original: file.original.getValue(), isNew: file.isNew.get(), isEdited: file.isEdited, by: file.by, reasons: file.getReasons() };
			}
			if (!await this._exists(uri)) {
				return { text: undefined, original: undefined, isNew: false, by: '' };
			}
			const reference = await this._textModelService.createModelReference(uri);
			try {
				return { text: reference.object.textEditorModel.getValue(), original: undefined, isNew: false, by: '' };
			} finally {
				reference.dispose();
			}
		});
	}

	private _cellState(file: AiReviewFile): IAiReviewCellState {
		return {
			index: this._notebooks.indexOf(file.uri),
			text: file.modified.getValue(),
			original: file.original.getValue(),
			isNew: file.isNew.get(),
			isEdited: file.isEdited,
			isRemoved: file.isRemoved.get(),
			by: file.by,
			reasons: file.getReasons(),
		};
	}

	async restore(uri: URI, { text, original, isNew, isEdited, by, reasons, cells }: IAiReviewSnapshot): Promise<void> {
		await this._restored;
		await this._work(uri, async () => {
			const exists = await this._exists(uri);
			if (text === undefined) {
				if (exists) {
					await this._delete(uri);
				}
				this._untrack(uri);
				return;
			}
			if (!exists) {
				this._untrack(uri);
				await this._create(uri, text);
			}
			if (cells) {
				this._untrack(uri);
				const reference = await this._notebooks.resolve(uri);
				try {
					const { notebook } = reference.object;
					const wasDirty = this._notebooks.isDirty(uri);
					await this._notebooks.setText(notebook, text);
					await this._saveUnless(wasDirty, uri);
					if (isNew) {
						this._newNotebooks.add(uri);
					}
					for (const cell of cells) {
						await this._trackCell(notebook, cell);
					}
				} finally {
					reference.dispose();
				}
				return;
			}
			const { file } = await this._track(uri, by);
			await this._keepingSaved(uri, () => file.restore(text, original ?? text, isNew, reasons));
			if (isEdited) {
				file.markEdited();
			}
			file.by = by;
			await file.settled();
		});
	}

	private async _delete(uri: URI): Promise<void> {
		await this._workingCopyFileService.delete([{
			resource: uri,
			// The user may have worked on the file as well.
			useTrash: this._fileService.hasCapability(uri, FileSystemProviderCapabilities.Trash),
		}], CancellationToken.None);
	}

	// --- decisions

	async acceptHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping): Promise<boolean> {
		return await this._decide(file.uri, async tracked => {
			if (tracked.isRemoved.get()) {
				await this._keepingSaved(tracked.uri, () => this._removeCell(tracked));
				return true;
			}
			const accepted = linesOf(tracked, [hunk]);
			if (!tracked.acceptHunk(hunk)) {
				return false;
			}
			this._onDidAccept.fire({ uri: tracked.uri, changes: accepted });
			return true;
		}) ?? false;
	}

	async rejectHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping): Promise<boolean> {
		if (file.isNew.get()) {
			if (!await this._confirmDeletion([file.uri])) {
				return false;
			}
			await this._rejectFile(file.uri);
			return true;
		}
		return await this._decide(file.uri, tracked => this._keepingSaved(file.uri, () => tracked.rejectHunk(hunk))) ?? false;
	}

	async acceptFile(uri: URI): Promise<void> {
		await this._decideAll(uri, () => { }, async files => {
			const removed = files.filter(file => file.isRemoved.get());
			for (const file of files) {
				if (!removed.includes(file)) {
					const accepted = linesOf(file, file.hunks.get());
					file.acceptAll();
					this._onDidAccept.fire({ uri: file.uri, changes: accepted });
				}
			}
			if (removed.length) {
				await this._keepingSaved(uri, () => removed.forEach(file => this._removeCell(file)));
			}
			if (isEqual(resourceOf(uri), uri)) {
				this._newNotebooks.delete(uri);
			}
		});
	}

	async rejectFile(uri: URI): Promise<void> {
		if (await this._confirmDeletion([uri])) {
			await this._rejectFile(uri);
		}
	}

	/** Asks before files are deleted that the AI created and somebody else changed since. Over SSH they do not go to a trash. */
	private async _confirmDeletion(uris: readonly URI[]): Promise<boolean> {
		const edited = uris.filter(uri => {
			const files = this.pendingFiles.get().filter(file => isEqual(file.resource, uri));
			return this._isDeletedByRejection(uri, files) && files.some(file => file.isEdited);
		});
		if (!edited.length) {
			return true;
		}
		const canUndo = edited.every(uri => this._fileService.hasCapability(uri, FileSystemProviderCapabilities.Trash));
		const detail = canUndo
			? localize('deleteEditedToTrash', "Rejecting deletes them with your changes. You can restore them from the trash.")
			: localize('deleteEditedForGood', "Rejecting deletes them with your changes, and this cannot be undone.");
		const { confirmed } = await this._dialogService.confirm({
			type: 'warning',
			message: edited.length === 1
				? localize('deleteEditedFile', "The AI created {0}, but you changed it since. Delete it?", basename(edited[0]))
				: localize('deleteEditedFiles', "The AI created these {0} files, but you changed them since. Delete them?", edited.length),
			detail: edited.length === 1
				? canUndo ? localize('deleteEditedFileToTrash', "Rejecting deletes the file with your changes. You can restore it from the trash.") : localize('deleteEditedFileForGood', "Rejecting deletes the file with your changes, and this cannot be undone.")
				: `${getFileNamesMessage(edited)}\n${detail}`,
			primaryButton: localize({ key: 'deleteButton', comment: ['&& denotes a mnemonic'] }, "&&Delete"),
		});
		return confirmed;
	}

	/** Whether rejecting all of `files`, which are what waits in `uri`, deletes that. A new notebook with a cell that was accepted, or that the user added, stays with that cell. */
	private _isDeletedByRejection(uri: URI, files: readonly AiReviewFile[]): boolean {
		return files.some(file => isEqual(file.resource, uri) && isEqual(file.uri, uri) && file.isNew.get())
			|| files.length > 0 && this._newNotebooks.has(uri) && files.every(file => file.isNew.get()) && files.length === this._notebooks.getModel(files[0].uri)?.cells.length;
	}

	private async _rejectFile(uri: URI): Promise<void> {
		await this._decideAll(uri, file => file.settled(), async files => {
			if (this._isDeletedByRejection(uri, files)) {
				await this._delete(uri);
				this._untrack(uri);
				return;
			}
			await this._keepingSaved(uri, () => {
				for (const file of files) {
					if (file.isNew.get()) {
						this._removeCell(file);
					} else {
						file.rejectAll();
					}
				}
			});
		});
	}

	/** Decides about everything that waits in a file on the disk, or in one cell. */
	private async _decideAll(uri: URI, prepare: (file: AiReviewFile) => Promise<void> | void, decide: (files: readonly AiReviewFile[]) => Promise<void>): Promise<void> {
		await this._work(uri, async () => {
			const files = this._tracked.get().map(({ file }) => file).filter(file => file.pending.get() && (isEqual(file.uri, uri) || isEqual(file.resource, uri)));
			for (const file of files) {
				await prepare(file);
			}
			if (files.length) {
				await decide(files);
				await Promise.all(files.filter(file => this.getFile(file.uri) === file).map(file => file.settled()));
			}
		});
	}

	async acceptAll(): Promise<void> {
		await Promise.all(this.pendingResources.get().map(uri => this.acceptFile(uri)));
	}

	async rejectAll(): Promise<void> {
		const uris = this.pendingResources.get();
		if (await this._confirmDeletion(uris)) {
			await Promise.all(uris.map(uri => this._rejectFile(uri)));
		}
	}

	private async _decide<T>(uri: URI, decide: (file: AiReviewFile) => Promise<T>): Promise<T | undefined> {
		return this._work(uri, async () => {
			const file = this.getFile(uri);
			if (!file?.pending.get()) {
				return undefined;
			}
			const result = await decide(file);
			if (this.getFile(uri) === file) {
				await file.settled();
			}
			return result;
		});
	}

	/**
	 * Runs `change` and saves the file after it, so that builds and tests see the change. A file with
	 * unsaved changes stays unsaved: when to save those is up to the user. `beforeSave` runs between the two.
	 */
	private async _keepingSaved<T>(uri: URI, change: () => T, beforeSave?: (result: T) => Promise<void>): Promise<T> {
		const resource = resourceOf(uri);
		const wasDirty = this._isDirty(resource);
		let result: T;
		this._isOwnChange = true;
		try {
			result = change();
		} finally {
			this._isOwnChange = false;
		}
		await beforeSave?.(result);
		await this._saveUnless(wasDirty, resource);
		return result;
	}

	private _isDirty(resource: URI): boolean {
		return this._notebooks.isNotebook(resource) ? this._notebooks.isDirty(resource) : this._textFileService.isDirty(resource);
	}

	private async _saveUnless(wasDirty: boolean, uri: URI): Promise<void> {
		if (!wasDirty && this._isDirty(uri)) {
			try {
				await (this._notebooks.isNotebook(uri)
					? this._notebooks.save(uri)
					: this._textFileService.save(uri, { reason: SaveReason.AUTO, skipSaveParticipants: true }));
			} catch (error) {
				// It stays unsaved, and the editor shows that.
				this._logService.warn('[aiReview] could not save', uri.toString(), error);
			}
		}
	}

	// --- which files are followed

	private _work<T>(uri: URI, task: () => Promise<T>): Promise<T> {
		const resource = resourceOf(uri);
		const work = this._sequencer.queue(resource.toString(), async () => {
			this._busy.set(resource, (this._busy.get(resource) ?? 0) + 1);
			try {
				if (this._notebooks.isNotebook(resource)) {
					await this._notebooks.settled(resource).catch(error => this._logService.warn('[aiReview] could not load', resource.toString(), error));
				}
				return await task();
			} finally {
				this._busy.delete(resource);
				for (const { file } of this._tracked.get()) {
					if (isEqual(file.resource, resource)) {
						this._releaseDecided(file.uri);
					}
				}
				await this._afterNewNotebook(resource);
			}
		});
		this._works.add(work);
		const done = () => this._works.delete(work);
		work.then(done, done);
		return work;
	}

	/** A notebook the AI created is like any other once nothing in it waits, and of no use when every cell was rejected. */
	private async _afterNewNotebook(uri: URI): Promise<void> {
		if (!this._newNotebooks.has(uri) || this.pendingResources.get().some(other => isEqual(other, uri))) {
			return;
		}
		this._newNotebooks.delete(uri);
		try {
			const reference = await this._notebooks.resolve(uri);
			const isEmpty = !reference.object.notebook.cells.length;
			reference.dispose();
			if (isEmpty) {
				await this._delete(uri);
			}
		} catch {
			// It is gone.
		}
	}

	/** Follows a cell with what waited for review in it, unless it is not in the notebook any more. */
	private async _trackCell(notebook: NotebookTextModel, state: IAiReviewCellState): Promise<TrackedFile | undefined> {
		const isMatch = (index: number) => notebook.cells[index]?.getValue().replace(/\r\n/g, '\n') === normalizeEol(state.text) && !this._find(notebook.cells[index].uri);
		const index = isMatch(state.index) ? state.index : notebook.cells.findIndex((_, index) => isMatch(index));
		if (index < 0) {
			return undefined;
		}
		const tracked = await this._track(notebook.cells[index].uri, state.by, state);
		await tracked.file.settled();
		return tracked;
	}

	private async _track(uri: URI, by: string, from?: IPendingState): Promise<TrackedFile> {
		const reference = await this._textModelService.createModelReference(uri);
		const existing = this._find(uri);
		if (existing) {
			existing.hold(reference);
			return existing;
		}
		// What waited in the last session and could not be opened at the start goes on waiting.
		const waiting = this._notRestored.find(entry => !entry.cell && isEqual(URI.revive(entry.uri), uri));
		if (waiting) {
			this._notRestored = this._notRestored.filter(entry => entry !== waiting);
			from ??= waiting;
		}

		const store = new DisposableStore();
		const modified = reference.object.textEditorModel;
		const originalUri = uri.with({ scheme: aiReviewOriginalScheme, authority: '', query: String(++this._lastOriginalId), fragment: '' });
		const original = this._modelService.createModel(from?.original ?? modified.getValue(), this._languageService.createById(modified.getLanguageId()), originalUri);
		store.add(toDisposable(() => disposeWhenClosed(original)));
		const file = this._instantiationService.createInstance(AiReviewFile, original, modified, from?.isNew ?? false, by);
		if (from?.isEdited) {
			file.markEdited();
		}
		if (from?.isRemoved) {
			file.markRemoved();
		}
		if (from?.edit) {
			const edit = StringEdit.fromJson(from.edit);
			const waiting = withEol({ text: edit.apply(from.original), original: from.original, edit, isNew: from.isNew }, modified.getEOL());
			if (original.getValue() === waiting.original) {
				file.takeOver(waiting.edit);
			}
			// In a text that changed since, their lines can be other ones.
			if (from.reasons && waiting.text === modified.getValue()) {
				file.setReasons(from.reasons);
			}
		} else if (from?.reasons) {
			file.setReasons(from.reasons);
		}
		const tracked = new TrackedFile(file, reference);
		store.add(tracked);
		this._listenToNotebook(uri);
		store.add(modified.onDidChangeLanguage(() => original.setLanguage(modified.getLanguageId())));
		// Editors ask for the original by its address; without a reference of ours the first of them to close takes it away.
		this._keepReference(originalUri, store);
		store.add(modified.onWillDispose(() => this._untrack(uri)));
		store.add(autorun(reader => {
			const pending = file.pending.read(reader);
			if (!pending) {
				this._releaseDecided(uri);
			} else if (!tracked.isHeld) {
				// Undo brought a change back.
				this._holdAgain(tracked);
			}
		}));
		this._stores.set(tracked, store);
		this._tracked.set([...this._tracked.get(), tracked], undefined);
		return tracked;
	}

	/**
	 * Follows the cells when others take their place: a notebook that changed on the disk, for example because
	 * it was run there, comes back with new cells.
	 */
	private _listenToNotebook(cell: URI): void {
		const notebook = this._notebooks.getModel(cell);
		if (!notebook || this._notebookListeners.has(notebook)) {
			return;
		}
		const store = new DisposableStore();
		this._notebookListeners.set(notebook, store);
		// The Jupyter extension fills in the metadata of a new cell shortly after it was added, while it is saved
		// or later. The notebook must not stay unsaved because of that.
		let hasUserChanges = this._notebooks.isDirty(notebook.uri) && !this._isOwnChange;
		store.add(this._notebooks.onDidSave(uri => {
			if (isEqual(uri, notebook.uri) && !this._notebooks.isDirty(uri)) {
				hasUserChanges = false;
			}
		}));
		store.add(notebook.onDidChangeContent(({ rawEvents }) => {
			if (this._isOwnChange) {
				return;
			}
			if (!hasUserChanges && rawEvents.every(event => event.kind === NotebookCellsChangeType.ChangeCellMetadata || event.kind === NotebookCellsChangeType.ChangeDocumentMetadata)) {
				this._work(notebook.uri, () => this._saveUnless(false, notebook.uri));
			} else if (this._notebooks.isDirty(notebook.uri)) {
				// It is not when the notebook gets loaded again because it changed on the disk.
				hasUserChanges = true;
			}
		}));

		let cells = notebook.cells.slice();
		let changedCell: NotebookCellTextModel | undefined;
		const gone = new Map<NotebookCellTextModel, IWaitingCell>();
		store.add(notebook.onDidChangeContent(({ rawEvents }) => {
			for (const event of rawEvents) {
				if (event.kind === NotebookCellsChangeType.ChangeCellContent) {
					changedCell = notebook.cells[event.index];
				}
			}
			if (!equals(cells, notebook.cells)) {
				const before = cells;
				cells = notebook.cells.slice();
				this._onDidReplaceCells(notebook, before, cells, changedCell, gone);
				changedCell = undefined;
			}
		}));
		store.add(notebook.onWillDispose(() => {
			store.dispose();
			this._notebookListeners.delete(notebook);
		}));
	}

	/**
	 * What waits for review goes on waiting in the cells that took over its text: after a cell was split or
	 * joined with others, or when the notebook was loaded again after another program changed it.
	 *
	 * @param changedCell The cell that was changed last, when nothing else happened since.
	 * @param gone What waited in cells that are not there any more. Undo can bring them back.
	 */
	private _onDidReplaceCells(notebook: NotebookTextModel, before: readonly NotebookCellTextModel[], after: readonly NotebookCellTextModel[], changedCell: NotebookCellTextModel | undefined, gone: Map<NotebookCellTextModel, IWaitingCell>): void {
		const wasThere = new Set(before);
		const isThere = new Set(after);
		const textOf = (cell: NotebookCellTextModel) => normalizeEol(cell.getValue());
		const waiting = new Map<NotebookCellTextModel, IWaitingCell>();
		for (const cell of before) {
			const file = isThere.has(cell) ? undefined : this.getFile(cell.uri);
			if (file) {
				if (file.pending.get()) {
					const state = { ...withEol(file.reviewed, '\n'), isEdited: file.isEdited, isRemoved: file.isRemoved.get(), by: file.by, reasons: file.getReasons() };
					waiting.set(cell, state);
					gone.set(cell, state);
				}
				this._untrack(cell.uri);
			}
		}

		const follow = (cell: NotebookCellTextModel, state: IWaitingCell, versionBefore?: number) => {
			if (!state.isNew && state.edit.isEmpty()) {
				return;
			}
			this._work(notebook.uri, async () => {
				if (!notebook.cells.includes(cell)) {
					gone.set(cell, state);
					return;
				}
				const { file } = await this._track(cell.uri, state.by, { ...state, edit: state.edit.toJson() });
				if (versionBefore !== undefined) {
					file.setNothingWaitedIn(versionBefore);
				}
				await file.settled();
			});
		};
		const stateOf = (cell: NotebookCellTextModel): IReviewedText => {
			const text = textOf(cell);
			return waiting.get(cell) ?? { text, original: text, edit: StringEdit.empty, isNew: false };
		};

		// Cells that are the same, or that others with the same text took the place of.
		const keys = (cells: readonly NotebookCellTextModel[], others: ReadonlySet<NotebookCellTextModel>) => ({ getElements: () => cells.map(cell => others.has(cell) ? `${cell.handle}` : `text ${textOf(cell)}`) });
		const { changes } = new LcsDiff(keys(before, isThere), keys(after, wasThere)).ComputeDiff(false);
		let start = 0;
		for (const { originalStart, originalLength, modifiedStart } of [...changes, { originalStart: before.length, originalLength: 0, modifiedStart: after.length }]) {
			for (let index = start; index < originalStart; index++) {
				const state = waiting.get(before[index]);
				if (state) {
					waiting.delete(before[index]);
					follow(after[modifiedStart - originalStart + index], state);
				}
			}
			start = originalStart + originalLength;
		}

		const added = new Set<NotebookCellTextModel>();
		for (const { originalStart, originalLength, modifiedStart, modifiedLength } of changes) {
			const oldCells = before.slice(originalStart, originalStart + originalLength).filter(cell => !isThere.has(cell));
			const newCells = after.slice(modifiedStart, modifiedStart + modifiedLength).filter(cell => !wasThere.has(cell)).filter(cell => {
				const state = gone.get(cell);
				gone.delete(cell);
				if (state?.text !== textOf(cell)) {
					return true;
				}
				follow(cell, state);
				return false;
			});
			const oldTexts = oldCells.map(textOf);
			const newTexts = newCells.map(textOf);
			const previous = after[modifiedStart - 1];
			const by = oldCells.map(cell => waiting.get(cell)?.by).find(by => by !== undefined);
			if (newCells.length && by !== undefined) {
				const separator = newTexts.join('') === oldTexts.join('\n') ? '' : '\n';
				const text = withText(join(oldCells.map(stateOf), '\n'), newTexts.join(separator));
				pieces(text, rangesOf(newTexts, separator)).forEach((piece, index) => follow(newCells[index], { ...piece, isEdited: true, isRemoved: false, by }));
				oldCells.forEach(cell => waiting.delete(cell));
			} else if (newCells.length && !oldCells.length && previous) {
				// The user split the cell before them.
				const file = this.getFile(previous.uri);
				const taken = file?.takeCut(newTexts.join('').replace(/\n/g, file.modified.getEOL()));
				if (file && taken) {
					pieces(withEol(taken, '\n'), rangesOf(newTexts, '')).forEach((piece, index) => follow(newCells[index], { ...piece, isEdited: true, isRemoved: false, by: file.by }));
				} else {
					newCells.forEach(cell => added.add(cell));
				}
			} else if (oldCells.length && !newCells.length && previous === changedCell && previous && oldTexts.join('').trim() && textOf(previous).endsWith(`\n${oldTexts.join('\n')}`)) {
				// The user joined them with the cell before them, which has their text already.
				const file = this.getFile(previous.uri);
				if (by === undefined && !file?.pending.get()) {
					continue;
				}
				const text = file ? withEol(file.reviewed, '\n') : stateOf(previous);
				const [head] = pieces(text, [new OffsetRange(0, text.text.length - oldTexts.join('\n').length - 1)]);
				const joined = join([head, ...oldCells.map(stateOf)], '\n');
				if (file) {
					file.adopt(withEol(joined, file.modified.getEOL()));
				} else {
					// Each change of a text has the version after the last one.
					const version = previous.textModel?.getAlternativeVersionId();
					follow(previous, { ...joined, isEdited: true, isRemoved: false, by: by! }, version && version - 1);
				}
				oldCells.forEach(cell => waiting.delete(cell));
			}
		}

		// Another program can also have moved a cell.
		for (const [cell, state] of waiting) {
			const moved = [...added].find(other => textOf(other) === textOf(cell));
			if (moved) {
				added.delete(moved);
				follow(moved, state);
			}
		}
	}

	private async _keepReference(uri: URI, store: DisposableStore): Promise<void> {
		const reference = await this._textModelService.createModelReference(uri);
		if (store.isDisposed) {
			reference.dispose();
		} else {
			store.add(reference);
		}
	}

	private async _holdAgain(tracked: TrackedFile): Promise<void> {
		const reference = await this._textModelService.createModelReference(tracked.file.uri);
		if (this._tracked.get().includes(tracked) && tracked.file.pending.get() && !tracked.isHeld) {
			tracked.hold(reference);
		} else {
			reference.dispose();
		}
	}

	private _releaseDecided(uri: URI): void {
		const tracked = this._find(uri);
		if (tracked && !this._busy.has(tracked.file.resource) && !tracked.file.pending.get()) {
			tracked.release();
		}
	}

	/** Forgets a file with, for a notebook, its cells. */
	private _untrack(uri: URI): void {
		const removed = this._tracked.get().filter(({ file }) => isEqual(file.uri, uri) || isEqual(file.resource, uri));
		if (removed.length) {
			this._tracked.set(this._tracked.get().filter(tracked => !removed.includes(tracked)), undefined);
			for (const tracked of removed) {
				const store = this._stores.get(tracked);
				this._stores.delete(tracked);
				store?.dispose();
			}
		}
	}

	private async _onDidRunFileOperation(event: WorkingCopyFileEvent): Promise<void> {
		if (event.operation === FileOperation.DELETE) {
			for (const { target } of event.files) {
				for (const { file } of this._tracked.get().filter(tracked => isEqualOrParent(tracked.file.resource, target))) {
					this._untrack(file.uri);
				}
				for (const uri of [...this._newNotebooks].filter(uri => isEqualOrParent(uri, target))) {
					this._newNotebooks.delete(uri);
				}
			}
		} else if (event.operation === FileOperation.MOVE) {
			for (const { source, target } of event.files) {
				if (!source) {
					continue;
				}
				const files = this._tracked.get().map(({ file }) => file).filter(file => isEqualOrParent(file.resource, source));
				const stored = files.filter(file => file.pending.get()).map(file => this._stored(file));
				files.forEach(file => this._untrack(file.uri));
				for (const entry of stored) {
					const uri = URI.revive(entry.uri);
					this._newNotebooks.delete(uri);
					await this._load({ ...entry, uri: isEqual(uri, source) ? target : joinPath(target, relativePath(source, uri)!) });
				}
			}
		}
	}

	private _onDidFilesChange(event: FileChangesEvent): void {
		for (const { file } of this._tracked.get()) {
			if (event.contains(file.resource, FileChangeType.DELETED)) {
				this._forgetWhenGone(file);
			}
		}
	}

	/** Some tools replace a file by deleting and creating it, so a deleted file gets a moment to come back. */
	private async _forgetWhenGone(file: AiReviewFile): Promise<void> {
		await timeout(1000);
		if (this.getFile(file.uri) === file && !(await this._exists(file.resource).catch(() => true)) && this.getFile(file.uri) === file) {
			this._untrack(file.uri);
		}
	}

	// --- between sessions

	private _stored(file: AiReviewFile): IStoredFile {
		return isEqual(file.uri, file.resource)
			? { uri: file.uri.toJSON(), original: file.original.getValue(), isNew: file.isNew.get(), isEdited: file.isEdited, by: file.by, reasons: file.getReasons(), edit: file.edit.toJson() }
			: { uri: file.resource.toJSON(), original: '', isNew: this._newNotebooks.has(file.resource), by: file.by, cell: this._cellState(file) };
	}

	/** Follows what `_stored` returned. */
	private async _load(entry: IStoredFile): Promise<TrackedFile | undefined> {
		const uri = URI.revive(entry.uri);
		if (!entry.cell) {
			return this._track(uri, entry.by, entry);
		}
		// The way to open a notebook hides why it failed.
		await this._fileService.stat(uri);
		const reference = await this._notebooks.resolve(uri);
		try {
			const tracked = await this._trackCell(reference.object.notebook, entry.cell);
			if (tracked && entry.isNew) {
				this._newNotebooks.add(uri);
			}
			return tracked;
		} finally {
			reference.dispose();
		}
	}

	/** Stores what waits before the files are saved. If the editor died in between, their changes would count as accepted. */
	private async _saveNow(files: readonly AiReviewFile[]): Promise<void> {
		for (const file of files) {
			await file.settled();
		}
		this._save();
		await this._storageService.flush();
	}

	private _save(): void {
		this._saveScheduler.cancel();
		const files = this.pendingFiles.get().map(file => this._stored(file));
		files.push(...this._notRestored);
		if (files.length) {
			this._storageService.store(storageKey, JSON.stringify(files), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		} else {
			this._storageService.remove(storageKey, StorageScope.WORKSPACE);
		}
	}

	private async _restore(): Promise<void> {
		const stored = this._storageService.getObject<IStoredFile[]>(storageKey, StorageScope.WORKSPACE);
		if (!Array.isArray(stored)) {
			return;
		}
		this._notRestored = stored.slice();
		await Promise.all(stored.map(async entry => {
			const uri = URI.revive(entry.uri);
			try {
				const tracked = await this._load(entry);
				if (tracked) {
					await tracked.file.settled();
					this._releaseDecided(tracked.file.uri);
				}
			} catch (error) {
				if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
					this._logService.warn('[aiReview] could not restore', uri.toString(), error);
					return; // Kept for the next session.
				}
			}
			this._notRestored = this._notRestored.filter(other => other !== entry);
			this._saveScheduler.schedule();
		}));
		// They are ready in any order; the user goes through them in the order of the edits.
		const order = (tracked: TrackedFile) => {
			const index = stored.findIndex(entry => isEqual(URI.revive(entry.uri), tracked.file.resource));
			return index < 0 ? stored.length : index;
		};
		this._tracked.set(this._tracked.get().slice().sort((a, b) => order(a) - order(b)), undefined);
	}
}

/** Disposes `model` once no editor shows it. A diff editor does not survive losing the model it shows. */
function disposeWhenClosed(model: ITextModel): void {
	if (!model.isAttachedToEditor()) {
		model.dispose();
		return;
	}
	const listener = model.onDidChangeAttached(() => {
		if (!model.isAttachedToEditor()) {
			listener.dispose();
			// The editor is still letting go of the model.
			queueMicrotask(() => model.dispose());
		}
	});
}

/** What waits in a file or cell that the AI just made. */
function newState(reason: string | undefined): IPendingState {
	return { original: '', isNew: true, ...(reason ? { reasons: [{ startLine: 1, endLine: Number.MAX_SAFE_INTEGER, text: reason }] } : {}) };
}

function normalizeEol(text: string): string {
	return text.replace(/\r\n/g, '\n');
}
