/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import type { API, GitExtension, Repository, Status } from '../../git/src/api/git';
import { complete, friendly, isCancellation } from './model';
import { commitMessage, commitPrompt } from './prompts';
import { readRules, rulesFolders } from './rules';
import { Settings } from './settings';
import { cleanOutput, shortenDiff } from './textEdits';

/** Longest diff sent to the model, in characters. */
const maxDiffLength = 100_000;
/** `Status.UNTRACKED` of the git extension, which only exports the type. */
const untrackedStatus: Status.UNTRACKED = 7;
const recentMessages = 10;
/** Longest part of an earlier message sent as an example. */
const maxMessageLength = 600;

/** What was written into the boxes, by the root of the repository, to tell it from what the user wrote. */
const generated = new Map<string, string>();

async function gitApi(): Promise<API> {
	const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
	const git = await extension?.activate();
	if (!git?.enabled) {
		throw new Error(vscode.l10n.t("Git is not available here."));
	}
	return git.getAPI(1);
}

/** The repository at `root`, else the one of the open file, else the one selected in Source Control. */
function pickRepository(git: API, root: vscode.Uri | undefined): Repository {
	const active = vscode.window.activeTextEditor?.document.uri;
	const found = (root && git.getRepository(root))
		?? (active && git.getRepository(active))
		?? git.repositories.find(repository => repository.ui.selected)
		?? git.repositories[0];
	if (!found) {
		throw new Error(vscode.l10n.t("There is no git repository in this folder."));
	}
	return found;
}

/** The changes the next commit takes: the staged ones or, with nothing staged, all of them. */
async function changesOf(repository: Repository): Promise<{ readonly files: string[]; readonly diff: string }> {
	// A command in a terminal may have staged something a moment ago.
	await repository.status();
	const { indexChanges, workingTreeChanges, untrackedChanges } = repository.state;
	const isStaged = indexChanges.length > 0;
	const name = (uri: vscode.Uri) => path.relative(repository.rootUri.fsPath, uri.fsPath).replace(/\\/g, '/');
	const untracked = isStaged ? [] : [...untrackedChanges, ...workingTreeChanges.filter(change => change.status === untrackedStatus)];
	const changes = isStaged ? indexChanges : workingTreeChanges.filter(change => change.status !== untrackedStatus);
	return {
		files: [
			...changes.map(change => change.renameUri && name(change.renameUri) !== name(change.originalUri)
				? `${name(change.originalUri)} -> ${name(change.renameUri)}`
				: name(change.uri)),
			...untracked.map(change => `${name(change.uri)} (new, not in the diff)`),
		],
		diff: await repository.diff(isStaged),
	};
}

async function write(settings: Settings, repository: Repository, token: vscode.CancellationToken): Promise<void> {
	const { files, diff } = await changesOf(repository);
	if (!files.length && !diff.trim()) {
		vscode.window.showInformationMessage(vscode.l10n.t("There are no changes to describe."));
		return;
	}
	const pick = await settings.resolve('edit');
	const before = repository.inputBox.value;
	const root = repository.rootUri.toString();
	const folders = vscode.workspace.getWorkspaceFolder(repository.rootUri) ? rulesFolders(repository.rootUri) : [{ uri: repository.rootUri }];
	const [rules, recent] = await Promise.all([
		readRules(folders, settings.globalRules, uri => vscode.workspace.asRelativePath(uri)),
		// A repository without commits has no log.
		repository.log({ maxEntries: recentMessages, maxParents: 1 }).catch(() => []),
	]);
	const message = cleanOutput(await complete(pick, commitPrompt, commitMessage({
		rules: rules?.text,
		recent: recent.map(commit => commit.message.trim().slice(0, maxMessageLength)),
		files,
		diff: shortenDiff(diff, maxDiffLength),
		notes: before === generated.get(root) ? '' : before.trim(),
	}), token)).trim();
	if (token.isCancellationRequested) {
		return;
	}
	if (!message) {
		throw new Error(vscode.l10n.t("The model returned an empty answer."));
	}
	if (repository.inputBox.value !== before) {
		// The user went on writing.
		const use = vscode.l10n.t("Replace");
		if (await vscode.window.showInformationMessage(vscode.l10n.t("The commit message is ready, but you wrote in the box meanwhile. Replace what is there?"), use) !== use) {
			return;
		}
	}
	generated.set(root, message);
	repository.inputBox.value = message;
}

/**
 * Writes a message for the staged changes into the commit box of Source Control. `token` comes with the
 * button of the box, which turns into a stop button; anywhere else a notification shows the progress.
 */
export async function generateCommitMessage(settings: Settings, root?: vscode.Uri, token?: vscode.CancellationToken): Promise<void> {
	try {
		const repository = pickRepository(await gitApi(), root);
		if (token) {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl }, () => write(settings, repository, token));
		} else {
			await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Writing the commit message…"), cancellable: true },
				(_, cancelled) => write(settings, repository, cancelled),
			);
		}
	} catch (err) {
		if (!isCancellation(err) && !token?.isCancellationRequested) {
			vscode.window.showErrorMessage(friendly(err));
		}
	}
}
