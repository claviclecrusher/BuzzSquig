/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { RunOnceScheduler, ThrottledDelayer } from '../../../../base/common/async.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, IDisposable, IReference, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { ResourceMap } from '../../../../base/common/map.js';
import { autorun } from '../../../../base/common/observable.js';
import { isEqual, isEqualOrParent, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { LineRange } from '../../../../editor/common/core/ranges/lineRange.js';
import { Range } from '../../../../editor/common/core/range.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IEditorWorkerService } from '../../../../editor/common/services/editorWorker.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IAiReviewFile, IAiReviewService } from '../../aiReview/common/aiReview.js';
import { IQuickDiffService } from '../../scm/common/quickDiff.js';
import { ISCMRepository, ISCMResource, ISCMService } from '../../scm/common/scm.js';
import { ILineChange, isStillUncommitted, ownChanges } from '../common/coreMarks.js';
import { ICoreAcceptedService, ICoreMarksService, ICoreSymbolMapService, IPlacedMark } from '../common/coreView.js';
import { ISymbolEntry } from '../common/symbolMap.js';
import { CoreChanges } from './coreChanges.js';

/** Files with uncommitted changes beyond this number are not looked at. */
const maxUncommittedFiles = 200;
/** Lines shown around a change. */
const context = 1;

const trackingDecoration = ModelDecorationOptions.register({ description: 'core-view-tracking', stickiness: TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges });

/** A piece of code that the structure view or the algorithm view shows. */
export interface ICoreRegion {
	readonly id: string;
	readonly uri: URI;
	/** The class it is in, or the address of the file. */
	readonly nodeId: string;
	readonly model: ITextModel;
	readonly startLine: number;
	readonly endLine: number;
	/** The class, method or function around its first line. */
	readonly symbol: ISymbolEntry | undefined;
	readonly marks: readonly IPlacedMark[];
	/** AI changes that wait for review. */
	readonly hunks: readonly DetailedLineRangeMapping[];
	/** Uncommitted changes of the user. */
	readonly own: readonly DetailedLineRangeMapping[];
	/** What `own` is compared with. */
	readonly committed: ITextModel | undefined;
	readonly isNewFile: boolean;
}

/** Something to show without its code. */
export interface ICoreNote {
	readonly uri: URI;
	readonly nodeId: string;
	/** Changes in cells of a notebook, which are reviewed there. */
	readonly cells?: number;
	/** A mark whose code is not there any more. */
	readonly lost?: IPlacedMark;
}

interface IPart {
	readonly nodeId: string;
	/** Of code that is removed. Otherwise it is the one at `anchor`. */
	readonly symbol?: ISymbolEntry;
	start: number;
	end: number;
	readonly anchor: number;
	readonly marks: IPlacedMark[];
	readonly hunks: DetailedLineRangeMapping[];
	readonly own: DetailedLineRangeMapping[];
}

/** Collects the marked and changed code of the project. */
export class CoreRegions extends Disposable {

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	private _regions: readonly ICoreRegion[] = [];
	get regions(): readonly ICoreRegion[] { return this._regions; }
	private _notes: readonly ICoreNote[] = [];
	get notes(): readonly ICoreNote[] { return this._notes; }
	private _notShown = 0;
	/** How many files with uncommitted changes are left out because there are too many. */
	get notShown(): number { return this._notShown; }

	private readonly _files = this._register(new DisposableMap<string, CoreFile>());
	private readonly _repositories = this._register(new DisposableMap<ISCMRepository>());
	private readonly _updateFiles = this._register(new RunOnceScheduler(() => this._doUpdateFiles(), 50));
	private readonly _updateRegions = this._register(new RunOnceScheduler(() => this._doUpdateRegions(), 0));
	/** A region that stays while the user types in it, also when nothing in it is different any more. */
	private readonly _held = this._register(new MutableDisposable<IDisposable & { readonly region: ICoreRegion; readonly decoration: string }>());

