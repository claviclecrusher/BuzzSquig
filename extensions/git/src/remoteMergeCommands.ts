/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { commands, Disposable, l10n, ProgressLocation, window, workspace } from 'vscode';
import { Model } from './model';
import { MergeChangedError, MergeOutcome, MergeResult, MergeSession, RemoteMerge, RunGit } from './remoteMerge';
import { Repository } from './repository';
import { isDescendant } from './util';

// Leads from the button in Source Control to the tab that compares and merges, which is in the workbench
// (src/vs/workbench/contrib/gitMerge), and carries out what is decided there.

/** An answer for the tab: errors of commands lose everything but their message on the way. */
type Answer<T> = { readonly value: T; readonly error?: undefined } | { readonly error: string; readonly isChanged?: boolean };

export class RemoteMergeCommands {

	private readonly merges = new Map<string, { readonly repository: Repository; readonly merge: RemoteMerge }>();
	private readonly disposables: Disposable[] = [];

	constructor(private readonly model: Model) {
		const register = (name: string, run: (...args: never[]) => unknown) => this.disposables.push(commands.registerCommand(`_git.remoteMerge.${name}`, run));
		register('compare', (root: string) => this.answer(async () => this.compare(this.repositoryAt(root))));
		register('apply', (root: string, id: string, results: readonly MergeResult[]) => this.answer(() => this.apply(root, id, results)));
		register('continueRebase', (root: string) => this.answer(() => this.continueRebase(this.repositoryAt(root))));
		register('undo', (root: string) => this.answer(() => this.undo(this.repositoryAt(root))));
		register('stop', (root: string, id: string) => {
			if (this.merges.get(root)?.merge.session?.id === id) {
				this.merges.delete(root);
			}
		});
		register('diffs', (root: string) => this.mergeAt(root).diffs());
		register('text', (root: string, file: string) => this.mergeAt(root).previewText(file));
		register('files', (root: string) => this.mergeAt(root).previewFiles());
		register('search', (root: string, query: string, isRegex: boolean, isCaseSensitive: boolean) => this.mergeAt(root).previewSearch(query, isRegex, isCaseSensitive));
		register('blob', (root: string, oid: string) => this.mergeAt(root).blobText(oid));
	}

	dispose(): void {
		this.disposables.forEach(disposable => disposable.dispose());
	}

	/** Gets what is on the remote and shows both sides next to each other. Changes no file. */
	async open(repository: Repository): Promise<void> {
		const answer = await window.withProgress({ location: ProgressLocation.SourceControl }, () => this.answer(() => this.compare(repository)));
		if (answer.error !== undefined) {
			window.showErrorMessage(answer.error);
		} else if (answer.value) {
			await commands.executeCommand('_gitMerge.open', answer.value);
		}
	}

	/** Undefined when there is nothing to merge or the user does not want to save. */
	private async compare(repository: Repository): Promise<MergeSession | undefined> {
		if (!await this.saveFiles(repository)) {
			return undefined;
		}
		const isWithin = repository.mergeChanges.length > 0;
		if (!isWithin) {
			if (!repository.HEAD?.name || !repository.HEAD.upstream) {
				throw new Error(l10n.t('This branch is not connected to a branch on a remote.'));
			}
			await repository.fetchDefault();
		}
		const merge = new RemoteMerge(repository.root, repository.dotGit.path, runGit(repository));
		const session = await merge.start();
		if (!session) {
			window.showInformationMessage(l10n.t('There is nothing new on the remote.'));
			return undefined;
		}
		this.merges.set(repository.root, { repository, merge });
		return session;
	}

	private async apply(root: string, id: string, results: readonly MergeResult[]): Promise<MergeOutcome | undefined> {
		const { repository, merge } = this.merges.get(root) ?? {};
		if (!repository || !merge) {
			throw new MergeChangedError();
		}
		if (!await this.saveFiles(repository)) {
			return undefined;
		}
		const outcome = await repository.remoteMerge(() => merge.apply(id, results));
		this.merges.delete(root);
		return outcome;
	}

	/** Has git go on with a rebase. With the next conflicts when there are some, and undefined when the user does not want to save. */
	private async continueRebase(repository: Repository): Promise<{ readonly isStopped: boolean; readonly session?: MergeSession } | undefined> {
		if (!await this.saveFiles(repository)) {
			return undefined;
		}
		const merge = new RemoteMerge(repository.root, repository.dotGit.path, runGit(repository));
		const result = await repository.remoteMerge(() => merge.continueRebase());
		return { isStopped: result === 'stopped', session: result === 'conflicts' ? await this.compare(repository) : undefined };
	}

	private async undo(repository: Repository): Promise<void> {
		if (await this.saveFiles(repository)) {
			await repository.remoteMerge(() => new RemoteMerge(repository.root, repository.dotGit.path, runGit(repository)).undo());
		}
	}

	/** Only what is on disk is compared. */
	private async saveFiles(repository: Repository): Promise<boolean> {
		const documents = workspace.textDocuments.filter(document => document.isDirty && document.uri.scheme === 'file' && isDescendant(repository.root, document.uri.fsPath));
		if (!documents.length) {
			return true;
		}
		const save = l10n.t('Save All and Continue');
		const message = documents.length === 1 ? l10n.t('A file has unsaved changes. It has to be saved first.') : l10n.t('{0} files have unsaved changes. They have to be saved first.', documents.length);
		return await window.showWarningMessage(message, { modal: true }, save) === save
			&& (await Promise.all(documents.map(document => document.save()))).every(isSaved => isSaved);
	}

	private async answer<T>(run: () => Promise<T>): Promise<Answer<T>> {
		try {
			return { value: await run() };
		} catch (error) {
			if (error instanceof MergeChangedError) {
				return { error: l10n.t('Your files or the branch changed in the meantime.'), isChanged: true };
			}
			return { error: (error.stderr || error.message || String(error)).trim() };
		}
	}

	private repositoryAt(root: string): Repository {
		const repository = this.model.repositories.find(repository => repository.root === root);
		if (!repository) {
			throw new Error(l10n.t('The repository is not open any more.'));
		}
		return repository;
	}

	private mergeAt(root: string): RemoteMerge {
		const found = this.merges.get(root);
		if (!found) {
			throw new Error('There is no merge going on.');
		}
		return found.merge;
	}
}

export function runGit(repository: Pick<Repository, 'root' | 'spawnGit'>): RunGit {
	return (args, options) => new Promise((resolve, reject) => {
		const { input, env, codes = [0] } = options ?? {};
		const child = repository.spawnGit([...args], { cwd: repository.root, env, stdio: 'pipe' });
		const output: Buffer[] = [];
		const problem: Buffer[] = [];
		child.stdout!.on('data', (data: Buffer) => output.push(data));
		child.stderr!.on('data', (data: Buffer) => problem.push(data));
		child.on('error', reject);
		child.on('close', (code: number | null) => codes.includes(code ?? -1)
			? resolve(Buffer.concat(output))
			: reject(Object.assign(new Error(`git ${args[0]} failed (${code})`), { stderr: Buffer.concat(problem).toString('utf8') })));
		child.stdin!.end(input ?? '');
	});
}
