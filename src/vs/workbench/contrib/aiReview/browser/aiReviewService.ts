/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceTimeout, RunOnceScheduler, SequencerByKey, timeout } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, IDisposable, IReference, toDisposable } from '../../../../base/common/lifecycle.js';
import { ResourceMap, ResourceSet } from '../../../../base/common/map.js';
import { autorun, derived, IObservable, IReader, observableValue } from '../../../../base/common/observable.js';
import { distinct } from '../../../../base/common/arrays.js';
import { isWeb } from '../../../../base/common/platform.js';
import { basename, dirname, isEqual, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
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
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IStorageService, StorageScope, StorageTarget, WillSaveStateReason } from '../../../../platform/storage/common/storage.js';
import { SaveReason } from '../../../common/editor.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IWorkingCopyFileService, WorkingCopyFileEvent } from '../../../services/workingCopy/common/workingCopyFileService.js';
import { AiReviewEditResult, aiReviewOriginalScheme, IAiReviewAccepted, IAiReviewEdit, IAiReviewFile, IAiReviewFileSummary, IAiReviewReason, IAiReviewService, IAiReviewSnapshot } from '../common/aiReview.js';
import { AiReviewFile, IRejectionStep } from './aiReviewFile.js';
import { normalizeEol, withEol } from './aiReviewText.js';
import { MovedFiles } from './movedFiles.js';

const storageKey = 'aiReview.pending';
const lostKey = 'aiReview.lost';
const foldersKey = 'aiReview.folders';
/** Of what another program took away only the latest is kept: most of it never comes back. */
const maxLost = 50;

/** What waits for review in a file that gets followed. */
interface IPendingState {
	readonly original: string;
	readonly isNew: boolean;
	readonly isEdited?: boolean;
	/** The user wrote something inside of the changes. */
	readonly hasOwnText?: boolean;
	/** Turns the original into the changed text, to see what changed in the file while no window followed it. */
	readonly edit?: ISerializedStringEdit;
	readonly reasons?: readonly IAiReviewReason[];
	/** The file is deleted, and that waits. */
	readonly isDeleted?: boolean;
}

/** A file with undecided changes as it is kept between sessions. The changed text is in the file itself. */
interface IStoredFile extends IPendingState {
	readonly uri: UriComponents;
	readonly by: string;
}

/** A file under review with what keeps it alive. */
class TrackedFile extends Disposable {

	private _reference: IReference<IResolvedTextEditorModel> | undefined;
	/** The change with which the file last became unsaved, by the version id after it. */
	unsavedSince: number | undefined;
	/** The version after the last undo or redo of a rejection, if nothing else was unsaved then. */
	steppedTo: number | undefined;

	constructor(
		readonly file: AiReviewFile,
		reference: IReference<IResolvedTextEditorModel>,
	) {
		super();
		this._reference = reference;
		this._register(toDisposable(() => disposeWhenClosed(file.original)));
		this._register(file);
		this._register(toDisposable(() => this.release()));
	}

	/** Has `disposable` as long as the file is followed. */
	keep(disposable: IDisposable): void {
		if (this._store.isDisposed) {
			disposable.dispose();
		} else {
			this._register(disposable);
		}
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

	private readonly _tracked = observableValue<readonly TrackedFile[]>(this, []);

	readonly pendingFiles: IObservable<readonly AiReviewFile[]> = derived(this, reader =>
		this._tracked.read(reader).map(({ file }) => file).filter(file => file.pending.read(reader)));

	/** Work on one file at a time. */
	private readonly _sequencer = new SequencerByKey<string>();
	/** What is being changed and saved now, or waits for that. */
	private readonly _works = new Set<Promise<unknown>>();
	/** Files with work under way; they stay loaded. */
	private readonly _busy = new ResourceMap<number>();
	private readonly _restored: Promise<void>;
	/** Files kept from the last session that could not be opened yet. */
	private _notRestored: IStoredFile[] = [];
	/** Changes that waited until another program took them out of their file or the file away, such as `git stash` or `git switch`. They wait again when they are back. */
	private _lost: IStoredFile[] = [];
	/** Folders that the AI made for files that wait as new. They go with the last of those files that is rejected. */
	private readonly _madeFolders = new ResourceSet();
	private readonly _movedFiles: MovedFiles;
	private readonly _saveScheduler: RunOnceScheduler;
	private _lastOriginalId = 0;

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
		@INotificationService private readonly _notificationService: INotificationService,
		@ILifecycleService lifecycleService: ILifecycleService,
	) {
		super();
		this._movedFiles = new MovedFiles(this._fileService);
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
		return this._tracked.read(reader).find(({ file }) => isEqual(file.uri, uri) || file.isDeleted && isEqual(file.modified.uri, uri));
	}

