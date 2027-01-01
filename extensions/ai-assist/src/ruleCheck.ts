/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { agentLoop, friendly, isCancellation, ToolInput, ToolOutcome } from './model';
import { Projects, Scope } from './projects';
import { ruleCheckMessage, ruleCheckPrompt } from './prompts';
import { ModelPick, Settings } from './settings';
import { SymbolMap } from './symbolMap';
import { ruleCheckTools } from './toolDefinitions';
import { WorkspaceTools } from './tools';

// Finds the code that belongs to the rules of a project and judges whether it keeps to them, for the comparison
// view of the workbench (src/vs/workbench/contrib/coreView/browser/coreComparisonService.ts), which keeps the result.

type UriParts = Parameters<typeof vscode.Uri.from>[0];

interface Lines {
	readonly uri: UriParts;
	readonly startLine: number;
	readonly endLine: number;
}

/** A rule as the workbench asks about it. */
export interface RuleRequest {
	readonly id: string;
	readonly folder: UriParts;
	readonly rule: string;
	readonly section?: string;
	readonly isPartial: boolean;
	readonly blocks: readonly { readonly title: string; readonly isChanged: boolean; readonly places: readonly (Lines & { readonly isByUser: boolean })[] }[];
	readonly excluded: readonly Lines[];
}

interface FoundBlock {
	readonly title: string;
	readonly verdict: string;
	readonly reason: string;
	readonly places: readonly Lines[];
}

/** More rules at once make the model skip some; with fewer it reads the same files again and again. */
const rulesPerRequest = 6;
/** How many requests run at the same time. The Connector keeps four sessions, so one is left for the chat. */
const parallelRequests = 3;
const verdicts = ['kept', 'broken', 'unclear'];

/** The places in `text`, one on each line as path:first-last. Throws at one that is none. */
export function parsePlaces(text: string): { readonly path: string; readonly startLine: number; readonly endLine: number }[] {
	return text.split('\n').map(line => line.trim()).filter(line => line).map(line => {
		const { path, first, last } = /^(?<path>.+?):(?<first>\d+)(?:-(?<last>\d+))?$/.exec(line)?.groups ?? {};
		const [startLine, endLine] = [Number(first), Number(last ?? first)];
		if (!path || startLine < 1 || endLine < startLine) {
			throw new Error(`"${line}" is not a place. Write each on its own line as path:first-last.`);
		}
		return { path, startLine, endLine };
	});
}

export class RuleChecker implements vscode.Disposable {

	private source: vscode.CancellationTokenSource | undefined;

	constructor(
		private readonly settings: Settings,
		private readonly tools: WorkspaceTools,
		private readonly symbols: SymbolMap,
		private readonly projects: Projects,
		/** Whether the assistant is at work in the chat, where it may be changing the code. */
		private readonly isBusy: () => boolean,
	) { }