	constructor(
		/** Only marks and AI changes, by file: without the uncommitted changes of the user and without the classes. */
		private readonly _isForReview: boolean,
		/** Knows the classes that are removed, which have a block of their own. */
		private readonly _changes: CoreChanges | undefined,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@ICoreMarksService private readonly _marksService: ICoreMarksService,
		@ICoreSymbolMapService private readonly _symbolMapService: ICoreSymbolMapService,
		@ICoreAcceptedService acceptedService: ICoreAcceptedService,
		@ISCMService private readonly _scmService: ISCMService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
		this._register(autorun(reader => {
			this._marksService.marks.read(reader);
			this._symbolMapService.files.read(reader);
			this._changes?.structure.read(reader);
			for (const file of this._reviewService.pendingFiles.read(reader)) {
				file.hunks.read(reader);
			}
			this._updateFiles.schedule();
			this._updateRegions.schedule();
		}));
		this._register(acceptedService.onDidChange(() => this._updateRegions.schedule()));
		const add = (repository: ISCMRepository) => this._repositories.set(repository, repository.provider.onDidChangeResources(() => this._updateFiles.schedule()));
		for (const repository of this._scmService.repositories) {
			add(repository);
		}
		this._register(this._scmService.onDidAddRepository(repository => {
			add(repository);
			this._updateFiles.schedule();
		}));
		this._register(this._scmService.onDidRemoveRepository(repository => {
			this._repositories.deleteAndDispose(repository);
			this._updateFiles.schedule();
		}));
	}

	/** Lets `region` stay until `release`. */
	hold(region: ICoreRegion): void {
		if (this._held.value?.region.id === region.id || region.model.isDisposed()) {
			return;
		}
		const { model } = region;
		const [decoration] = model.deltaDecorations([], [{ range: new Range(region.startLine, 1, region.endLine, model.getLineMaxColumn(Math.min(region.endLine, model.getLineCount()))), options: trackingDecoration }]);
		this._held.value = {
			region,
			decoration,
			dispose: () => {
				if (!model.isDisposed()) {
					model.deltaDecorations([decoration], []);
				}
			},
		};
	}

	release(): void {
		if (this._held.value) {
			this._held.clear();
			this._updateRegions.schedule();
		}
	}

	// --- the files

	private _uncommitted(): URI[] {
		const found = new ResourceMap<URI>();
		if (this._isForReview) {
			return [];
		}
		const known = this._symbolMapService.files.get();
		for (const repository of this._scmService.repositories) {
			for (const group of repository.provider.groups) {
				for (const resource of group.resources) {
					const { sourceUri } = resource;
					// Only code: the map lists the files that have any.
					if (known.has(sourceUri.toString()) && !this._isOwnFolder(sourceUri) && !isUntracked(resource)) {
						found.set(sourceUri, sourceUri);
					}
				}
			}
		}
		return [...found.values()];
	}

	private _isOwnFolder(uri: URI): boolean {
		const folder = this._workspaceService.getWorkspaceFolder(uri);
		return !!folder && isEqualOrParent(uri, joinPath(folder.uri, '.nazar'));
	}

	private _doUpdateFiles(): void {
		const uncommitted = this._uncommitted();
		this._notShown = Math.max(0, uncommitted.length - maxUncommittedFiles);
		const changed = new Set(uncommitted.slice(0, maxUncommittedFiles).map(uri => uri.toString()));
		const wanted = new Map<string, URI>();
		for (const uri of [
			...this._marksService.marks.get().filter(mark => !mark.isLost).map(mark => mark.uri),
			...this._reviewService.pendingFiles.get().filter(file => isEqual(file.uri, file.resource)).map(file => file.uri),
			...uncommitted.slice(0, maxUncommittedFiles),
		]) {
			wanted.set(uri.toString(), uri);
		}
		for (const key of [...this._files.keys()]) {
			if (!wanted.has(key)) {
				this._files.deleteAndDispose(key);
			}
		}
		for (const [key, uri] of wanted) {
			let file = this._files.get(key);
			if (!file) {
				file = this._instantiationService.createInstance(CoreFile, uri, () => this._updateRegions.schedule());
				this._files.set(key, file);
			}
			file.setUncommitted(changed.has(key));
		}
		this._updateRegions.schedule();
	}

	// --- the regions