	summary(reader?: IReader): IAiReviewFileSummary[] {
		return this.pendingFiles.read(reader).map(file => {
			const hunks = file.hunks.read(reader);
			const isNew = file.isNew.read(reader);
			return {
				uri: file.uri.toJSON(),
				isNew,
				isDeleted: file.isDeleted,
				by: file.by,
				hunks: hunks.length,
				// A new file ends with a line break, not with one more line, and its original has one empty
				// line that nobody removed.
				linesAdded: file.isDeleted ? 0 : hunks.reduce((sum, hunk) => sum + hunk.modified.length, 0) - (hunks.length && isNew && !file.modified.getLineContent(file.modified.getLineCount()) ? 1 : 0),
				linesRemoved: isNew ? 0 : file.isDeleted ? lineCountOf(file.original) : hunks.reduce((sum, hunk) => sum + hunk.original.length, 0),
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

	/** Whether the text has replacement characters in place of bytes that its encoding does not know. Saving would lose those bytes. */
	private async _isWronglyDecoded(file: AiReviewFile): Promise<boolean> {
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
			if (this._filesConfigurationService.isReadonly(uri)) {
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
			const before = this.getFile(uri);
			const deleted = before?.isDeleted ? before.original.getValue() : undefined;
			this._untrack(uri);
			const folders = await this._foldersAround(uri, async folder => !await this._exists(folder));
			await this._textFileService.create([{ resource: uri, value: content }]);
			try {
				const { file } = await this._track(uri, by, deleted === undefined ? newState(reason) : undefined);
				if (deleted !== undefined) {
					// Its deletion waits. What is different from that file waits now.
					file.adoptChange('', deleted, false, by, reason ?? '');
				}
				await file.settled();
				folders.forEach(folder => this._madeFolders.add(folder));
				return { ok: true, startLine: 1, endLine: file.modified.getLineCount() };
			} catch (error) {
				// Nobody would be asked about it.
				await this._delete(uri);
				throw error;
			}
		});
	}

	async adoptChange(uri: URI, before: IAiReviewSnapshot, by: string, reason: string, since?: number): Promise<{ readonly ok: boolean }> {
		await this._restored;
		return this._work(uri, async () => {
			const original = before.original ?? before.text;
			const isNew = original === undefined || before.isNew;
			if (!await this._exists(uri)) {
				this._untrack(uri);
				if (!isNew) {
					const { file } = await this._track(uri, by, { original, isNew: false, isDeleted: true, reasons: [{ startLine: 1, endLine: 1, text: reason }] });
					await file.settled();
				}
				await this._saveNow([]);
				return { ok: true };
			}
			if (this._textFileService.isDirty(uri)) {
				return { ok: false };
			}
			if (this.getFile(uri)?.isDeleted) {
				this._untrack(uri);
			}
			const { file } = await this._track(uri, by);
			// The text of an open file can still be the one from before.
			await this._textFileService.files.resolve(uri, { reload: { async: false } });
			file.adoptChange(before.text ?? '', isNew ? '' : original, isNew, by, reason);
			if (before.isEdited) {
				file.markEdited();
			}
			if (isNew && since !== undefined) {
				// Where the disk does not know when a folder was made, it counts as older.
				const folders = await this._foldersAround(uri, async folder => (await this._fileService.stat(folder)).ctime >= since);
				await file.settled();
				folders.forEach(folder => this._madeFolders.add(folder));
			}
			await this._saveNow([file]);
			return { ok: true };
		});
	}

	/** Something made a deleted file again. What is different from before waits instead of the deletion. */
	private async _reappear(uri: URI): Promise<void> {
		try {
			await this._work(uri, async () => {
				const file = this.getFile(uri);
				if (file?.isDeleted && await this._exists(uri)) {
					const entry = this._stored(file);
					this._untrack(uri);
					await this._load(entry);
				}
			});
		} catch (error) {
			this._logService.warn('[aiReview] could not follow a file that is back', uri.toString(), error);
		}
	}

	// --- going back to an earlier state

	async snapshot(uri: URI): Promise<IAiReviewSnapshot> {
		await this._restored;
		return this._work(uri, async () => {
			const file = this.getFile(uri);
			if (file?.isDeleted) {
				return { text: undefined, original: file.original.getValue(), isNew: false, by: file.by, reasons: file.getReasons() };
			}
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

	async restore(uri: URI, { text, original, isNew, isEdited, by, reasons }: IAiReviewSnapshot): Promise<void> {
		await this._restored;
		await this._work(uri, async () => {
			const exists = await this._exists(uri);
			if (text === undefined) {
				if (exists) {
					const folders = this._madeFoldersOf(uri);
					await this._delete(uri);
					await this._deleteEmpty(folders);
				}
				this._untrack(uri);
				if (original !== undefined) {
					await this._load({ uri: uri.toJSON(), original, isNew: false, isDeleted: true, by, reasons });
				}
				return;
			}
			if (!exists) {
				this._untrack(uri);
				await this._textFileService.create([{ resource: uri, value: text }]);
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

	// --- folders that the AI made

	/** The folders around `uri` that are meant, from the inner to the outer one, up to the first that is not. */
	private async _foldersAround(uri: URI, isMeant: (folder: URI) => Promise<boolean>): Promise<URI[]> {
		const folders: URI[] = [];
		for (let folder = dirname(uri); !isEqual(folder, dirname(folder)) && await isMeant(folder); folder = dirname(folder)) {
			folders.push(folder);
		}
		return folders;
	}

	private _madeFoldersOf(uri: URI): URI[] {
		const folders: URI[] = [];
		for (let folder = dirname(uri); this._madeFolders.has(folder); folder = dirname(folder)) {
			folders.push(folder);
		}
		return folders;
	}

	/** Deletes `folders` up to the first that has something in it. */
	private async _deleteEmpty(folders: readonly URI[]): Promise<void> {
		for (const folder of folders) {
			try {
				if ((await this._fileService.resolve(folder)).children?.length) {
					return;
				}
				// Refuses when something is in it by now.
				await this._fileService.del(folder);
			} catch (error) {
				if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
					this._logService.warn('[aiReview] could not delete an empty folder', folder.toString(), error);
					return;
				}
			}
			this._madeFolders.delete(folder);
		}
	}

	// --- decisions

	async acceptHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping): Promise<boolean> {
		return await this._decide(file.uri, async tracked => {
			// What is accepted must not come back as a lost change when the file is saved.
			this._bringBack(tracked);
			const accepted = linesOf(tracked, [hunk]);
			if (!tracked.acceptHunk(hunk)) {
				return false;
			}
			this._onDidAccept.fire({ uri: tracked.uri, changes: accepted });
			this._untrackDeleted(tracked);
			return true;
		}) ?? false;
	}

	async rejectHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping, onDidReject?: () => void): Promise<boolean> {
		if (file.isNew.get() || file.isDeleted) {
			if (!await this._confirmDeletion([file.uri])) {
				return false;
			}
			await this._rejectFile(file.uri);
			return true;
		}
		return await this._decide(file.uri, tracked => this._keepingSaved(file.uri, () => tracked.rejectHunk(hunk), async done => {
			if (done && onDidReject) {
				tracked.settled().then(onDidReject);
			}
		})) ?? false;
	}

	async acceptFile(uri: URI): Promise<void> {
		await this._decide(uri, async file => {
			this._bringBack(file);
			const accepted = linesOf(file, file.hunks.get());
			file.acceptAll();
			this._onDidAccept.fire({ uri: file.uri, changes: accepted });
			this._untrackDeleted(file);
		});
	}

	/** A deletion that was accepted: there is nothing left to follow. */
	private _untrackDeleted(file: AiReviewFile): void {
		if (file.isDeleted) {
			this._untrack(file.uri);
		}
	}

	async rejectFile(uri: URI): Promise<void> {
		if (await this._confirmDeletion([uri]) && await this._confirmOwnText([uri])) {
			await this._rejectFile(uri);
		}
	}

	/** Asks before files are deleted that the AI created and somebody else changed since. Over SSH they do not go to a trash. */
	private async _confirmDeletion(uris: readonly URI[]): Promise<boolean> {
		const edited = uris.filter(uri => {
			const file = this.getFile(uri);
			return file?.isNew.get() && file.isEdited;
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

	/** Asks before all changes of files are rejected that the user wrote something into. Nobody has to look at them for that, unlike for a single change. */
	private async _confirmOwnText(uris: readonly URI[]): Promise<boolean> {
		const edited = uris.filter(uri => {
			const file = this.getFile(uri);
			return file?.hasOwnText && !file.isNew.get();
		});
		if (!edited.length) {
			return true;
		}
		const { confirmed } = await this._dialogService.confirm({
			type: 'warning',
			message: edited.length === 1
				? localize('rejectOwnText', "You wrote something inside of the AI changes in {0}. Reject them with it?", basename(edited[0]))
				: localize('rejectOwnTexts', "You wrote something inside of the AI changes in these {0} files. Reject them with it?", edited.length),
			detail: edited.length === 1 ? localize('rejectOwnTextDetail', "To keep what you wrote, go through the changes one by one.") : `${getFileNamesMessage(edited)}\n${localize('rejectOwnTextDetail', "To keep what you wrote, go through the changes one by one.")}`,
			primaryButton: localize({ key: 'rejectButton', comment: ['&& denotes a mnemonic'] }, "&&Reject"),
		});
		return confirmed;
	}

	private async _rejectFile(uri: URI): Promise<void> {
		await this._decide(uri, async file => {
			await file.settled();
			if (file.isDeleted) {
				const text = file.original.getValue();
				try {
					if (await this._exists(uri)) {
						// It is there again, and `_reappear` comes next.
						return;
					}
					await this._textFileService.create([{ resource: uri, value: text }]);
				} catch (error) {
					this._notificationService.error(localize('notCreatedAgain', "Could not bring {0} back: {1}", basename(uri), toErrorMessage(error)));
					return;
				}
				this._untrack(uri);
			} else if (file.isNew.get()) {
				const folders = this._madeFoldersOf(uri);
				try {
					await this._delete(uri);
				} catch (error) {
					// For example in a folder without write permission. It goes on waiting.
					this._notificationService.error(localize('notDeleted', "Could not reject {0}, because it could not be deleted: {1}", basename(uri), toErrorMessage(error)));
					return;
				}
				this._untrack(uri);
				await this._deleteEmpty(folders);
			} else {
				await this._keepingSaved(uri, () => file.rejectAll());
			}
		});
	}

	async acceptAll(isMeant: (uri: URI) => boolean = () => true): Promise<void> {
		await Promise.all(this.pendingFiles.get().map(({ uri }) => uri).filter(isMeant).map(uri => this.acceptFile(uri)));
	}

	async rejectAll(isMeant: (uri: URI) => boolean = () => true): Promise<void> {
		const uris = this.pendingFiles.get().map(({ uri }) => uri).filter(isMeant);
		if (await this._confirmDeletion(uris) && await this._confirmOwnText(uris)) {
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
		const wasDirty = this._textFileService.isDirty(uri);
		const result = change();
		await beforeSave?.(result);
		await this._saveUnless(wasDirty, uri);
		return result;
	}

	private async _saveUnless(wasDirty: boolean, uri: URI): Promise<void> {
		if (!wasDirty && this._textFileService.isDirty(uri)) {
			try {
				await this._textFileService.save(uri, { reason: SaveReason.AUTO, skipSaveParticipants: true });
			} catch (error) {
				// It stays unsaved, and the editor shows that.
				this._logService.warn('[aiReview] could not save', uri.toString(), error);
			}
		}
	}

	/** A rejection is saved, so taking it back is saved as well, again only if nothing else was unsaved. */
	private async _saveStep(tracked: TrackedFile, { versionId, from, to }: IRejectionStep): Promise<void> {
		const { file } = tracked;
		// With several of them in a row, the file can still be unsaved from the one before.
		if (this._find(file.uri) !== tracked || tracked.unsavedSince !== versionId && tracked.steppedTo !== from) {
			return;
		}
		tracked.steppedTo = to;
		await this._saveNow([file]);
		if (this._find(file.uri) === tracked && file.modified.getAlternativeVersionId() === to) {
			await this._saveUnless(false, file.uri);
		}
	}

	// --- which files are followed

	private _work<T>(uri: URI, task: () => Promise<T>): Promise<T> {
		const work = this._sequencer.queue(uri.toString(), async () => {
			this._busy.set(uri, (this._busy.get(uri) ?? 0) + 1);
			try {
				return await task();
			} finally {
				this._busy.delete(uri);
				this._releaseDecided(uri);
			}
		});
		this._works.add(work);
		const done = () => this._works.delete(work);
		work.then(done, done);
		return work;
	}

	private async _track(uri: URI, by: string, from?: IPendingState): Promise<TrackedFile> {
		if (from?.isDeleted && !await this._exists(uri)) {
			return this._trackDeleted(uri, by, from);
		}
		const reference = await this._textModelService.createModelReference(uri);
		const existing = this._find(uri);
		if (existing) {
			existing.hold(reference);
			return existing;
		}
		// What waited in the last session and could not be opened at the start goes on waiting.
		const waiting = this._notRestored.find(entry => isEqual(URI.revive(entry.uri), uri));
		if (waiting) {
			this._notRestored = this._notRestored.filter(entry => entry !== waiting);
			from ??= waiting;
		}

		const modified = reference.object.textEditorModel;
		const originalUri = this._newTextUri(uri);
		const original = this._modelService.createModel(from?.original ?? modified.getValue(), this._languageService.createById(modified.getLanguageId()), originalUri);
		const file = this._instantiationService.createInstance(AiReviewFile, original, modified, from?.isNew ?? false, by, undefined);
		if (from?.isEdited) {
			file.markEdited();
		}
		if (from?.hasOwnText) {
			file.markOwnText();
		}
		const listener = file.onDidLose(({ reviewed, reasons }) => {
			this._remember({ uri: uri.toJSON(), original: reviewed.original, edit: reviewed.edit.toJson(), isNew: reviewed.isNew, by: file.by, reasons });
			// They can be back already.
			this._comeBack(uri);
		});
		if (from?.edit) {
			const edit = StringEdit.fromJson(from.edit);
			const waiting = withEol({ text: edit.apply(from.original), original: from.original, edit, isNew: from.isNew }, modified.getEOL());
			if (original.getValue() === waiting.original) {
				file.takeOver(waiting.edit, from.reasons);
			}
			// In a text that changed since, their lines can be other ones: `takeOver` finds those.
			if (from.reasons && waiting.text === modified.getValue()) {
				file.setReasons(from.reasons);
			}
		} else if (from?.reasons) {
			file.setReasons(from.reasons);
		}
		const tracked = new TrackedFile(file, reference);
		tracked.keep(listener);
		tracked.keep(this._textFileService.files.onDidChangeDirty(model => {
			if (isEqual(model.resource, uri) && model.isDirty()) {
				tracked.unsavedSince = modified.getVersionId();
			}
		}));
		tracked.keep(file.onDidStepOverRejection(step => this._work(uri, () => this._saveStep(tracked, step))));
		tracked.keep(modified.onDidChangeLanguage(() => original.setLanguage(modified.getLanguageId())));
		// Editors ask for the original by its address; without a reference of ours the first of them to close takes it away.
		this._textModelService.createModelReference(originalUri).then(reference => tracked.keep(reference), () => { /* The file is not followed any more. */ });
		tracked.keep(modified.onWillDispose(() => this._untrack(uri)));
		tracked.keep(autorun(reader => {
			const pending = file.pending.read(reader);
			if (!pending) {
				this._releaseDecided(uri);
			} else if (!tracked.isHeld) {
				// Undo brought a change back.
				this._holdAgain(tracked);
			}
		}));
		this._tracked.set([...this._tracked.get(), tracked], undefined);
		return tracked;
	}

	/** An address for a text that is not the one of the file `uri`. */
	private _newTextUri(uri: URI): URI {
		return uri.with({ scheme: aiReviewOriginalScheme, authority: '', query: String(++this._lastOriginalId), fragment: '' });
	}

	/** Follows a file that is not there any more. The model services know it by the address of its empty text. */
	private async _trackDeleted(uri: URI, by: string, { original: text, reasons }: IPendingState): Promise<TrackedFile> {
		const language = this._languageService.createByFilepathOrFirstLine(uri, text.split('\n', 1)[0]);
		const original = this._modelService.createModel(text, language, this._newTextUri(uri));
		const modified = this._modelService.createModel('', language, this._newTextUri(uri));
		// An empty text has the line breaks of the system, and the original takes over those: the file would come back with other ones.
		modified.setEOL(original.getEndOfLineSequence());
		const file = this._instantiationService.createInstance(AiReviewFile, original, modified, false, by, uri);
		if (reasons) {
			file.setReasons(reasons);
		}
		const [reference, originalReference] = await Promise.all([modified.uri, original.uri].map(uri => this._textModelService.createModelReference(uri)));
		const tracked = new TrackedFile(file, reference);
		tracked.keep(originalReference);
		tracked.keep(toDisposable(() => disposeWhenClosed(modified)));
		this._untrack(uri);
		this._tracked.set([...this._tracked.get(), tracked], undefined);
		return tracked;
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
		if (tracked && !this._busy.has(uri) && !tracked.file.pending.get()) {
			tracked.release();
		}
	}

	private _untrack(uri: URI): void {
		const tracked = this._find(uri);
		if (tracked) {
			this._tracked.set(this._tracked.get().filter(other => other !== tracked), undefined);
			tracked.dispose();
		}
	}

	private async _onDidRunFileOperation(event: WorkingCopyFileEvent): Promise<void> {
		if (event.operation === FileOperation.DELETE) {
			for (const { target } of event.files) {
				for (const { file } of this._tracked.get().filter(({ file }) => !file.isDeleted && isEqualOrParent(file.uri, target))) {
					// The user can undo it in the Explorer. What the review deletes itself is decided.
					if (file.pending.get() && !this._busy.has(file.uri)) {
						this._remember(this._stored(file));
					}
					this._untrack(file.uri);
				}
			}
		} else if (event.operation === FileOperation.MOVE) {
			for (const { source, target } of event.files) {
				if (!source) {
					continue;
				}
				for (const folder of [...this._madeFolders].filter(folder => isEqualOrParent(folder, source))) {
					this._madeFolders.delete(folder);
					this._madeFolders.add(isEqual(folder, source) ? target : joinPath(target, relativePath(source, folder)!));
				}
				const files = this._tracked.get().map(({ file }) => file).filter(file => isEqualOrParent(file.uri, source));
				const stored = files.filter(file => file.pending.get()).map(file => this._stored(file));
				files.forEach(file => this._untrack(file.uri));
				// A file that was there is replaced: what waited in it, also as a whole, is gone.
				for (const { file } of this._tracked.get().filter(tracked => isEqualOrParent(tracked.file.uri, target))) {
					this._untrack(file.uri);
				}
				for (const entry of stored) {
					const uri = URI.revive(entry.uri);
					const moved = isEqual(uri, source) ? target : joinPath(target, relativePath(source, uri)!);
					await this._work(moved, async () => {
						// It can be followed again since, to look for lost changes.
						this._untrack(moved);
						await this._load({ ...entry, uri: moved });
					});
				}
			}
		}
	}

	private _onDidFilesChange(event: FileChangesEvent): void {
		if (this.pendingFiles.get().length) {
			this._movedFiles.note(event);
		}
		for (const uri of this._lostFiles()) {
			if (event.contains(uri, FileChangeType.UPDATED, FileChangeType.ADDED) || event.rawAdded.some(added => isEqualOrParent(uri, added))) {
				this._comeBack(uri);
			}
		}
		for (const { file } of this._tracked.get()) {
			if (file.isDeleted) {
				if (event.contains(file.uri, FileChangeType.UPDATED, FileChangeType.ADDED) || event.rawAdded.some(added => isEqualOrParent(file.uri, added))) {
					this._reappear(file.uri);
				}
			} else if (event.contains(file.uri, FileChangeType.DELETED)) {
				this._forgetWhenGone(file);
			}
		}
	}

	/** Some tools replace a file by deleting and creating it, so a deleted file gets a moment to come back. */
	private async _forgetWhenGone(file: AiReviewFile): Promise<void> {
		await timeout(1000);
		if (this.getFile(file.uri) !== file || await this._exists(file.uri).catch(() => true) || this.getFile(file.uri) !== file) {
			return;
		}
		const entry = file.pending.get() ? this._stored(file) : undefined;
		const target = entry && await this._findMoved(file.uri, file.modified.getValue());
		if (this.getFile(file.uri) !== file) {
			return;
		}
		this._untrack(file.uri);
		if (target) {
			await this._load({ ...entry!, uri: target.toJSON() });
		} else if (entry) {
			this._remember(entry);
			this._comeBack(file.uri);
		}
	}

	/** Where another program moved the file `uri` with `text`. */
	private _findMoved(uri: URI, text: string): Promise<URI | undefined> {
		return this._movedFiles.find(uri, async (candidate, size) =>
			size >= text.length && size <= 4 * text.length + 4 && !this.getFile(candidate)?.pending.get()
			&& normalizeEol((await this._textFileService.read(candidate)).value) === normalizeEol(text));
	}

	// --- changes that other programs take away and bring back

	private _lostFiles(): URI[] {
		return distinct(this._lost.map(({ uri }) => URI.revive(uri)), uri => uri.toString());
	}

	private _remember(entry: IStoredFile): void {
		const isSame = (other: IStoredFile) => isEqual(URI.revive(other.uri), URI.revive(entry.uri)) && other.original === entry.original && JSON.stringify(other.edit) === JSON.stringify(entry.edit);
		this._lost = [...this._lost.filter(other => !isSame(other)), entry].slice(-maxLost);
		this._saveScheduler.schedule();
	}

	private _lostOf(uri: URI): IStoredFile[] {
		return this._lost.filter(entry => isEqual(URI.revive(entry.uri), uri));
	}

	/** Makes the lost changes that are in the text of `file` again wait for review. Those that the AI made again wait already. */
	private _bringBack(file: AiReviewFile): void {
		for (const entry of this._lostOf(file.uri).reverse()) {
			const edit = StringEdit.fromJson(entry.edit!);
			const before = { reviewed: { text: edit.apply(entry.original), original: entry.original, edit, isNew: entry.isNew }, reasons: entry.reasons ?? [] };
			const wasPending = file.pending.get();
			const rest = file.bringBack(before);
			if (rest?.reviewed === before.reviewed) {
				continue;
			}
			if (!wasPending) {
				file.by = entry.by;
			}
			if (entry.isEdited) {
				file.markEdited();
			}
			this._lost = this._lost.flatMap(other => other !== entry ? [other] : rest ? [{ ...entry, original: rest.reviewed.original, edit: rest.reviewed.edit.toJson() }] : []);
			this._saveScheduler.schedule();
		}
	}

	/** Makes the lost changes that are in the file `uri` again wait for review. */
	private async _comeBack(uri: URI): Promise<void> {
		try {
			await this._work(uri, async () => {
				const lost = this._lostOf(uri);
				if (!lost.length || !await this._exists(uri)) {
					return;
				}
				const { file } = await this._track(uri, lost[lost.length - 1].by);
				// The text of an open file can still be the one from before. One with unsaved changes stays as it is.
				await this._textFileService.files.resolve(uri, { reload: { async: false } });
				this._bringBack(file);
				await file.settled();
			});
		} catch (error) {
			this._logService.warn('[aiReview] could not look for changes that are back', uri.toString(), error);
		}
	}

	// --- between sessions

	private _stored(file: AiReviewFile): IStoredFile {
		return { uri: file.uri.toJSON(), original: file.original.getValue(), isNew: file.isNew.get(), isEdited: file.isEdited, ...(file.hasOwnText ? { hasOwnText: true } : {}), by: file.by, reasons: file.getReasons(), ...(file.isDeleted ? { isDeleted: true } : { edit: file.edit.toJson() }) };
	}

	/** Follows what `_stored` returned. Until its changes are known the file would count as decided, and be let go. */
	private async _load(entry: IStoredFile): Promise<void> {
		const { file } = await this._track(URI.revive(entry.uri), entry.by, entry);
		await file.settled();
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
		const created = [...files, ...this._lost].filter(({ isNew }) => isNew).map(({ uri }) => URI.revive(uri));
		const folders = [...this._madeFolders].filter(folder => created.some(uri => isEqualOrParent(uri, folder)));
		if (folders.length) {
			this._storageService.store(foldersKey, JSON.stringify(folders), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		} else {
			this._storageService.remove(foldersKey, StorageScope.WORKSPACE);
		}
		this._madeFolders.clear();
		folders.forEach(folder => this._madeFolders.add(folder));
		if (this._lost.length) {
			this._storageService.store(lostKey, JSON.stringify(this._lost), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		} else {
			this._storageService.remove(lostKey, StorageScope.WORKSPACE);
		}
	}

	private async _restore(): Promise<void> {
		const lost = this._storageService.getObject<IStoredFile[]>(lostKey, StorageScope.WORKSPACE);
		this._lost = Array.isArray(lost) ? lost : [];
		const folders = this._storageService.getObject<UriComponents[]>(foldersKey, StorageScope.WORKSPACE);
		for (const folder of Array.isArray(folders) ? folders : []) {
			this._madeFolders.add(URI.revive(folder));
		}
		await this._restoreFiles();
		// Without waiting for them: they can be many, and most are not back.
		Promise.all(this._lostFiles().map(uri => this._comeBack(uri)));
	}

	private async _restoreFiles(): Promise<void> {
		const all = this._storageService.getObject<IStoredFile[]>(storageKey, StorageScope.WORKSPACE);
		if (!Array.isArray(all)) {
			return;
		}
		// Until December 2026 the AI edited notebooks, and an entry was about one cell. Those changes stay as they are.
		const stored = all.filter(({ uri }) => !URI.revive(uri).path.toLowerCase().endsWith('.ipynb'));
		this._notRestored = stored.slice();
		await Promise.all(stored.map(async entry => {
			const uri = URI.revive(entry.uri);
			try {
				await this._load(entry);
				this._releaseDecided(uri);
			} catch (error) {
				if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
					this._logService.warn('[aiReview] could not restore', uri.toString(), error);
					return; // Kept for the next session.
				}
				if (entry.edit) {
					this._remember(entry);
				}
			}
			this._notRestored = this._notRestored.filter(other => other !== entry);
			this._saveScheduler.schedule();
		}));
		// They are ready in any order; the user goes through them in the order of the edits.
		const order = (tracked: TrackedFile) => {
			const index = stored.findIndex(entry => isEqual(URI.revive(entry.uri), tracked.file.uri));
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

/** How many lines a text has. The line break at its end does not start another one. */
function lineCountOf(model: ITextModel): number {
	const count = model.getLineCount();
	return model.getLineContent(count) ? count : count - 1;
}

/** What waits in a file that the AI just made. */
function newState(reason: string | undefined): IPendingState {
	return { original: '', isNew: true, ...(reason ? { reasons: [{ startLine: 1, endLine: Number.MAX_SAFE_INTEGER, text: reason }] } : {}) };
}