	/** Checks `rules` and reports each as soon as it is done. `missing` are those without an answer. */
	async run(rules: readonly RuleRequest[], isAutomatic: boolean): Promise<{ readonly isBusy?: boolean; readonly isStopped?: boolean; readonly missing: number }> {
		if (this.source || isAutomatic && this.isBusy()) {
			return { isBusy: true, missing: rules.length };
		}
		const source = this.source = new vscode.CancellationTokenSource();
		const reported = new Set<string>();
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: vscode.l10n.t("Checking the rules") }, async () => {
				const pick = await this.settings.resolve('chat');
				const scope = await this.projects.scope();
				const [workspace, symbolMap] = await Promise.all([this.tools.describe(scope), this.symbols.forMessage(scope)]);
				const context = [workspace, ...(symbolMap ? [symbolMap] : [])].join('\n\n');
				const groups: RuleRequest[][] = [];
				for (let start = 0; start < rules.length; start += rulesPerRequest) {
					groups.push(rules.slice(start, start + rulesPerRequest));
				}
				const queue = groups[Symbol.iterator]();
				let failure: { readonly error: unknown } | undefined;
				// A local model answers one request at a time anyway.
				await Promise.all(Array.from({ length: pick.provider === 'local' ? 1 : parallelRequests }, async () => {
					for (const group of queue) {
						// Those that run already are finished, because they are paid for.
						if (failure || source.token.isCancellationRequested) {
							return;
						}
						try {
							await this.check(pick, context, scope, group, id => reported.add(id), source.token);
						} catch (error) {
							failure ??= { error };
						}
					}
				}));
				if (failure) {
					throw (failure as { readonly error: unknown }).error;
				}
			});
		} catch (error) {
			if (isCancellation(error) || source.token.isCancellationRequested) {
				return { isStopped: true, missing: 0 };
			}
			throw new Error(friendly(error));
		} finally {
			this.source = undefined;
			source.dispose();
		}
		return { missing: rules.length - reported.size };
	}

	stop(): void {
		this.source?.cancel();
	}

	dispose(): void {
		this.stop();
	}

	private async check(pick: ModelPick, workspace: string, scope: Scope, rules: readonly RuleRequest[], onReport: (id: string) => void, token: vscode.CancellationToken): Promise<void> {
		const placeOf = ({ uri, startLine, endLine }: Lines) => `${this.tools.display(vscode.Uri.from(uri))}:${startLine}-${endLine}`;
		/** What the files were when the model read them. */
		const read = new Map<string, string>();
		await agentLoop({
			pick,
			system: ruleCheckPrompt,
			workspace,
			turns: [{
				role: 'user',
				content: ruleCheckMessage(rules.map(({ rule, section, isPartial, blocks, excluded }) => ({
					rule,
					section,
					onlyChanged: isPartial,
					blocks: blocks.map(({ title, isChanged, places }) => ({ title, isChanged, places: places.map(place => ({ place: placeOf(place), isByUser: place.isByUser })) })),
					notWanted: excluded.map(placeOf),
				}))),
			}],
			tools: () => ruleCheckTools,
			maxRounds: this.settings.maxToolRounds,
			runTool: async (name, input) => {
				if (name === 'report_rule') {
					const outcome = await this.report(rules, input, read);
					if (outcome.ok) {
						onReport(rules[Number(input.rule) - 1].id);
					}
					return outcome;
				}
				const outcome = await this.tools.inspect(name, input, token, scope);
				if (name === 'read_file' && outcome?.ok) {
					const uri = this.tools.resolve(String(input.path));
					read.set(uri.toString(), (await vscode.workspace.openTextDocument(uri)).getText());
				}
				return outcome ?? { ok: false, text: `Unknown tool: ${name}` };
			},
			takeMessage: () => undefined,
			takeNote: () => undefined,
			onText: () => { },
			onProgress: () => { },
			onStatus: () => { },
			onNotice: () => { },
			onUsage: () => { },
		}, token);
	}

	private async report(rules: readonly RuleRequest[], input: ToolInput, read: ReadonlyMap<string, string>): Promise<ToolOutcome> {
		const rule = rules[Number(input.rule) - 1];
		if (!rule) {
			return { ok: false, text: `There is no rule ${input.rule}. They are numbered from 1 to ${rules.length}.` };
		}
		const folder = vscode.Uri.from(rule.folder).toString();
		const found: FoundBlock[] = [];
		for (const { title, verdict, reason, places } of input.blocks as readonly Record<string, string>[]) {
			if (!title.trim() || !verdicts.includes(verdict)) {
				return { ok: false, text: `Each block needs a title, and as its verdict one of ${verdicts.join(', ')}.` };
			}
			const lines: Lines[] = [];
			for (const { path, startLine, endLine } of parsePlaces(places)) {
				const uri = this.tools.resolve(path);
				const before = read.get(uri.toString());
				if (before === undefined) {
					return { ok: false, text: `Read ${path} before you report code of it.` };
				}
				const document = await vscode.workspace.openTextDocument(uri);
				if (document.getText() !== before) {
					return { ok: false, text: `${path} changed since you read it. Read it again, then report the rule.` };
				}
				if (endLine > document.lineCount) {
					return { ok: false, text: `${path} has only ${document.lineCount} lines.` };
				}
				if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder) {
					return { ok: false, text: `${path} is not in the project of this rule.` };
				}
				lines.push({ uri, startLine, endLine });
			}
			if (!lines.length) {
				return { ok: false, text: `The block "${title}" has no places. Give the code it is about, or leave the block out.` };
			}
			found.push({ title: title.replace(/\s+/g, ' ').trim(), verdict, reason: reason.replace(/\s+/g, ' ').trim(), places: lines });
		}
		await vscode.commands.executeCommand('_coreView.ruleChecked', rule.id, found);
		return { ok: true, text: 'Noted.' };
	}
}