	private _doUpdateRegions(): void {
		const regions: ICoreRegion[] = [];
		const notes: ICoreNote[] = [];
		const map = this._symbolMapService.files.get();
		const marks = this._marksService.marks.get();
		for (const [key, file] of this._files) {
			if (file.model && !file.model.isDisposed()) {
				file.setSymbols(map.get(key));
				const review = this._reviewService.getFile(file.uri);
				regions.push(...this._regionsOf(file, file.model, marks.filter(mark => !mark.isLost && mark.uri.toString() === key), review?.pending.get() ? review : undefined));
			}
		}
		for (const lost of marks.filter(mark => mark.isLost)) {
			notes.push({ uri: lost.uri, nodeId: lost.uri.toString(), lost });
		}
		const cells = new ResourceMap<number>();
		for (const file of this._reviewService.pendingFiles.get()) {
			if (!isEqual(file.uri, file.resource)) {
				cells.set(file.resource, (cells.get(file.resource) ?? 0) + 1);
			}
		}
		for (const [uri, count] of cells) {
			notes.push({ uri, nodeId: uri.toString(), cells: count });
		}
		this._regions = regions;
		this._notes = notes;
		this._onDidChange.fire();
	}

	private _regionsOf(file: CoreFile, model: ITextModel, marks: readonly IPlacedMark[], review: IAiReviewFile | undefined): ICoreRegion[] {
		const lineCount = model.getLineCount();
		const parts: IPart[] = [];
		const add = (start: number, end: number, around: number, content: Partial<Pick<IPart, 'marks' | 'hunks' | 'own'>>, symbol?: ISymbolEntry) => {
			let anchor = Math.min(start, lineCount);
			while (anchor < Math.min(end, lineCount) && !model.getLineContent(anchor).trim()) {
				anchor++;
			}
			parts.push({
				nodeId: symbol?.id ?? (this._isForReview ? undefined : file.classAt(anchor)?.id) ?? file.uri.toString(),
				symbol,
				anchor,
				start: Math.max(1, Math.min(start, lineCount) - around),
				end: Math.min(lineCount, Math.max(start, end) + around),
				marks: [], hunks: [], own: [], ...content,
			});
		};
		const addChange = (change: DetailedLineRangeMapping, content: Partial<Pick<IPart, 'hunks' | 'own'>>, symbol?: ISymbolEntry) => {
			const { startLineNumber: start, endLineNumberExclusive: end } = change.modified;
			add(start, Math.max(start, end - 1), context, content, symbol);
		};
		for (const mark of marks) {
			add(mark.startLine, mark.endLine, 0, { marks: [mark] });
		}
		const hunks = review?.hunks.get() ?? [];
		const structure = this._changes?.structure.get();
		const removed = structure?.files.get(file.uri.toString())?.filter(({ id, kind }) => kind === 'class' && structure.changes.get(id) === 'removed') ?? [];
		for (const hunk of hunks) {
			addChange(hunk, { hunks: [hunk] }, hunk.modified.isEmpty ? removed.find(symbol => hunk.original.contains(symbol.startLine)) : undefined);
		}
		for (const own of file.ownChanges()) {
			// A change on top of it by the AI is what is to be decided first.
			if (!hunks.some(hunk => touches(hunk.modified, own.modified))) {
				addChange(own, { own: [own] });
			}
		}
		if (file.isNewFile && !review) {
			// Without what was accepted when the AI created it.
			for (const own of file.ownLinesOfNewFile()) {
				add(own.modifiedStart, own.modifiedEnd - 1, 0, {});
			}
		}

		const held = this._held.value?.region.model === model ? this._held.value : undefined;
		const heldRange = held && model.getDecorationRange(held.decoration);
		if (held && heldRange) {
			if (held.region.hunks.length && !hunks.some(hunk => heldRange.startLineNumber <= hunk.modified.endLineNumberExclusive && hunk.modified.startLineNumber <= heldRange.endLineNumber)) {
				// Its change was decided.
				this._held.clear();
			} else {
				parts.push({ nodeId: held.region.nodeId, anchor: heldRange.startLineNumber, start: heldRange.startLineNumber, end: heldRange.endLineNumber, marks: [], hunks: [], own: [] });
			}
		}

		const merged: IPart[] = [];
		for (const part of parts.sort((a, b) => a.start - b.start || b.end - a.end)) {
			const before = merged.findLast(other => other.nodeId === part.nodeId);
			if (before && part.start <= before.end + 1) {
				before.end = Math.max(before.end, part.end);
				before.marks.push(...part.marks);
				before.hunks.push(...part.hunks);
				before.own.push(...part.own);
			} else {
				merged.push(part);
			}
		}

		const previous = this._regions.filter(region => region.model === model);
		return merged.map((part): ICoreRegion => {
			const index = previous.findIndex(region => region.nodeId === part.nodeId && region.startLine <= part.end && part.start <= region.endLine);
			return {
				id: index >= 0 ? previous.splice(index, 1)[0].id : generateUuid(),
				uri: file.uri,
				nodeId: part.nodeId,
				model,
				startLine: part.start,
				endLine: part.end,
				symbol: part.symbol ?? file.symbolAt(part.anchor),
				marks: part.marks,
				hunks: part.hunks,
				own: part.own,
				committed: file.committed,
				isNewFile: file.isNewFile || !!review?.isNew.get(),
			};
		});
	}
}

