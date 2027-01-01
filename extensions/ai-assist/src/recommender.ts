/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { openCurrent } from './documents';
import { selectModel } from './inlineEdit';
import { agentLoop, friendly, isCancellation, ToolInput } from './model';
import { isNotebook } from './notebooks';
import { Projects, Scope } from './projects';
import { recommendMessage, recommendPrompt } from './prompts';
import { ReadFiles, withoutChat } from './readFiles';
import { parsePlaces } from './ruleCheck';
import { Settings } from './settings';
import { SymbolMap } from './symbolMap';
import { maxRecommended, recommendTools } from './toolDefinitions';
import { WorkspaceTools } from './tools';

// Has the model for summaries find the important code of a project, for the algorithm view of the workbench
// (src/vs/workbench/contrib/coreView/browser/algorithmViewPane.ts). The user chooses what of it is marked.

/** Code that is marked already, as the workbench tells it. */
export interface KnownCode {
	readonly uri: Parameters<typeof vscode.Uri.from>[0];
	readonly startLine: number;
	readonly endLine: number;
	readonly note?: string;
}

interface Recommended {
	readonly uri: vscode.Uri;
	readonly startLine: number;
	readonly endLine: number;
	readonly title: string;
	readonly reason: string;
	/** The lines as the model saw them. */
	readonly code: string;
}

const documentPatterns = ['**/*.{md,mdx,rst,adoc,tex}', '**/{README,Readme,readme}{,.txt}'];
const readmeName = /(^|\/)readme(\.(md|mdx|rst|adoc|txt))?$/i;
/** Longest text taken from a README. The model reads the rest itself when it needs it. */
const maxReadmeLength = 20_000;
/** How many of the other documents are named. */
const maxDocuments = 100;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const linesOf = (document: vscode.TextDocument, startLine: number, endLine: number) => document.getText(document.validateRange(new vscode.Range(startLine - 1, 0, endLine - 1, Number.MAX_SAFE_INTEGER)));

export class Recommender {

	private isRunning = false;

	constructor(private readonly settings: Settings, private readonly tools: WorkspaceTools, private readonly symbols: SymbolMap, private readonly projects: Projects) { }

