/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { selectModel } from './inlineEdit';
import { complete, friendly, isCancellation } from './model';
import { summaryMessage, summaryPrompt } from './prompts';
import { Projects, Scope } from './projects';
import { ModelPick, Settings } from './settings';
import { readSummaries } from './summaryStore';
import { SymbolMap, Unsummarized } from './symbolMap';

// Has a model write the summaries of files, classes and functions in the symbol map: when the user presses the button, and by itself for what
// changed much when the user turned that on.

const partsPerRequest = 8;
/** Requests at the same time to a provider that answers many. A local server and the Connector get one. */
const parallelRequests = 4;
/** How often the summaries are kept while many are written. */
const saveInterval = 10_000;
/** How long the code has to rest before summaries are updated by themselves. */
const quietTime = 10_000;
/** More changed symbols than this at once, such as after a change of the branch, are left to the button. */
const maxAutomatic = 200;
/** More symbols than this are only summarized after a question, also by a model that costs nothing. */
const maxUnasked = 1000;

const costsMoney = ({ provider }: ModelPick) => provider === 'claude' || provider === 'openai';

/** About how many tokens the requests for `items` take. The request for a file also has the summaries of what is in it. */
const tokensOf = (items: readonly Unsummarized[]) => Math.ceil(items.reduce((sum, { part }) => sum + part.code.length + 350, 0) / 3.5);

/** What has no summary in the project. */
interface Missing {
	readonly scope: Scope;
	readonly symbols: readonly Unsummarized[];
	readonly files: readonly Unsummarized[];
}

export class Summarizer implements vscode.Disposable {
	private isRunning = false;
	/** Files that changed since the last automatic update. */
	private readonly changed = new Set<string>();
	/** Whether the user knows that the automatic update fails. */
	private isFailureKnown = false;
	private timer: NodeJS.Timeout | undefined;
	private readonly automatic = new vscode.CancellationTokenSource();
	private readonly listener: vscode.Disposable;

	constructor(private readonly settings: Settings, private readonly symbols: SymbolMap, private readonly projects: Projects) {
		symbols.keepSimilar(settings.summaryAutoUpdate);
		this.listener = symbols.onDidChange(names => {
			names.forEach(name => this.changed.add(name));
			this.schedule();
		});
	}

