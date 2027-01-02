/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as vscode from 'vscode';
import { isInFolder, mentions, ownerOf, pathsIn } from './projectPaths';

// Which part of the opened folders the assistant reads: the project that the user chose for the views, and the
// others that they name. The workbench keeps the choice (src/vs/workbench/contrib/coreView/browser/coreProjectService.ts).

type UriParts = Parameters<typeof vscode.Uri.from>[0];

/** What the workbench tells. */
interface CurrentProject {
	/** Missing: everything that is open. */
	readonly uri?: UriParts;
	readonly name: string;
}

/** What a user wrote and attached. */
export interface Said {
	readonly text: string;
	/** The paths of attached files and folders. */
	readonly paths: readonly string[];
}

/** Files that say how to work in the opened folder, and the temporary ones of the assistant. They belong to every project. */
const shared = /^\.nazar\/(?:rules\.md$|tmp(?:\/|$))/;

/** What may be read for one message. */
export class Scope {

	constructor(
		/** The chosen project. Missing: everything that is open. */
		readonly current: vscode.Uri | undefined,
		/** What the user named besides it. */
		readonly named: readonly vscode.Uri[],
		private readonly repositories: ReadonlySet<string>,
		/** Other projects, which are not read. */
		readonly others: readonly vscode.Uri[],
	) { }