/** Whether git was never told about the file, as with reference code that was copied into the project. By default such files are among the changes, without an original. */
function isUntracked({ resourceGroup, multiDiffEditorOriginalUri }: ISCMResource): boolean {
	return resourceGroup.id === 'untracked' || resourceGroup.id === 'workingTree' && !multiDiffEditorOriginalUri;
}

function touches(a: LineRange, b: LineRange): boolean {
	return a.startLineNumber <= b.endLineNumberExclusive && b.startLineNumber <= a.endLineNumberExclusive;
}

/** A file with code to show: its text, its symbols and what is not committed. */
class CoreFile extends Disposable {

	model: ITextModel | undefined;
	committed: ITextModel | undefined;
	/** The last commit does not have it. */
	isNewFile = false;

	private _changes: readonly DetailedLineRangeMapping[] = [];
	private _isUncommitted = false;
	private _symbols: readonly ISymbolEntry[] | undefined;
	/** Where the symbols are. They move with the text until the next map comes. */
	private _symbolDecorations: string[] = [];
	private readonly _committedReference = this._register(new MutableDisposable<DisposableStore>());
	private readonly _delayer = this._register(new ThrottledDelayer<void>(150));

	constructor(
		readonly uri: URI,
		private readonly _didChange: () => void,
		@ITextModelService private readonly _textModelService: ITextModelService,
		@IQuickDiffService private readonly _quickDiffService: IQuickDiffService,
		@IEditorWorkerService private readonly _editorWorkerService: IEditorWorkerService,
		@ICoreAcceptedService private readonly _acceptedService: ICoreAcceptedService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._load();
	}

	override dispose(): void {
		if (this.model && !this.model.isDisposed()) {
			this.model.deltaDecorations(this._symbolDecorations, []);
		}
		super.dispose();
	}

	private async _load(): Promise<void> {
		let reference: IReference<IResolvedTextEditorModel>;
		try {
			reference = await this._textModelService.createModelReference(this.uri);
		} catch (error) {
			// Deleted, or not text.
			this._logService.debug(`[coreView] ${this.uri} is not shown`, error);
			return;
		}
		if (this._store.isDisposed) {
			reference.dispose();
			return;
		}
		this._register(reference);
		this.model = reference.object.textEditorModel;
		this._register(this.model.onDidChangeContent(() => {
			this._compare();
			this._didChange();
		}));
		this._compare();
		this._didChange();
	}

	/** Called whenever the state of the repository is different, too: the last commit can be another one. */
	setUncommitted(isUncommitted: boolean): void {
		if (isUncommitted || this._isUncommitted) {
			this._isUncommitted = isUncommitted;
			this._compare();
		}
	}

	private _compare(): void {
		if (this.model) {
			this._delayer.trigger(() => this._doCompare()).catch(error => {
				if (!this._store.isDisposed) {
					onUnexpectedError(error);
				}
			});
		}
	}

	private async _doCompare(): Promise<void> {
		const { model } = this;
		if (!model || this._store.isDisposed) {
			return;
		}
		if (!this._isUncommitted) {
			this._committedReference.clear();
			this.committed = undefined;
			this._changes = [];
			this.isNewFile = false;
			this._didChange();
			return;
		}
		if (!this.committed || this.committed.isDisposed()) {
			this.committed = await this._openCommitted(model);
		}
		if (this._store.isDisposed) {
			return;
		}
		this.isNewFile = !this.committed;
		if (this.committed) {
			const version = model.getVersionId();
			const diff = await this._editorWorkerService.computeDiff(this.committed.uri, model.uri, { ignoreTrimWhitespace: false, maxComputationTimeMs: 1000, computeMoves: false }, 'advanced');
			if (this._store.isDisposed || model.isDisposed() || model.getVersionId() !== version || !this.committed || this.committed.isDisposed()) {
				return;
			}
			this._changes = diff?.changes ?? [];
			const [changes, original, modified] = [this._changes.map(toLineChange), this.committed.getLinesContent(), model.getLinesContent()];
			this._acceptedService.prune(this.uri, change => isStillUncommitted(change, changes, original, modified));
		} else {
			this._changes = [];
		}
		this._didChange();
	}