	/** Writes every summary of the project that is missing. */
	async run(): Promise<void> {
		if (this.isRunning) {
			vscode.window.showInformationMessage(vscode.l10n.t("The summaries are being written already."));
			return;
		}
		if (!vscode.workspace.workspaceFolders?.length) {
			vscode.window.showInformationMessage(vscode.l10n.t("Open a folder to summarize its code."));
			return;
		}
		if (!this.settings.summaryModel && !await selectModel(this.settings, 'summary')) {
			return;
		}
		this.isRunning = true;
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Code summaries"), cancellable: true }, async (progress, token) => {
				const pick = await this.settings.resolveSummaryModel();
				progress.report({ message: vscode.l10n.t("Reading the code…") });
				const found = await this.unsummarized(await this.projects.scope(), token);
				if (!found) {
					return;
				}
				const items = [...found.symbols, ...found.files];
				if (!items.length) {
					vscode.window.showInformationMessage(vscode.l10n.t("All summaries are up to date."));
					return;
				}
				if ((costsMoney(pick) || items.length > maxUnasked) && !await this.confirm(pick, found)) {
					return;
				}
				const missing = await this.writeAll(pick, found, token, done => progress.report({
					message: vscode.l10n.t("{0} of {1}", done.toLocaleString(), items.length.toLocaleString()), increment: partsPerRequest / items.length * 100,
				}));
				vscode.window.showInformationMessage(missing
					? vscode.l10n.t("{0} summaries written. The model left out {1}; press the button again for those.", items.length - missing, missing)
					: vscode.l10n.t("{0} summaries written.", items.length));
			});
		} catch (error) {
			if (!isCancellation(error)) {
				vscode.window.showErrorMessage(vscode.l10n.t("The summaries are not complete: {0}", friendly(error)));
			}
		} finally {
			this.isRunning = false;
			this.schedule();
		}
	}

	/** Everything of the project without a summary, or undefined when the user cancels. In a big project that takes minutes the first time. */
	private async unsummarized(scope: Scope, token: vscode.CancellationToken): Promise<Missing | undefined> {
		let listener: vscode.Disposable | undefined;
		const cancelled = new Promise<undefined>(resolve => listener = token.onCancellationRequested(() => resolve(undefined)));
		try {
			return await Promise.race([this.missing(scope, undefined, token), cancelled]);
		} finally {
			listener?.dispose();
		}
	}

	private async missing(scope: Scope, names?: readonly string[], token?: vscode.CancellationToken): Promise<Missing> {
		return { scope, symbols: await this.symbols.unsummarized(scope, names, token), files: await this.symbols.unsummarizedFiles(scope, names, token) };
	}

	private async confirm(pick: ModelPick, { symbols, files }: Missing): Promise<boolean> {
		const items = [...symbols, ...files];
		const start = vscode.l10n.t("Start");
		return await vscode.window.showInformationMessage(vscode.l10n.t("Summarize {0} functions and classes and {1} files with {2}?", symbols.length.toLocaleString(), files.length.toLocaleString(), pick.label), {
			modal: true, detail: costsMoney(pick)
				? vscode.l10n.t("It sends about {0} tokens of code, which costs money.", tokensOf(items).toLocaleString())
				: vscode.l10n.t("It takes {0} requests, one after the other. You can cancel at any time and go on later.", Math.ceil(items.length / partsPerRequest).toLocaleString()),
		}, start) === start;
	}

	/** Turns the automatic update on or off. */
	async setAutoUpdate(enabled: boolean): Promise<void> {
		if (enabled && !this.settings.summaryModel && !await selectModel(this.settings, 'summary')) {
			return;
		}
		await this.settings.setSummaryAutoUpdate(enabled);
	}

	/** After a change of the settings. */
	update(): void {
		this.symbols.keepSimilar(this.settings.summaryAutoUpdate);
		this.schedule();
	}

	private schedule(): void {
		clearTimeout(this.timer);
		if (this.settings.summaryAutoUpdate && this.settings.summaryModel && this.changed.size) {
			this.timer = setTimeout(() => this.runAutomatically(), quietTime);
		}
	}

	private async runAutomatically(): Promise<void> {
		// The first summaries are only written when the user asks for them. `run` calls `schedule` at its end.
		if (this.isRunning || !this.symbols.hasSummaries) {
			return;
		}
		this.isRunning = true;
		const names = [...this.changed];
		this.changed.clear();
		let failed: readonly string[] = [];
		try {
			const isOutdated = ({ store, part }: Unsummarized) => store.size > 0 && store.isOutdated(part, this.settings.summaryChangedPart);
			const { scope, symbols, files } = await this.missing(await this.projects.scope(), names);
			const outdated = { scope, symbols: symbols.filter(isOutdated), files: files.filter(isOutdated) };
			const count = outdated.symbols.length + outdated.files.length;
			this.symbols.summariesChanged();
			if (count > maxAutomatic) {
				vscode.window.showInformationMessage(vscode.l10n.t("{0} functions, classes and files changed at once. Update their summaries with the button below the input box of the chat.", count));
			} else if (count) {
				await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: vscode.l10n.t("Updating code summaries") }, async () =>
					this.writeAll(await this.settings.resolveSummaryModel(), outdated, this.automatic.token));
				this.isFailureKnown = false;
			}
		} catch (error) {
			failed = names;
			if (!isCancellation(error) && !this.isFailureKnown) {
				this.isFailureKnown = true;
				vscode.window.showWarningMessage(vscode.l10n.t("The code summaries could not be updated: {0}", friendly(error)));
			}
		} finally {
			this.isRunning = false;
			this.schedule();
			// With the next change, not at once: the model may be out of reach for long.
			failed.forEach(name => this.changed.add(name));
		}
	}

	/** The files come last: the model gets the summaries of what is in them. */
	private async writeAll(pick: ModelPick, { scope, symbols, files }: Missing, token: vscode.CancellationToken, onProgress?: (done: number) => void): Promise<number> {
		const missing = await this.write(pick, symbols, token, onProgress);
		const wanted = new Set(files.map(({ part }) => part.id));
		const withSummaries = files.length ? (await this.symbols.unsummarizedFiles(scope, files.map(({ name }) => name), token)).filter(({ part }) => wanted.has(part.id)) : [];
		return missing + await this.write(pick, withSummaries, token, done => onProgress?.(symbols.length + done));
	}

	/** Has the model write the summaries of `items` and keeps them, also those before a failure. Returns how many it left out. */
	private async write(pick: ModelPick, items: readonly Unsummarized[], token: vscode.CancellationToken, onProgress?: (done: number) => void): Promise<number> {
		const requests: (readonly Unsummarized[])[] = [];
		for (let start = 0; start < items.length; start += partsPerRequest) {
			requests.push(items.slice(start, start + partsPerRequest));
		}
		const queue = requests[Symbol.iterator]();
		let done = 0;
		let missing = 0;
		let saved = Date.now();
		let failure: { readonly error: unknown } | undefined;
		// One sentence for each function needs little thought.
		const writer: ModelPick = { ...pick, effort: 'low' };
		try {
			await Promise.all(Array.from({ length: costsMoney(pick) ? parallelRequests : 1 }, async () => {
				for (const request of queue) {
					if (failure) {
						return;
					}
					try {
						const summaries = readSummaries(await complete(writer, summaryPrompt, summaryMessage(request.map(({ part }) => part)), token), request.length);
						request.forEach(({ part, store }, index) => summaries[index] ? store.add(part, summaries[index]) : missing++);
					} catch (error) {
						failure ??= { error };
						return;
					}
					done += request.length;
					onProgress?.(done);
					if (Date.now() - saved > saveInterval) {
						saved = Date.now();
						await this.symbols.saveSummaries();
					}
				}
			}));
		} finally {
			await this.symbols.saveSummaries();
		}
		if (failure) {
			throw (failure as { readonly error: unknown }).error;
		}
		return missing;
	}

	dispose(): void {
		clearTimeout(this.timer);
		this.automatic.cancel();
		this.automatic.dispose();
		this.listener.dispose();
	}
}