	contains(uri: vscode.Uri): boolean {
		if (!this.current) {
			return true;
		}
		const folder = vscode.workspace.getWorkspaceFolder(uri);
		if (folder && shared.test(uri.path.slice(folder.uri.path.length).replace(/^\//, ''))) {
			return true;
		}
		const file = uri.toString();
		return [this.current, ...this.named].some(root => isPartOf(file, root.toString(), this.repositories));
	}

	/** Whether a folder has something of it, such as the folder that has all projects. */
	touches(folder: vscode.Uri): boolean {
		return this.contains(folder) || [this.current!, ...this.named].some(root => isInFolder(root.toString(), folder.toString()));
	}
}

function isPartOf(file: string, root: string, repositories: ReadonlySet<string>): boolean {
	return isInFolder(file, root) && (!repositories.has(root) || ownerOf(file, repositories) === root);
}

/** The folders that `files` are in, up to the opened ones. */
function foldersOf(files: readonly vscode.Uri[]): vscode.Uri[] {
	const found = new Map<string, vscode.Uri>();
	for (const file of files) {
		const top = vscode.workspace.getWorkspaceFolder(file)?.uri;
		for (let folder = vscode.Uri.joinPath(file, '..'); top; folder = vscode.Uri.joinPath(folder, '..')) {
			const key = folder.toString();
			if (found.has(key)) {
				break;
			}
			found.set(key, folder);
			if (key === top.toString() || folder.path === '/') {
				break;
			}
		}
	}
	return [...found.values()];
}

/** A repository has the folder `.git`, and a submodule or a work tree a file of that name. */
async function isRepository(folder: vscode.Uri): Promise<boolean> {
	const git = vscode.Uri.joinPath(folder, '.git');
	try {
		await (folder.scheme === 'file' ? fs.promises.access(git.fsPath) : vscode.workspace.fs.stat(git));
		return true;
	} catch {
		return false;
	}
}

/** `uri` with the start of its folder in the workspace. On Windows the letter of the drive can be a capital in only one of them. */
export function asInWorkspace(uri: vscode.Uri): vscode.Uri {
	const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri;
	return !folder || !isInFolder(uri.toString(), folder.toString()) ? uri : folder.with({ path: folder.path + uri.path.slice(folder.path.length) });
}

export class Projects implements vscode.Disposable {

	private repositories: readonly vscode.Uri[] = [];
	private folders: readonly vscode.Uri[] = [];
	private current: CurrentProject | undefined;
	private asked: Promise<void> | undefined;
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly found = new vscode.EventEmitter<readonly vscode.Uri[]>();
	/** Tells which folders are repositories, when that is different. */
	readonly onDidFind = this.found.event;
	private readonly command: vscode.Disposable;

	constructor(private readonly listCode: () => Promise<readonly vscode.Uri[]>) {
		this.command = vscode.commands.registerCommand('_aiAssist.setProject', (project: CurrentProject) => this.set(project));
	}

	dispose(): void {
		this.command.dispose();
		this.changed.dispose();
		this.found.dispose();
	}

	private set(project: CurrentProject | undefined): void {
		this.current = project;
		this.changed.fire();
	}

	/** Waits until the chosen project is known. An editor without the views has none. */
	async ready(): Promise<void> {
		await (this.asked ??= Promise.resolve(vscode.commands.executeCommand<CurrentProject>('_coreView.project')).then(project => this.set(project), () => { }));
	}

	/** Looks for the repositories in the opened folders, by the folders that have code. */
	async find(): Promise<{ readonly repositories: readonly vscode.Uri[]; readonly folders: readonly vscode.Uri[] }> {
		await this.take(await this.listCode());
		return { repositories: this.repositories, folders: this.folders };
	}

	/** Takes over which files with code there are. */
	async take(files: readonly vscode.Uri[]): Promise<void> {
		const folders = foldersOf(files);
		const are = await Promise.all(folders.map(isRepository));
		const before = this.repositories.map(String).sort().join('\n');
		this.folders = folders;
		this.repositories = folders.filter((_, index) => are[index]);
		if (this.repositories.map(String).sort().join('\n') !== before) {
			this.found.fire(this.repositories);
			// Not there in an editor without the views.
			vscode.commands.executeCommand('_coreView.repositoriesChanged', this.repositories).then(undefined, () => { });
		}
	}

	get name(): string | undefined {
		return this.current?.name;
	}

	/** The folder of the chosen project, or undefined for everything that is open. */
	get folder(): vscode.Uri | undefined {
		return this.current?.uri && asInWorkspace(vscode.Uri.from(this.current.uri));
	}

	/** What may be read after the user said this, in one conversation. */
	async scope(said: readonly Said[] = []): Promise<Scope> {
		await this.ready();
		const current = this.folder;
		const repositories = new Set(this.repositories.map(String));
		if (!current) {
			return new Scope(undefined, [], repositories, []);
		}
		const isOther = (uri: vscode.Uri) => !isPartOf(uri.toString(), current.toString(), repositories);
		const others = this.projects().filter(isOther);
		const named = new Map<string, vscode.Uri>();
		const add = (uri: vscode.Uri) => named.set(uri.toString(), uri);
		for (const project of others) {
			if (said.some(({ text }) => this.names(project).some(name => mentions(text, name)))) {
				add(project);
			}
		}
		// The project of each file or folder that is attached or written as a path.
		for (const given of new Set(said.flatMap(({ text, paths }) => [...paths, ...pathsIn(text)]))) {
			const uri = await this.existing(given);
			if (uri && isOther(uri)) {
				add(others.filter(project => isPartOf(uri.toString(), project.toString(), repositories)).sort((a, b) => b.path.length - a.path.length)[0] ?? uri);
			}
		}
		return new Scope(current, [...named.values()], repositories, others.filter(({ path }) => ![...named.values()].some(uri => uri.path === path)));
	}

	/** The repositories, and the folders with code at the top that are in none. */
	private projects(): vscode.Uri[] {
		const repositories = new Set(this.repositories.map(String));
		const tops = new Set((vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.toString()));
		const loose = this.folders.filter(folder => tops.has(vscode.Uri.joinPath(folder, '..').toString()) && !ownerOf(folder.toString(), repositories));
		return [...this.repositories, ...loose];
	}

	/** What a user calls a project: its name, and its path in the opened folder when that says more. */
	private names(project: vscode.Uri): string[] {
		const name = project.path.slice(project.path.lastIndexOf('/') + 1);
		return [...new Set([vscode.workspace.getWorkspaceFolder(project)?.uri.toString() === project.toString() ? vscode.workspace.getWorkspaceFolder(project)!.name : name, name])].filter(name => name);
	}

	/** The project that `command` names and `scope` does not have. */
	namedIn(command: string, scope: Scope): vscode.Uri | undefined {
		return scope.others.find(project => this.names(project).some(name => mentions(command, name)));
	}

	private async existing(given: string): Promise<vscode.Uri | undefined> {
		const folders = vscode.workspace.workspaceFolders ?? [];
		const path = given.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
		const isAbsolute = /^(?:\/|[a-zA-Z]:\/)/.test(path);
		const named = folders.length > 1 ? folders.find(({ name }) => path === name || path.startsWith(`${name}/`)) : undefined;
		const uri = isAbsolute ? folders[0]?.uri.with({ path: vscode.Uri.file(path).path })
			: named ? vscode.Uri.joinPath(named.uri, path.slice(named.name.length)) : folders[0] && vscode.Uri.joinPath(folders[0].uri, path);
		if (!uri || !path || !vscode.workspace.getWorkspaceFolder(uri) || folders.some(folder => folder.uri.path === uri.path)) {
			return undefined;
		}
		return vscode.workspace.fs.stat(uri).then(() => uri, () => undefined);
	}
}
