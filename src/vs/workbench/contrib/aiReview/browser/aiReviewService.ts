/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler, SequencerByKey, timeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable, DisposableStore, IDisposable, IReference, toDisposable } from '../../../../base/common/lifecycle.js';
import { ResourceMap } from '../../../../base/common/map.js';
import { autorun, derived, IObservable, IReader, observableValue } from '../../../../base/common/observable.js';
import { isEqual, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IResolvedTextEditorModel, ITextModelContentProvider, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { FileChangesEvent, FileChangeType, FileOperation, FileOperationResult, FileSystemProviderCapabilities, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget, WillSaveStateReason } from '../../../../platform/storage/common/storage.js';
import { SaveReason } from '../../../common/editor.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IWorkingCopyFileService, WorkingCopyFileEvent } from '../../../services/workingCopy/common/workingCopyFileService.js';
import { AiReviewEditResult, aiReviewOriginalScheme, IAiReviewEdit, IAiReviewFile, IAiReviewFileSummary, IAiReviewService, IAiReviewSnapshot } from '../common/aiReview.js';
import { AiReviewFile } from './aiReviewFile.js';

const storageKey = 'aiReview.pending';

/** A file with undecided changes as it is kept between sessions. The changed text is in the file itself. */
interface IStoredFile {
	readonly uri: UriComponents;
	readonly original: string;
	readonly isNew: boolean;
	readonly by: string;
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

export class AiReviewService extends Disposable implements IAiReviewService, ITextModelContentProvider {

	declare readonly _serviceBrand: undefined;

	private readonly _stores = new Map<TrackedFile, IDisposable>();
	private readonly _tracked = observableValue<readonly TrackedFile[]>(this, []);

	readonly pendingFiles: IObservable<readonly IAiReviewFile[]> = derived(this, reader =>
		this._tracked.read(reader).map(tracked => tracked.file).filter(file => file.pending.read(reader)));

	/** Work on one file at a time. */
	private readonly _sequencer = new SequencerByKey<string>();
	/** Files with work under way; they stay loaded. */
	private readonly _busy = new ResourceMap<number>();
	private readonly _restored: Promise<void>;
	/** Files kept from the last session that could not be opened yet. */
	private _notRestored: IStoredFile[] = [];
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
	) {
		super();
		this._register(this._textModelService.registerTextModelContentProvider(aiReviewOriginalScheme, this));
		this._register(this._workingCopyFileService.onDidRunWorkingCopyFileOperation(event => event.waitUntil(this._onDidRunFileOperation(event))));
		this._register(this._fileService.onDidFilesChange(event => this._onDidFilesChange(event)));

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
		return this._tracked.read(reader).find(tracked => isEqual(tracked.file.uri, uri));
	}

	summary(reader?: IReader): IAiReviewFileSummary[] {
		return this.pendingFiles.read(reader).map(file => {
			const hunks = file.hunks.read(reader);
			return {
				uri: file.uri.toJSON(),
				isNew: file.isNew.read(reader),
				by: file.by,
				hunks: hunks.length,
				// A new file ends with a line break, not with one more line, and its original has one empty
				// line that nobody removed.
				linesAdded: hunks.reduce((sum, hunk) => sum + hunk.modified.length, 0) - (hunks.length && file.isNew.read(reader) && !file.modified.getLineContent(file.modified.getLineCount()) ? 1 : 0),
				linesRemoved: file.isNew.read(reader) ? 0 : hunks.reduce((sum, hunk) => sum + hunk.original.length, 0),
			};
		});
	}

	// --- changes by the AI

	async applyEdit(uri: URI, edit: IAiReviewEdit): Promise<AiReviewEditResult> {
		await this._restored;
		return this._work(uri, async () => {
			const readonly = this._filesConfigurationService.isReadonly(uri);
			if (readonly) {
				return { ok: false, message: 'The file is read-only.' };
			}
			const { file } = await this._track(uri, edit.by);
			if (normalizeEol(file.modified.getValueInRange(edit.range)) !== normalizeEol(edit.oldText)) {
				return { ok: false, message: 'The file changed meanwhile. Read it again.' };
			}
			if (normalizeEol(edit.oldText) === normalizeEol(edit.newText)) {
				return { ok: false, message: 'The replacement is the same as the text it replaces.' };
			}
			const range = await this._keepingSaved(uri, () => file.applyAiEdit(edit.range, edit.newText, edit.by));
			await file.settled();
			return { ok: true, startLine: range.startLineNumber, endLine: range.endLineNumber };
		});
	}

	async createFile(uri: URI, content: string, by: string): Promise<AiReviewEditResult> {
		await this._restored;
		return this._work(uri, async () => {
			if (await this._fileService.exists(uri)) {
				return { ok: false, message: 'The file exists.' };
			}
			this._untrack(uri);
			await this._workingCopyFileService.create([{ resource: uri, contents: VSBuffer.fromString(content) }], CancellationToken.None);
			const { file } = await this._track(uri, by, { original: '', isNew: true });
			await file.settled();
			return { ok: true, startLine: 1, endLine: file.modified.getLineCount() };
		});
	}

	// --- going back to an earlier state

	async snapshot(uri: URI): Promise<IAiReviewSnapshot> {
		await this._restored;
		return this._work(uri, async () => {
			const file = this.getFile(uri);
			if (file?.pending.get()) {
				return { text: file.modified.getValue(), original: file.original.getValue(), isNew: file.isNew.get(), by: file.by };
			}
			if (!await this._fileService.exists(uri)) {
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

	async restore(uri: URI, { text, original, isNew, by }: IAiReviewSnapshot): Promise<void> {
		await this._restored;
		await this._work(uri, async () => {
			const exists = await this._fileService.exists(uri);
			if (text === undefined) {
				if (exists) {
					await this._delete(uri);
				}
				this._untrack(uri);
				return;
			}
			if (!exists) {
				this._untrack(uri);
				await this._workingCopyFileService.create([{ resource: uri, contents: VSBuffer.fromString(text) }], CancellationToken.None);
			}
			const { file } = await this._track(uri, by);
			await this._keepingSaved(uri, () => file.restore(text, original ?? text, isNew));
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
		return await this._decide(file.uri, async tracked => tracked.acceptHunk(hunk)) ?? false;
	}

	async rejectHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping): Promise<boolean> {
		if (file.isNew.get()) {
			await this.rejectFile(file.uri);
			return true;
		}
		return await this._decide(file.uri, tracked => this._keepingSaved(file.uri, () => tracked.rejectHunk(hunk))) ?? false;
	}

	async acceptFile(uri: URI): Promise<void> {
		await this._decide(uri, async file => file.acceptAll());
	}

	async rejectFile(uri: URI): Promise<void> {
		await this._decide(uri, async file => {
			if (file.isNew.get()) {
				await this._delete(uri);
				this._untrack(uri);
				return;
			}
			await file.settled();
			await this._keepingSaved(uri, () => file.rejectAll());
		});
	}

	async acceptAll(): Promise<void> {
		await Promise.all(this.pendingFiles.get().map(file => this.acceptFile(file.uri)));
	}

	async rejectAll(): Promise<void> {
		await Promise.all(this.pendingFiles.get().map(file => this.rejectFile(file.uri)));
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
	 * unsaved changes stays unsaved: when to save those is up to the user.
	 */
	private async _keepingSaved<T>(uri: URI, change: () => T): Promise<T> {
		const wasDirty = this._textFileService.isDirty(uri);
		const result = change();
		if (!wasDirty && this._textFileService.isDirty(uri)) {
			try {
				await this._textFileService.save(uri, { reason: SaveReason.AUTO, skipSaveParticipants: true });
			} catch (error) {
				// It stays unsaved, and the editor shows that.
				this._logService.warn('[aiReview] could not save', uri.toString(), error);
			}
		}
		return result;
	}

	// --- which files are followed

	private _work<T>(uri: URI, task: () => Promise<T>): Promise<T> {
		return this._sequencer.queue(uri.toString(), async () => {
			this._busy.set(uri, (this._busy.get(uri) ?? 0) + 1);
			try {
				return await task();
			} finally {
				this._busy.delete(uri);
				this._releaseDecided(uri);
			}
		});
	}

	private async _track(uri: URI, by: string, from?: { original: string; isNew: boolean }): Promise<TrackedFile> {
		const reference = await this._textModelService.createModelReference(uri);
		const existing = this._find(uri);
		if (existing) {
			existing.hold(reference);
			return existing;
		}

		const store = new DisposableStore();
		const modified = reference.object.textEditorModel;
		const originalUri = uri.with({ scheme: aiReviewOriginalScheme, authority: '', query: String(++this._lastOriginalId), fragment: '' });
		const original = this._modelService.createModel(from?.original ?? modified.getValue(), this._languageService.createById(modified.getLanguageId()), originalUri);
		store.add(toDisposable(() => disposeWhenClosed(original)));
		const file = this._instantiationService.createInstance(AiReviewFile, original, modified, from?.isNew ?? false, by);
		const tracked = new TrackedFile(file, reference);
		store.add(tracked);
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
		if (tracked && !this._busy.has(uri) && !tracked.file.pending.get()) {
			tracked.release();
		}
	}

	private _untrack(uri: URI): void {
		const tracked = this._find(uri);
		if (tracked) {
			this._tracked.set(this._tracked.get().filter(other => other !== tracked), undefined);
			const store = this._stores.get(tracked);
			this._stores.delete(tracked);
			store?.dispose();
		}
	}

	private async _onDidRunFileOperation(event: WorkingCopyFileEvent): Promise<void> {
		if (event.operation === FileOperation.DELETE) {
			for (const { target } of event.files) {
				for (const { file } of this._tracked.get().filter(tracked => isEqualOrParent(tracked.file.uri, target))) {
					this._untrack(file.uri);
				}
			}
		} else if (event.operation === FileOperation.MOVE) {
			for (const { source, target } of event.files) {
				if (!source) {
					continue;
				}
				for (const { file } of this._tracked.get().filter(tracked => isEqualOrParent(tracked.file.uri, source))) {
					const from = file.pending.get() ? { original: file.original.getValue(), isNew: file.isNew.get() } : undefined;
					const moved = isEqual(file.uri, source) ? target : joinPath(target, relativePath(source, file.uri)!);
					this._untrack(file.uri);
					if (from) {
						await this._track(moved, file.by, from);
					}
				}
			}
		}
	}

	private _onDidFilesChange(event: FileChangesEvent): void {
		for (const { file } of this._tracked.get()) {
			if (event.contains(file.uri, FileChangeType.DELETED)) {
				this._forgetWhenGone(file);
			}
		}
	}

	/** Some tools replace a file by deleting and creating it, so a deleted file gets a moment to come back. */
	private async _forgetWhenGone(file: AiReviewFile): Promise<void> {
		await timeout(1000);
		if (this.getFile(file.uri) === file && !(await this._fileService.exists(file.uri)) && this.getFile(file.uri) === file) {
			this._untrack(file.uri);
		}
	}

	// --- between sessions

	private _save(): void {
		this._saveScheduler.cancel();
		const files: IStoredFile[] = this.pendingFiles.get().map(file => ({
			uri: file.uri.toJSON(),
			original: file.original.getValue(),
			isNew: file.isNew.get(),
			by: file.by,
		}));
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
				const { file } = await this._track(uri, entry.by, entry);
				await file.settled();
				this._releaseDecided(uri);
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

function normalizeEol(text: string): string {
	return text.replace(/\r\n/g, '\n');
}
