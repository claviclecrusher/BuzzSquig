/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived, IObservable, IReader, observableFromEvent, observableValue } from '../../../../base/common/observable.js';
import { basename } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { EditorResourceAccessor, SideBySideEditor } from '../../../common/editor.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { CoreProject, repositoryOf } from '../common/coreProject.js';
import { ICoreProjectService } from '../common/coreView.js';

/** Registered by the AI Assist extension, which runs where the files are. */
export const projectsCommand = '_aiAssist.projects';
const setProjectCommand = '_aiAssist.setProject';

/** What the extension finds in the opened folders. */
export interface IFoundProjects {
	readonly repositories: readonly UriComponents[];
	/** All folders with code in them, at any depth. */
	readonly folders: readonly UriComponents[];
}

/** What AI Assist gets. */
export interface ICurrentProject {
	readonly uri?: UriComponents;
	readonly name: string;
}

const projectKey = 'coreView.project';
const repositoriesKey = 'coreView.repositories';

interface IProjectItem extends IQuickPickItem {
	/** Missing for everything that is open. */
	readonly uri?: string;
	readonly isFolderPick?: boolean;
}

export class CoreProjectService extends Disposable implements ICoreProjectService {

	declare readonly _serviceBrand: undefined;

	private readonly _repositories = observableValue<ReadonlySet<string>>(this, new Set());
	/** Undefined until the user chose or the project of a file was taken. Without `uri` it is everything that is open. */
	private readonly _selected = observableValue<{ readonly uri?: string } | undefined>(this, undefined);
	readonly current = derived(this, reader => {
		const folders = this._folders.read(reader);
		const repositories = this._repositories.read(reader);
		const selected = this._selected.read(reader);
		// Before there is a choice, an opened repository does not show those that are inside of it.
		const uri = selected ? selected.uri : folders.length === 1 && repositories.has(folders[0].uri.toString()) ? folders[0].uri.toString() : undefined;
		const isOpen = uri !== undefined && !!this._workspaceService.getWorkspaceFolder(URI.parse(uri));
		return new CoreProject(isOpen ? uri : undefined, isOpen ? this._nameOf(uri) : this._nameOfEverything(repositories), repositories);
	});
	private readonly _folders: IObservable<readonly IWorkspaceFolder[]>;
	private _from: URI | undefined;
	private _loading: Promise<void> | undefined;

	constructor(
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IStorageService private readonly _storageService: IStorageService,
		@ICommandService private readonly _commandService: ICommandService,
		@IQuickInputService private readonly _quickInputService: IQuickInputService,
		@ILabelService private readonly _labelService: ILabelService,
		@IEditorService private readonly _editorService: IEditorService,
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._folders = observableFromEvent(this, _workspaceService.onDidChangeWorkspaceFolders, () => _workspaceService.getWorkspace().folders);
		// What was found last time, so that the views do not show everything for a moment.
		const known = _storageService.getObject<string[]>(repositoriesKey, StorageScope.WORKSPACE);
		if (Array.isArray(known)) {
			this._repositories.set(new Set(known), undefined);
		}
		this._selected.set(_storageService.getObject<{ uri?: string }>(projectKey, StorageScope.WORKSPACE), undefined);
		this._register(this._editorService.onDidActiveEditorChange(() => this._takeFrom()));
		this._register(this._workspaceService.onDidChangeWorkspaceFolders(() => {
			this._loading = undefined;
			this.load();
		}));
		// The extension starts after the window, and only once the folder is trusted.
		this._register(CommandsRegistry.onDidRegisterCommand(id => {
			if (id === projectsCommand) {
				this.load();
			}
		}));
		this._register(autorun(reader => {
			this.current.read(reader);
			if (CommandsRegistry.getCommand(setProjectCommand)) {
				this._commandService.executeCommand(setProjectCommand, this.forAssistant()).catch(error => this._logService.warn('[coreView] AI Assist did not take the project', error));
			}
		}));
	}

	contains(uri: URI, reader?: IReader): boolean {
		return this.current.read(reader).contains(uri.toString());
	}

	forAssistant(): ICurrentProject {
		const { uri, name } = this.current.get();
		return { name, ...(uri !== undefined ? { uri: URI.parse(uri).toJSON() } : {}) };
	}

	async load(from?: URI): Promise<void> {
		this._from = from ?? this._from;
		if (CommandsRegistry.getCommand(projectsCommand)) {
			await (this._loading ??= this._find().then(() => { }, error => {
				this._loading = undefined;
				this._logService.warn('[coreView] the repositories are not known', error);
			}));
		}
		this._takeFrom();
	}

	private async _find(): Promise<IFoundProjects | undefined> {
		const found = await this._commandService.executeCommand<IFoundProjects>(projectsCommand);
		this.setRepositories(found?.repositories ?? []);
		return found;
	}

