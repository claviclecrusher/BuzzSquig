/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { RunOnceScheduler, Sequencer } from '../../../../base/common/async.js';
import { Disposable, DisposableMap, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import { isEqual, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { FileOperation, FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ITextFileService, TextFileEditorModelState } from '../../../services/textfile/common/textfiles.js';
import { codeHash, comparisonPath, IRuleBlock, IRuleItem, IRulePlace, IRuleRecord, isSamePlace, isVerdict, matchRecords, parseComparison, parseRules, placeAt, rulesPath, serializeComparison, withResult } from '../common/comparison.js';
import { CoreProject } from '../common/coreProject.js';
import { IComparedBlock, IComparedPlace, IComparedRule, IComparisonProgress, ICoreComparisonService, ICoreProjectService, RuleState } from '../common/coreView.js';
import { writeWhole } from '../common/writeWhole.js';
import { hasLink } from './agentFolder.js';
import { ITrackedLines, TrackedLines } from './trackedLines.js';

/** Registered by the AI Assist extension. */
export const checkRulesCommand = '_aiAssist.checkRules';
const stopCheckCommand = '_aiAssist.stopRuleCheck';

/** How long code and rules have to rest before they are checked by themselves. */
const quietTime = 10_000;
/** How long the answers of a check are collected before they are saved: on a server each time takes several round trips. */
const saveDelay = 2000;

const brokenMessage = localize('broken', "{0} is damaged. Repair or delete it first.", comparisonPath);

/** A line that is added before or after the code does not belong to it. */
const placeDecoration = ModelDecorationOptions.register({ description: 'core-view-rule-place', stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges });

// --- what goes to the extension and comes back

interface ILinesOfFile {
	readonly uri: UriComponents;
	readonly startLine: number;
	readonly endLine: number;
}

/** A rule for the assistant to check. */
interface IRuleRequest {
	readonly id: string;
	readonly folder: UriComponents;
	readonly rule: string;
	readonly section?: string;
	/** Only the blocks that are changed are to be checked. */
	readonly isPartial: boolean;
	readonly blocks: readonly { readonly title: string; readonly isChanged: boolean; readonly places: readonly (ILinesOfFile & { readonly isByUser: boolean })[] }[];
	/** Code that the user does not want here. */
	readonly excluded: readonly ILinesOfFile[];
}

export interface IFoundBlock {
	readonly title: string;
	readonly verdict: string;
	readonly reason: string;
	readonly places: readonly ILinesOfFile[];
}

/** How a check ended. */
interface ICheckOutcome {
	/** The chat is at work: nothing was checked. */
	readonly isBusy?: boolean;
	readonly isStopped?: boolean;
	/** How many rules got no answer. */
	readonly missing: number;
}

// --- what is known

interface IPlace extends IRulePlace {
	readonly id: string;
}

interface ITrackedPlace extends ITrackedLines {
	readonly path: string;
}

/** Where rules are: an opened folder, or the folder of the chosen project in one. Each keeps which code belongs to its own rules. */
interface IRulesFolder {
	readonly uri: URI;
}

interface IFolderState {
	readonly folder: IRulesFolder;
	rules: readonly IRuleItem[];
	records: readonly IRuleRecord<IPlace>[];
	/** What the file says as far as it is known, to tell the changes of others from the own ones. */
	text: string | undefined;
	/** The file is there but cannot be understood. It is not overwritten then. */
	isBroken: boolean;
	/** The answers of a check that are not in the file yet. */
	unsaved: ((state: IFolderState) => readonly IRuleRecord<IPlace>[])[];
}

/** A file with code of a rule that is loaded. */
interface IFollowedFile extends IDisposable {
	readonly loaded: Promise<void>;
	/** It cannot be opened, as when it was deleted. */
	isMissing: boolean;
}

export class CoreComparisonService extends Disposable implements ICoreComparisonService {

	declare readonly _serviceBrand: undefined;

	private readonly _rules = observableValue<readonly IComparedRule[]>(this, []);
	readonly rules = this._rules;
	private readonly _progress = observableValue<IComparisonProgress | undefined>(this, undefined);
	readonly progress = this._progress;

	private readonly _folders = new Map<string, IFolderState>();
	private readonly _tracked: TrackedLines<ITrackedPlace>;
	private readonly _files = this._register(new DisposableMap<string, IFollowedFile>());
	private _followers = 0;
	private readonly _queue = new Sequencer();
	private readonly _updateSoon = this._register(new RunOnceScheduler(() => this._update(), 0));
	private readonly _checkSoon = this._register(new RunOnceScheduler(() => this.checkChanged(), quietTime));
	private _isAutomatic = false;
	/** What was sent by itself. Without an answer it is not sent again until something changes. */
	private readonly _tried = new Set<string>();
	/** The rules that are being checked, by their id. */
	private _requests = new Map<string, IRuleRequest>();
	/** The project that the running check is about. */
	private _checkedProject: CoreProject | undefined;
	/** The places that the running check of some blocks answers for: those it was asked about, and those of its last answer. */
	private readonly _checkedPlaces = new Set<string>();
	private readonly _saveSoon = this._register(new RunOnceScheduler(() => this._folders.forEach(({ folder }) => this._queue.queue(() => this._trySave(folder))), saveDelay));
	private _ready: Promise<void>;

	constructor(
		@IFileService private readonly _fileService: IFileService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IModelService private readonly _modelService: IModelService,
		@ITextModelService private readonly _textModelService: ITextModelService,
		@ITextFileService private readonly _textFileService: ITextFileService,
		@ICommandService private readonly _commandService: ICommandService,
		@ICoreProjectService private readonly _projectService: ICoreProjectService,
		@INotificationService private readonly _notificationService: INotificationService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._tracked = this._register(new TrackedLines(placeDecoration, this._modelService));
		this._register(autorun(reader => {
			this._tracked.items.read(reader);
			this._updateSoon.schedule();
		}));
		this._ready = this.refresh();
		let projectUri = this._projectService.current.get().uri;
		this._register(autorun(reader => {
			const { uri } = this._projectService.current.read(reader);
			if (uri !== projectUri) {
				projectUri = uri;
				this._ready = this.refresh();
			}
		}));
		this._register(this._workspaceService.onDidChangeWorkspaceFolders(() => this._ready = this.refresh()));
		this._register(this._fileService.onDidFilesChange(event => {
			for (const folder of this._rulesFolders()) {
				if (event.contains(joinPath(folder.uri, comparisonPath)) || event.contains(joinPath(folder.uri, rulesPath))) {
					this._queue.queue(() => this._tryRead(folder));
				}
			}
			for (const [key, file] of [...this._files]) {
				if (file.isMissing && event.contains(URI.parse(key))) {
					this._files.deleteAndDispose(key);
					this._updateSoon.schedule();
				}
			}
		}));
		this._register(this._fileService.onDidRunOperation(event => {
			if (event.isOperation(FileOperation.MOVE)) {
				this._onDidMove(event.resource, event.target.resource);
			}
		}));
		// A file that is deleted stays loaded with the text it had.
		this._register(this._textFileService.files.onDidChangeOrphaned(() => this._updateSoon.schedule()));
		// The code moves; where it is is saved together with it.
		this._register(this._textFileService.files.onDidSave(({ model }) => {
			this._tracked.keep(model.resource);
			for (const folder of this._rulesFolders()) {
				const state = this._folders.get(folder.uri.toString());
				if (isEqual(model.resource, joinPath(folder.uri, rulesPath))) {
					this._queue.queue(() => this._tryRead(folder));
				} else if (state && placesOf(state).some(({ path }) => isEqual(joinPath(folder.uri, path), model.resource))) {
					this._queue.queue(() => this._trySave(folder));
				}
			}
		}));
	}

	whenReady(): Promise<void> {
		return this._ready;
	}

	async refresh(): Promise<void> {
		const folders = this._rulesFolders();
		for (const key of this._progress.get() ? [] : [...this._folders.keys()]) {
			// The answers of a running check still go to the project that it is about.
			if (!folders.some(folder => folder.uri.toString() === key)) {
				this._folders.delete(key);
			}
		}
		for (const [key, file] of [...this._files]) {
			if (file.isMissing) {
				this._files.deleteAndDispose(key);
			}
		}
		await Promise.all(folders.map(folder => this._queue.queue(() => this._tryRead(folder))));
		this._track();
		if (!this._store.isDisposed) {
			this._update();
		}
	}

	follow(): IDisposable {
		this._followers++;
		this._followFiles();
		let isDisposed = false;
		return toDisposable(() => {
			if (!isDisposed) {
				isDisposed = true;
				this._followers--;
				this._followFiles();
			}
		});
	}

	private _rulesFolders(): readonly IRulesFolder[] {
		const { folders } = this._workspaceService.getWorkspace();
		const { uri } = this._projectService.current.get();
		return uri === undefined || folders.some(folder => folder.uri.toString() === uri) ? folders : [{ uri: URI.parse(uri) }, ...folders];
	}

	/** Whether code of `uri` can belong to the rules of `folder`. */
	private _isIn(uri: URI, folder: IRulesFolder): boolean {
		const around = this._workspaceService.getWorkspaceFolder(uri);
		const isOpened = this._workspaceService.getWorkspace().folders.some(other => isEqual(other.uri, folder.uri));
		return isOpened ? isEqual(around?.uri, folder.uri) : !!around && isEqualOrParent(uri, folder.uri);
	}

	// --- the files

	/** Without a connection, for example, what is known stays. */
	private async _tryRead(folder: IRulesFolder): Promise<void> {
		await this._read(folder).catch(error => this._logService.warn('[coreView] could not read the rules', error));
	}

	private async _read(folder: IRulesFolder): Promise<IFolderState> {
		const [rules, text] = await Promise.all([rulesPath, comparisonPath].map(path => this._readFile(joinPath(folder.uri, path))));
		const key = folder.uri.toString();
		let state = this._folders.get(key);
		if (!state) {
			state = { folder, rules: [], records: [], text: undefined, isBroken: false, unsaved: [] };
			this._folders.set(key, state);
		}
		state.rules = parseRules(rules ?? '');
		if (state.text !== text) {
			const before = placesOf(state);
			state.text = text;
			state.records = [];
			state.isBroken = false;
			if (text !== undefined) {
				try {
					// What is as before keeps its id, by which a check knows it.
					const withId = (place: IRulePlace): IPlace => {
						const index = before.findIndex(other => isEqualPlace(other, place));
						return { ...place, id: index < 0 ? generateUuid() : before.splice(index, 1)[0].id };
					};
					state.records = parseComparison(text).map(record => ({
						...record,
						blocks: record.blocks.map(block => ({ ...block, places: block.places.map(withId) })),
						excluded: record.excluded.map(withId),
					}));
				} catch (error) {
					state.isBroken = true;
					this._logService.warn(`[coreView] ${comparisonPath} is not understood`, error);
				}
			}
			for (const answer of state.isBroken ? [] : state.unsaved) {
				state.records = answer(state);
			}
			this._track();
		}
		this._updateSoon.schedule();
		return state;
	}

	private async _readFile(uri: URI): Promise<string | undefined> {
		try {
			return (await this._fileService.readFile(uri)).value.toString();
		} catch (error) {
			if (toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) {
				return undefined;
			}
			throw error;
		}
	}

	private async _write(state: IFolderState): Promise<void> {
		if (state.isBroken) {
			throw new Error(brokenMessage);
		}
		this._takeOverPlaces(state);
		const answers = state.unsaved.length;
		const text = serializeComparison(state.records);
		if (text !== state.text && (state.records.length || state.text !== undefined)) {
			if (await hasLink(state.folder.uri, comparisonPath, this._fileService)) {
				throw new Error(localize('link', "{0} leads elsewhere through a symbolic link.", comparisonPath));
			}
			await writeWhole(joinPath(state.folder.uri, comparisonPath), text, this._fileService);
			state.text = text;
		}
		state.unsaved.splice(0, answers);
	}

	/** Saves what moved. When that fails it is saved with the next change. */
	private async _trySave(folder: IRulesFolder): Promise<void> {
		try {
			const state = await this._read(folder);
			if (!state.isBroken) {
				await this._write(state);
			}
		} catch (error) {
			this._logService.warn('[coreView] could not save the code of the rules', error);
		}
	}

	/** Changes the records and saves them. When that fails they are as before. */
	private _change(folder: IRulesFolder, change: (state: IFolderState) => readonly IRuleRecord<IPlace>[]): Promise<boolean> {
		return this._queue.queue(async () => {
			let state: IFolderState | undefined;
			let before: readonly IRuleRecord<IPlace>[] = [];
			let answers = 0;
			try {
				state = await this._read(folder);
				this._takeOverPlaces(state);
				before = state.records;
				answers = state.unsaved.length;
				state.records = change(state);
				this._track();
				await this._write(state);
				this._update();
				return true;
			} catch (error) {
				if (state) {
					state.records = before;
					for (const answer of state.unsaved.slice(answers)) {
						state.records = answer(state);
					}
					this._track();
				}
				this._notificationService.error(localize('notSaved', "The code of the rule could not be saved: {0}", error instanceof Error ? error.message : String(error)));
				return false;
			}
		});
	}

	private _onDidMove(from: URI, to: URI): void {
		for (const state of this._folders.values()) {
			const moved = ({ path }: IRulePlace) => {
				const uri = joinPath(state.folder.uri, path);
				return isEqualOrParent(uri, from) ? relativePath(state.folder.uri, joinPath(to, relativePath(from, uri) ?? '')) : undefined;
			};
			if (placesOf(state).some(place => moved(place) !== undefined)) {
				this._takeOverPlaces(state);
				state.records = mapPlaces(state.records, place => {
					const path = moved(place);
					return path && !path.startsWith('..') ? { ...place, path } : place;
				});
				this._track();
				this._queue.queue(() => this._trySave(state.folder));
			}
		}
	}

	// --- the code

	/** Lets all places move with their text. */
	private _track(): void {
		if (this._store.isDisposed) {
			return;
		}
		const known = new Map(this._tracked.items.get().map(item => [item.id, item]));
		this._tracked.set([...this._folders.values()].flatMap(state => placesOf(state).map((place): ITrackedPlace => {
			const { id, path, startLine, endLine, firstLine, lastLine } = place;
			const before = known.get(id);
			return before?.path === path ? before : { id, path, startLine, endLine, firstLine, lastLine, uri: joinPath(state.folder.uri, path), isLost: false };
		})));
		this._followFiles();
		this._updateSoon.schedule();
	}

	private _takeOverPlaces(state: IFolderState): void {
		const tracked = new Map(this._tracked.items.get().map(item => [item.id, item]));
		state.records = mapPlaces(state.records, place => {
			const { startLine, endLine, firstLine, lastLine } = tracked.get(place.id) ?? place;
			return { ...place, startLine, endLine, firstLine, lastLine };
		});
	}

	/** Loads the files with code of the rules while somebody follows them. */
	private _followFiles(): void {
		const wanted = new Map(this._followers ? this._tracked.items.get().map(({ uri }) => [uri.toString(), uri]) : []);
		for (const key of [...this._files.keys()]) {
			if (!wanted.has(key)) {
				this._files.deleteAndDispose(key);
			}
		}
		for (const [key, uri] of wanted) {
			if (!this._files.has(key)) {
				this._files.set(key, this._load(uri));
			}
		}
	}

	private _load(uri: URI): IFollowedFile {
		const store = new DisposableStore();
		const file: IFollowedFile & { loaded: Promise<void> } = { loaded: Promise.resolve(), isMissing: false, dispose: () => store.dispose() };
		file.loaded = this._textModelService.createModelReference(uri).then(reference => {
			if (store.isDisposed) {
				reference.dispose();
				return;
			}
			store.add(reference);
			store.add(reference.object.textEditorModel.onDidChangeContent(() => this._updateSoon.schedule()));
		}, error => {
			file.isMissing = true;
			this._logService.debug(`[coreView] ${uri} is not shown`, error);
		}).then(() => {
			if (!store.isDisposed) {
				this._updateSoon.schedule();
			}
		});
		return file;
	}

	// --- what the view shows

	private _update(): void {
		const tracked = new Map(this._tracked.items.get().map(item => [item.id, item]));
		const order = this._rulesFolders().map(({ uri }) => uri.toString());
		const states = [...this._folders].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([, state]) => state);
		this._rules.set(states.flatMap(({ folder, rules, records }) => {
			const found = matchRecords(rules, records);
			return rules.map((rule): IComparedRule => {
				const record = found.get(rule);
				const isChanged = !!record?.isChecked && record.rule !== rule.text;
				return {
					...rule,
					id: `${folder.uri} ${rule.text}`,
					uri: joinPath(folder.uri, rulesPath),
					isChecked: !!record?.isChecked,
					isChanged,
					blocks: (record?.blocks ?? []).map(block => this._compare(block, isChanged, tracked)),
				};
			});
		}), undefined);
		if (this._isAutomatic) {
			this._checkSoon.schedule();
		}
	}

	private _compare(block: IRuleBlock<IPlace>, isRuleChanged: boolean, tracked: ReadonlyMap<string, ITrackedPlace>): IComparedBlock {
		const places = block.places.flatMap((place): IComparedPlace[] => {
			const lines = tracked.get(place.id);
			if (!lines) {
				return [];
			}
			const { uri, startLine, endLine } = lines;
			const model = this._modelService.getModel(uri);
			const isLost = lines.isLost || !!this._files.get(uri.toString())?.isMissing || !!this._textFileService.files.get(uri)?.hasState(TextFileEditorModelState.ORPHAN);
			return [{ id: place.id, uri, startLine, endLine, isLost, isByUser: !!place.isByUser, isChanged: !isLost && place.code !== undefined && !!model && hashOf(model, startLine, endLine) !== place.code }];
		});
		const outdated = places.some(({ isLost }) => isLost) ? localize('lost', "Its code was not found any more")
			: !block.verdict || block.places.some(({ code }) => code === undefined) ? localize('notChecked', "Not checked yet")
				: isRuleChanged ? localize('ruleChanged', "The rule changed after the check")
					: places.some(({ isChanged }) => isChanged) ? localize('codeChanged', "The code changed after the check") : undefined;
		const state: RuleState = outdated !== undefined || !block.verdict || block.verdict === 'unclear' ? 'check' : block.verdict;
		return { title: block.title, state, note: outdated ?? block.reason ?? (block.verdict === 'unclear' ? localize('noUse', "The AI did not say what this code has to do with the rule") : ''), isOutdated: outdated !== undefined, places };
	}

	// --- changes by the user

	private _find(id: string): { readonly rule: IComparedRule; readonly folder: IRulesFolder } | undefined {
		const rule = this._rules.get().find(rule => rule.id === id);
		const state = rule && this._folders.get(folderOf(rule).toString());
		return state ? { rule, folder: state.folder } : undefined;
	}

	async link(id: string, uri: URI, startLine: number, endLine: number): Promise<boolean> {
		const found = this._find(id);
		const [place] = found ? await this._placesOf(found.folder, [{ uri, startLine, endLine }]) : [];
		if (!found || !place) {
			this._notificationService.warn(localize('notLinked', "Only code in the folder of the rules can be linked to one."));
			return false;
		}
		// It was not checked with the rule.
		const { code: _code, ...own } = place;
		return this._change(found.folder, state => changeRecord(state, found.rule.text, record => ({
			...record,
			blocks: record.blocks.some(({ places }) => places.some(other => isEqualPlace(other, own)))
				? record.blocks.map(block => ({ ...block, places: block.places.map(other => isEqualPlace(other, own) ? { ...other, isByUser: true } : other) }))
				: [...record.blocks, { title: '', places: [{ ...own, isByUser: true }] }],
			excluded: record.excluded.filter(other => !isSamePlace(other, own)),
		})));
	}

	async unlink(placeIds: readonly string[]): Promise<void> {
		const ids = new Set(placeIds);
		for (const state of [...this._folders.values()]) {
			if (placesOf(state).some(({ id }) => ids.has(id))) {
				await this._change(state.folder, ({ records }) => records.map(record => ({
					...record,
					blocks: record.blocks.map(block => ({ ...block, places: block.places.filter(({ id }) => !ids.has(id)) })).filter(({ places }) => places.length),
					excluded: [...record.excluded, ...record.blocks.flatMap(({ places }) => places.filter(({ id }) => ids.has(id))).map(({ code: _code, isByUser: _isByUser, ...place }) => place)],
				})));
			}
		}
	}

	/** Lines of files as places of `folder`, with what the code is now. Those outside of the folder or of the text are left out. */
	private async _placesOf(folder: IRulesFolder, places: readonly ILinesOfFile[]): Promise<IPlace[]> {
		const found = await Promise.all(places.map(async ({ uri: components, startLine, endLine }): Promise<IPlace | undefined> => {
			const uri = URI.revive(components);
			const path = this._isIn(uri, folder) ? relativePath(folder.uri, uri) : undefined;
			const reference = path ? await this._textModelService.createModelReference(uri).catch(() => undefined) : undefined;
			if (!path || !reference) {
				return undefined;
			}
			try {
				const model = reference.object.textEditorModel;
				const last = Math.min(endLine, model.getLineCount());
				return startLine < 1 || startLine > last ? undefined : {
					...placeAt(path, { startLine, endLine: last }, model.getLinesContent()),
					code: hashOf(model, startLine, last),
					id: generateUuid(),
				};
			} finally {
				reference.dispose();
			}
		}));
		return found.filter(place => place !== undefined);
	}

	// --- the check

	async check(ids?: readonly string[]): Promise<void> {
		if (this._progress.get()) {
			return;
		}
		if (!CommandsRegistry.getCommand(checkRulesCommand)) {
			this._notificationService.warn(localize('noAssistant', "AI Assist does not run here, so the rules cannot be checked."));
			return;
		}
		await this._check(rules => rules.filter(({ id }) => !ids || ids.includes(id)).map(rule => ({ rule, isPartial: false })), !ids, false);
	}

	stop(): void {
		if (this._progress.get()) {
			this._commandService.executeCommand(stopCheckCommand);
		}
	}

	checkChanges(): IDisposable {
		const following = this.follow();
		this._isAutomatic = true;
		this._checkSoon.schedule();
		return toDisposable(() => {
			this._isAutomatic = false;
			this._checkSoon.cancel();
			following.dispose();
		});
	}

	/** Checks what changed since the last check, as `checkChanges` does after some time. */
	async checkChanged(): Promise<void> {
		if (!CommandsRegistry.getCommand(checkRulesCommand) || this._progress.get()) {
			// The extension starts after the window.
			this._checkSoon.schedule();
			return;
		}
		// The first check waits for the user.
		if (!this._rules.get().some(({ isChecked }) => isChecked)) {
			return;
		}
		await this._check(rules => rules.flatMap(rule => {
			const isNew = !rule.isChecked || rule.isChanged;
			return isNew || rule.blocks.some(({ isOutdated }) => isOutdated) ? [{ rule, isPartial: !isNew }] : [];
		}), false, true);
	}

	private async _check(select: (rules: readonly IComparedRule[]) => { readonly rule: IComparedRule; readonly isPartial: boolean }[], isAll: boolean, isAutomatic: boolean): Promise<void> {
		this._progress.set({ done: 0, total: 0 }, undefined);
		const following = this.follow();
		try {
			await this._ready;
			await Promise.all([...this._files].map(([, { loaded }]) => loaded));
			this._update();
			await this._projectService.load();
			const project = this._checkedProject = this._projectService.current.get();
			const rules = rulesInProject(this._rules.get(), project);
			const requests = select(rules).map(({ rule, isPartial }) => this._requestOf(rule, isPartial)).filter(request => {
				const key = keyOf(request);
				const isNew = !this._tried.has(key);
				// Also those that the user asks for: a check that they stop does not start again by itself.
				this._tried.add(key);
				return isNew || !isAutomatic;
			});
			if (!requests.length) {
				return;
			}
			const folders = [...this._folders.values()].filter(({ folder }) => requests.some(request => folder.uri.toString() === URI.revive(request.folder).toString()));
			if (folders.some(({ isBroken }) => isBroken)) {
				throw new Error(brokenMessage);
			}
			this._requests = new Map(requests.map(request => [request.id, request]));
			for (const { id, blocks } of rules) {
				if (this._requests.has(id)) {
					blocks.filter(({ isOutdated }) => isOutdated).forEach(({ places }) => places.forEach(place => this._checkedPlaces.add(place.id)));
				}
			}
			this._progress.set({ done: 0, total: requests.length }, undefined);
			let outcome: ICheckOutcome | undefined;
			try {
				outcome = await this._commandService.executeCommand<ICheckOutcome>(checkRulesCommand, requests, isAutomatic);
			} finally {
				if (!outcome?.isBusy) {
					// Also when all is saved: a save before may have failed.
					this._saveSoon.cancel();
					await Promise.all(folders.map(({ folder }) => this._change(folder, ({ records }) => records)));
				}
			}
			if (outcome?.isBusy) {
				requests.forEach(request => this._tried.delete(keyOf(request)));
				this._checkSoon.schedule();
			} else if (outcome?.missing) {
				const message = outcome.missing === 1 ? localize('oneMissing', "1 rule was not checked. Check it again on its own.") : localize('missing', "{0} rules were not checked. Check them again.", outcome.missing);
				if (isAutomatic) {
					this._logService.info(`[coreView] ${message}`);
				} else {
					this._notificationService.info(message);
				}
			} else if (isAll && outcome && !outcome.isStopped) {
				await this._forgetOldRules();
			}
		} catch (error) {
			const message = localize('checkFailed', "The rules could not be checked: {0}", error instanceof Error ? error.message : String(error));
			if (isAutomatic) {
				this._logService.warn(`[coreView] ${message}`);
			} else {
				this._notificationService.error(message);
			}
		} finally {
			this._requests = new Map();
			this._checkedProject = undefined;
			this._checkedPlaces.clear();
			this._progress.set(undefined, undefined);
			following.dispose();
			if ([...this._folders.values()].some(({ folder }) => !this._rulesFolders().some(({ uri }) => isEqual(uri, folder.uri)))) {
				// Another project was chosen meanwhile.
				this._ready = this.refresh();
			}
		}
	}

	private _requestOf(rule: IComparedRule, isPartial: boolean): IRuleRequest {
		const { id, text, section, blocks } = rule;
		const { folder } = this._find(id)!;
		const state = this._folders.get(folder.uri.toString())!;
		const tracked = new Map(this._tracked.items.get().map(item => [item.id, item]));
		const item = state.rules.find(other => other.text === text);
		const record = item && matchRecords(state.rules, state.records).get(item);
		return {
			id,
			folder: folder.uri,
			rule: text,
			...(section ? { section } : {}),
			isPartial,
			blocks: blocks.map(block => ({
				title: block.title,
				isChanged: block.isOutdated,
				places: block.places.filter(({ isLost }) => !isLost).map(({ uri, startLine, endLine, isByUser }) => ({ uri, startLine, endLine, isByUser })),
			})),
			excluded: (record?.excluded ?? []).flatMap(({ id }) => {
				const lines = tracked.get(id);
				return lines && !lines.isLost ? [{ uri: lines.uri, startLine: lines.startLine, endLine: lines.endLine }] : [];
			}),
		};
	}

	/** Takes over what the assistant found for a rule. */
	async take(id: string, blocks: readonly IFoundBlock[]): Promise<void> {
		const request = this._requests.get(id);
		const state = request && this._folders.get(URI.revive(request.folder).toString());
		if (!request || !state) {
			return;
		}
		const found = await Promise.all(blocks.map(async ({ title, verdict, reason, places }): Promise<IRuleBlock<IPlace>> => ({
			title,
			verdict: isVerdict(verdict) ? verdict : 'unclear',
			...(reason ? { reason } : {}),
			places: await this._placesOf(state.folder, places),
		})));
		const codeOf = ({ id }: IPlace) => {
			const lines = this._tracked.items.get().find(item => item.id === id);
			const model = lines && !lines.isLost ? this._modelService.getModel(lines.uri) : undefined;
			return lines && model ? hashOf(model, lines.startLine, lines.endLine) : undefined;
		};
		const checked = new Set(this._checkedPlaces);
		const project = this._checkedProject;
		// The assistant only saw the code of the project.
		const isElsewhere = ({ places }: IRuleBlock<IPlace>) => !!places.length && !places.some(({ path }) => !project || project.contains(joinPath(state.folder.uri, path).toString()));
		const isKept = (block: IRuleBlock<IPlace>) => isElsewhere(block) || request.isPartial && !block.places.some(({ id }) => checked.has(id));
		found.forEach(({ places }) => places.forEach(({ id }) => this._checkedPlaces.add(id)));
		this._takeOverPlaces(state);
		const answer = (state: IFolderState) => changeRecord(state, request.rule, record => withResult(record, request.rule, found, codeOf, isKept));
		state.records = answer(state);
		state.unsaved.push(answer);
		this._track();
		this._update();
		if (!this._saveSoon.isScheduled()) {
			this._saveSoon.schedule();
		}
		const progress = this._progress.get();
		if (progress && this._requests.has(id)) {
			this._progress.set({ ...progress, done: Math.min(progress.total, progress.done + 1) }, undefined);
		}
	}

	/** After a check of all rules: what belongs to rules that are not there any more. */
	private async _forgetOldRules(): Promise<void> {
		for (const state of [...this._folders.values()]) {
			if (state.records.length > new Set(matchRecords(state.rules, state.records).values()).size) {
				await this._change(state.folder, ({ rules, records }) => {
					const used = new Set(matchRecords(rules, records).values());
					return records.filter(record => used.has(record));
				});
			}
		}
	}
}

/** The folder whose rules file `rule` is in. */
export function folderOf({ uri }: IComparedRule): URI {
	return joinPath(uri, '../..');
}

/** The rules for a project, its own and those of the opened folder that it is in, without the blocks whose code is in other projects. */
export function rulesInProject(rules: readonly IComparedRule[], project: CoreProject): readonly IComparedRule[] {
	return project.uri === undefined ? rules : rules.filter(rule => project.touches(folderOf(rule).toString())).map(rule => {
		const blocks = rule.blocks.filter(({ places }) => !places.length || places.some(({ uri }) => project.contains(uri.toString())));
		return blocks.length === rule.blocks.length ? rule : { ...rule, blocks };
	});
}

function keyOf(request: IRuleRequest): string {
	return JSON.stringify({ ...request, isPartial: undefined });
}

function hashOf(model: ITextModel, startLine: number, endLine: number): string {
	const last = Math.min(endLine, model.getLineCount());
	return codeHash(Array.from({ length: Math.max(0, last - startLine + 1) }, (_, index) => model.getLineContent(startLine + index)));
}

function isEqualPlace(a: IRulePlace, b: IRulePlace): boolean {
	return a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine;
}

function placesOf({ records }: IFolderState): IPlace[] {
	return records.flatMap(({ blocks, excluded }) => [...blocks.flatMap(({ places }) => places), ...excluded]);
}

function mapPlaces(records: readonly IRuleRecord<IPlace>[], change: (place: IPlace) => IPlace): IRuleRecord<IPlace>[] {
	return records.map(record => ({
		...record,
		blocks: record.blocks.map(block => ({ ...block, places: block.places.map(change) })),
		excluded: record.excluded.map(change),
	}));
}

/** Changes the record of the rule with this text, or makes one. */
function changeRecord({ rules, records }: IFolderState, rule: string, change: (record: IRuleRecord<IPlace>) => IRuleRecord<IPlace>): IRuleRecord<IPlace>[] {
	const item = rules.find(({ text }) => text === rule);
	const record = item ? matchRecords(rules, records).get(item) : records.find(record => record.rule === rule);
	return record
		? records.map(other => other === record ? change(record) : other)
		: [...records, change({ rule, isChecked: false, blocks: [], excluded: [] })];
}