	/** The file as of the last commit. */
	private async _openCommitted(model: ITextModel): Promise<ITextModel | undefined> {
		const quickDiffs = await this._quickDiffService.getQuickDiffs(this.uri, model.getLanguageId(), true);
		const original = quickDiffs.find(quickDiff => quickDiff.kind === 'primary')?.originalResource;
		if (!original) {
			return undefined;
		}
		const store = new DisposableStore();
		try {
			const reference = store.add(await this._textModelService.createModelReference(ofLastCommit(original)));
			const committed = reference.object.textEditorModel;
			if (committed.getLanguageId() !== model.getLanguageId()) {
				committed.setLanguage(model.getLanguageId());
			}
			// It gets the text of the next commit.
			store.add(committed.onDidChangeContent(() => this._compare()));
			this._committedReference.value = store;
			return committed;
		} catch (error) {
			store.dispose();
			this._logService.debug(`[coreView] ${this.uri} is not in the last commit`, error);
			return undefined;
		}
	}

	/** The changes since the last commit without those that were accepted from the AI. */
	ownChanges(): DetailedLineRangeMapping[] {
		if (!this.model || !this.committed || this.committed.isDisposed()) {
			return [];
		}
		const accepted = this._acceptedService.get(this.uri);
		if (!accepted.length) {
			return [...this._changes];
		}
		const lines = this._changes.map(toLineChange);
		return ownChanges(lines, this.committed.getLinesContent(), this.model.getLinesContent(), accepted).map(own =>
			this._changes[lines.indexOf(own)] ?? new DetailedLineRangeMapping(new LineRange(own.originalStart, own.originalEnd), new LineRange(own.modifiedStart, own.modifiedEnd), undefined));
	}

	ownLinesOfNewFile(): ILineChange[] {
		const lines = this.model?.getLinesContent() ?? [];
		return ownChanges([{ originalStart: 1, originalEnd: 1, modifiedStart: 1, modifiedEnd: lines.length + 1 }], [], lines, this._acceptedService.get(this.uri));
	}

	// --- symbols

	setSymbols(symbols: readonly ISymbolEntry[] | undefined): void {
		if (!this.model || this._symbols === symbols) {
			return;
		}
		this._symbols = symbols;
		const last = this.model.getLineCount();
		this._symbolDecorations = this.model.deltaDecorations(this._symbolDecorations, (symbols ?? []).map(symbol => ({
			range: new Range(Math.min(symbol.startLine, last), 1, Math.min(symbol.endLine, last), this.model!.getLineMaxColumn(Math.min(symbol.endLine, last))),
			options: trackingDecoration,
		})));
	}

	private _smallestAt(line: number, isWanted: (symbol: ISymbolEntry) => boolean): ISymbolEntry | undefined {
		let found: { symbol: ISymbolEntry; length: number } | undefined;
		this._symbols?.forEach((symbol, index) => {
			const range = isWanted(symbol) ? this.model?.getDecorationRange(this._symbolDecorations[index]) : undefined;
			const length = range && range.endLineNumber - range.startLineNumber;
			if (range && range.startLineNumber <= line && line <= range.endLineNumber && (!found || length! < found.length)) {
				found = { symbol, length: length! };
			}
		});
		return found?.symbol;
	}

	classAt(line: number): ISymbolEntry | undefined {
		return this._smallestAt(line, symbol => symbol.kind === 'class');
	}

	symbolAt(line: number): ISymbolEntry | undefined {
		return this._smallestAt(line, () => true);
	}
}

function toLineChange({ original, modified }: DetailedLineRangeMapping): ILineChange {
	return { originalStart: original.startLineNumber, originalEnd: original.endLineNumberExclusive, modifiedStart: modified.startLineNumber, modifiedEnd: modified.endLineNumberExclusive };
}

/** Git compares with what is staged; the structure view shows everything since the last commit. */
function ofLastCommit(original: URI): URI {
	if (original.scheme !== 'git') {
		return original;
	}
	try {
		return original.with({ query: JSON.stringify({ ...JSON.parse(original.query), ref: 'HEAD' }) });
	} catch {
		return original;
	}
}