	/** Takes over which folders are repositories. AI Assist also calls it when that changes. */
	setRepositories(repositories: readonly UriComponents[]): void {
		const found = repositories.map(uri => URI.revive(uri).toString()).sort();
		if (found.join('\n') !== [...this._repositories.get()].join('\n')) {
			this._repositories.set(new Set(found), undefined);
			this._storageService.store(repositoriesKey, JSON.stringify(found), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		}
	}

	/** The project of the file that the user is at, as long as there is none yet. */
	private _takeFrom(): void {
		if (this._selected.get()) {
			return;
		}
		const file = EditorResourceAccessor.getOriginalUri(this._editorService.activeEditor, { supportSideBySide: SideBySideEditor.PRIMARY });
		const from = file && this._workspaceService.getWorkspaceFolder(file) ? file : this._from;
		const uri = from && repositoryOf(from.toString(), this._repositories.get());
		if (uri !== undefined) {
			this._select(uri);
		}
	}

	private _select(uri: string | undefined): void {
		const selected = uri === undefined ? {} : { uri };
		this._selected.set(selected, undefined);
		this._storageService.store(projectKey, JSON.stringify(selected), StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}

	private _nameOf(uri: string): string {
		const resource = URI.parse(uri);
		const folder = this._workspaceService.getWorkspaceFolder(resource);
		return folder?.uri.toString() === uri ? folder.name : basename(resource);
	}

	private _nameOfEverything(repositories: ReadonlySet<string>): string {
		const { folders } = this._workspaceService.getWorkspace();
		if (folders.length !== 1) {
			return localize('allFolders', "All Folders");
		}
		// Not the same name as the repository without those inside of it.
		return repositories.size > 1 && repositories.has(folders[0].uri.toString()) ? localize('everythingIn', "{0} (Everything)", folders[0].name) : folders[0].name;
	}

	// --- choosing

	async choose(): Promise<void> {
		// Anew each time: a repository can have been cloned meanwhile.
		const finding = CommandsRegistry.getCommand(projectsCommand) ? this._find().catch(error => {
			this._logService.warn('[coreView] the repositories are not known', error);
			return undefined;
		}) : Promise.resolve(undefined);
		const picked = await this._quickInputService.pick(finding.then(() => this._items()), {
			placeHolder: localize('chooseProject', "The project that the views show and AI Assist reads"),
			matchOnDescription: true,
		});
		if (!picked) {
			return;
		}
		if (!picked.isFolderPick) {
			this._select(picked.uri);
			return;
		}
		const folder = await this._quickInputService.pick(finding.then(found => this._folderItems(found)), {
			placeHolder: localize('chooseFolder', "The folder to show and read"),
		});
		if (folder) {
			this._select(folder.uri);
		}
	}

	private _items(): (IProjectItem | IQuickPickSeparator)[] {
		const { folders } = this._workspaceService.getWorkspace();
		const repositories = [...this._repositories.get()].filter(uri => this._workspaceService.getWorkspaceFolder(URI.parse(uri)));
		// A single repository that is the opened folder is everything that is open.
		const isEverything = repositories.length === 1 && folders.length === 1 && folders[0].uri.toString() === repositories[0];
		const shown = isEverything ? [] : repositories.map(uri => this._itemOf(uri)).sort((a, b) => a.label.localeCompare(b.label));
		const current = this.current.get().uri;
		if (current !== undefined && !this._repositories.get().has(current)) {
			shown.push(this._itemOf(current));
		}
		return [
			...shown,
			this._itemOf(undefined),
			{ type: 'separator' },
			{ label: localize('otherFolder', "Choose Another Folder…"), iconClass: ThemeIcon.asClassName(Codicon.folder), isFolderPick: true },
		];
	}

	private _itemOf(uri: string | undefined): IProjectItem {
		const repositories = this._repositories.get();
		const project = new CoreProject(uri, '', repositories);
		const changes = this._reviewService.pendingFiles.get().filter(file => project.contains(file.uri.toString())).reduce((sum, file) => sum + file.hunks.get().length, 0);
		const path = uri === undefined ? localize('everything', "Everything that is open") : this._pathOf(uri);
		const label = uri !== undefined ? this._nameOf(uri) : this._nameOfEverything(repositories);
		const isCurrent = this.current.get().uri === uri;
		return {
			id: uri ?? '',
			label,
			iconClass: ThemeIcon.asClassName(uri === undefined ? Codicon.rootFolder : repositories.has(uri) ? Codicon.repo : Codicon.folder),
			description: [
				...(path && path !== label ? [path] : []),
				...(changes === 1 ? [localize('oneChange', "1 AI change")] : changes ? [localize('changes', "{0} AI changes", changes)] : []),
				...(isCurrent ? [localize('current', "current")] : []),
			].join(' · '),
			uri,
		};
	}

	private _pathOf(uri: string): string {
		const resource = URI.parse(uri);
		const folder = this._workspaceService.getWorkspaceFolder(resource);
		return folder?.uri.toString() === uri ? '' : this._labelService.getUriLabel(resource, { relative: true });
	}

	private _folderItems(found: IFoundProjects | undefined): IProjectItem[] {
		const current = this.current.get().uri;
		return (found?.folders ?? []).map(components => URI.revive(components).toString()).filter(uri => uri !== current && !this._workspaceService.getWorkspace().folders.some(folder => folder.uri.toString() === uri))
			.map((uri): IProjectItem => ({ label: this._pathOf(uri), iconClass: ThemeIcon.asClassName(Codicon.folder), uri }))
			.sort((a, b) => a.label.localeCompare(b.label));
	}
}