	/** Has the model recommend code besides `known`, and marks what the user chooses of it. */
	async run(known: readonly KnownCode[]): Promise<void> {
		if (this.isRunning) {
			vscode.window.showInformationMessage(vscode.l10n.t("Important code is being recommended already."));
			return;
		}
		if (!vscode.workspace.workspaceFolders?.length) {
			vscode.window.showInformationMessage(vscode.l10n.t("Open a folder to find its important code."));
			return;
		}
		this.isRunning = true;
		try {
			if (!this.settings.summaryModel && !await selectModel(this.settings, 'summary')) {
				return;
			}
			const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Looking for important code"), cancellable: true },
				(progress, token) => this.find(known, message => progress.report({ message }), token).catch(error => {
					if (isCancellation(error) || token.isCancellationRequested) {
						return undefined;
					}
					throw error;
				}));
			if (!found) {
				return;
			}
			if (found.length) {
				await this.choose(found);
			} else {
				vscode.window.showInformationMessage(vscode.l10n.t("The model found no other important code."));
			}
		} catch (error) {
			vscode.window.showErrorMessage(vscode.l10n.t("No important code could be recommended: {0}", friendly(error)));
		} finally {
			this.isRunning = false;
		}
	}

	private async find(known: readonly KnownCode[], onProgress: (message: string) => void, token: vscode.CancellationToken): Promise<readonly Recommended[]> {
		const pick = await this.settings.resolveSummaryModel();
		const scope = await this.projects.scope();
		const [workspace, symbolMap, documents] = await Promise.all([this.tools.describe(scope), this.symbols.forMessage(scope), this.documents(scope, token)]);
		const marked = known.map(({ uri, ...rest }) => ({ ...rest, uri: vscode.Uri.from(uri) }));
		const files = new ReadFiles(this.tools, token, scope);
		let found: readonly Recommended[] | undefined;
		await agentLoop({
			pick,
			system: recommendPrompt,
			workspace: [workspace, ...(symbolMap ? [symbolMap] : [])].join('\n\n'),
			turns: [{
				role: 'user',
				content: recommendMessage({
					...documents,
					marked: marked.map(({ uri, startLine, endLine, note }) => `${this.tools.display(uri)}:${startLine}-${endLine}${note ? ` ${oneLine(note)}` : ''}`),
				}),
			}],
			tools: () => recommendTools,
			maxRounds: this.settings.maxToolRounds,
			runTool: async (name, input) => {
				if (name === 'recommend_code') {
					const places = await this.check(input, marked, files);
					if (typeof places === 'string') {
						return { ok: false, text: places };
					}
					found = places;
					return { ok: true, text: 'Noted.' };
				}
				if (name === 'read_file') {
					onProgress(vscode.l10n.t("Reading {0}", String(input.path)));
				}
				return files.inspect(name, input);
			},
			...withoutChat,
		}, token);
		if (!found) {
			throw new Error(vscode.l10n.t("The model ended without a recommendation. Try again, or choose another model for summaries."));
		}
		return found;
	}

	/** What the project says about itself. */
	private async documents(scope: Scope, token: vscode.CancellationToken): Promise<{ readonly readmes: { readonly path: string; readonly text: string }[]; readonly documents: string[] }> {
		const depth = (uri: vscode.Uri) => uri.path.split('/').length;
		const uris = (await this.tools.files(documentPatterns, 1000, token, scope)).sort((a, b) => depth(a) - depth(b) || a.path.localeCompare(b.path));
		const roots = scope.current ? [scope.current] : (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri);
		const isMain = (uri: vscode.Uri) => readmeName.test(uri.path) && roots.some(root => vscode.Uri.joinPath(uri, '..').toString() === vscode.Uri.joinPath(root, '.').toString());
		return {
			readmes: await Promise.all(uris.filter(isMain).map(async uri => ({ path: this.tools.display(uri), text: await this.tools.fileText(uri, maxReadmeLength) }))),
			documents: uris.filter(uri => !isMain(uri)).slice(0, maxDocuments).map(uri => this.tools.display(uri)),
		};
	}

	/** The places that the model recommends, or what to tell it when they cannot be taken. Throws like `parsePlaces`. */
	private async check(input: ToolInput, marked: readonly { readonly uri: vscode.Uri; readonly startLine: number; readonly endLine: number }[], files: ReadFiles): Promise<readonly Recommended[] | string> {
		const places = input.places as readonly Record<string, string>[];
		if (places.length > maxRecommended) {
			return `These are ${places.length} places. Recommend only the ${maxRecommended} most important ones.`;
		}
		const found: Recommended[] = [];
		for (const place of places) {
			const lines = parsePlaces(place.place);
			if (lines.length !== 1) {
				return `"${place.place}" is not one place. Give each as path:first-last.`;
			}
			const [{ path, startLine, endLine }] = lines;
			const [title, reason] = [oneLine(place.title), oneLine(place.reason)];
			if (!title || !reason) {
				return `${path}:${startLine}-${endLine} needs a title and a reason.`;
			}
			const document = await files.documentOf(path, endLine);
			if (typeof document === 'string') {
				return document;
			}
			const { uri } = document;
			if (isNotebook(uri)) {
				return `${path} is a notebook, of which no code can be marked. Leave it out.`;
			}
			const other = [...marked, ...found].find(other => other.uri.toString() === uri.toString() && other.startLine <= endLine && startLine <= other.endLine);
			if (other) {
				return `${path}:${startLine}-${endLine} overlaps with ${path}:${other.startLine}-${other.endLine}, which is ${found.includes(other as Recommended) ? 'in the list' : 'marked'} already.`;
			}
			found.push({ uri, startLine, endLine, title, reason, code: linesOf(document, startLine, endLine) });
		}
		return found;
	}

	private async choose(found: readonly Recommended[]): Promise<void> {
		const picked = await vscode.window.showQuickPick(
			found.map(place => ({ label: place.title, description: `${this.tools.display(place.uri)}:${place.startLine}-${place.endLine}`, detail: place.reason, picked: true, place })),
			{ canPickMany: true, ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true, title: vscode.l10n.t("Recommended Important Code"), placeHolder: vscode.l10n.t("Choose what to add to the algorithm view") },
		);
		const changed: string[] = [];
		for (const { description, place: { uri, startLine, endLine, title, reason, code } } of picked ?? []) {
			// The user can have taken a while to choose.
			const document = await openCurrent(uri);
			if (linesOf(document, startLine, endLine) !== code) {
				changed.push(description);
			} else if (!await vscode.commands.executeCommand<boolean>('_coreView.addMark', uri, startLine, endLine, `${title}: ${reason}`)) {
				// The workbench told why.
				return;
			}
		}
		if (changed.length) {
			vscode.window.showWarningMessage(vscode.l10n.t("Not added, because the code changed in the meantime: {0}", changed.join(', ')));
		}
	}
}
