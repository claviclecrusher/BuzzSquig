/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { editorGlobs, splitGlobs } from './globs';
import { agentLoop, friendly, isCancellation, ToolInput, ToolOutcome } from './model';
import { mergeMessage, mergePrompt } from './prompts';
import { withoutChat } from './readFiles';
import { Settings } from './settings';
import { numberedLines, pathMatcher, placeOf, shortenDiff } from './textEdits';
import { maxLineLength, maxReadLines, mergeTools } from './toolDefinitions';

// Compares what the user and the remote changed, and proposes how to merge it, for the view of the workbench
// (src/vs/workbench/contrib/gitMerge). The git extension has the merged project (extensions/git/src/remoteMerge.ts).

type Content = { readonly text: string; readonly side?: undefined } | { readonly side: 'mine' | 'remote'; readonly text?: undefined };

/** What the workbench asks for. */
export interface ProposeRequest {
	readonly session: { readonly id: string; readonly root: string };
	readonly conflicts: readonly {
		readonly id: string;
		readonly path: string;
		readonly hasMine: boolean;
		readonly hasRemote: boolean;
		readonly line?: number;
		/** The lines of each side; undefined when the conflict is about the whole file. */
		readonly mine?: string;
		readonly base?: string;
		readonly remote?: string;
		readonly before?: string;
		readonly after?: string;
		readonly proposal?: { readonly content: Content };
	}[];
	/** One conflict to propose something else for. */
	readonly only?: { readonly id: string; readonly note: string };
}

/** Longest patch of each side, in characters. */
const maxDiffLength = 100_000;
const maxFound = 200;
const maxListed = 1000;
const maxLanguageSample = 300;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export class MergeAssist implements vscode.Disposable {

	/** What runs, by the merge it is for. */
	private readonly running = new Map<string, Set<vscode.CancellationTokenSource>>();

	constructor(private readonly settings: Settings, private readonly lastQuestion: () => string | undefined) { }

	dispose(): void {
		[...this.running.keys()].forEach(id => this.stop(id));
	}

	stop(id: string): void {
		this.running.get(id)?.forEach(source => source.cancel());
	}

	/** Reports each proposal to the workbench as soon as it is there. */
	async propose(request: ProposeRequest): Promise<{ readonly error?: string }> {
		const { id } = request.session;
		const source = new vscode.CancellationTokenSource();
		const sources = this.running.get(id) ?? new Set();
		this.running.set(id, sources.add(source));
		try {
			const isComplete = await this.run(request, source.token);
			return isComplete || source.token.isCancellationRequested ? {} : { error: vscode.l10n.t("The model ended without a proposal for every conflict. Try again, or choose another model in the chat.") };
		} catch (error) {
			return isCancellation(error) || source.token.isCancellationRequested ? {} : { error: friendly(error) };
		} finally {
			sources.delete(source);
			if (!sources.size) {
				this.running.delete(id);
			}
			source.dispose();
		}
	}

	private async run({ session: { id, root }, conflicts, only }: ProposeRequest, token: vscode.CancellationToken): Promise<boolean> {
		const pick = await this.settings.resolve('chat');
		const git = <T>(command: string, ...args: unknown[]) => vscode.commands.executeCommand<T>(`_git.remoteMerge.${command}`, root, ...args);
		const report = (report: object) => vscode.commands.executeCommand('_gitMerge.report', id, report);
		const diffs = await git<{ readonly mine: string; readonly remote: string }>('diffs');
		const again = only && { index: conflicts.findIndex(conflict => conflict.id === only.id), note: only.note };
		const proposed = new Set(conflicts.filter(({ proposal }) => proposal).map(({ id }) => id));
		let isAnswered = false;
		await agentLoop({
			pick,
			system: mergePrompt,
			workspace: '',
			turns: [{
				role: 'user',
				content: mergeMessage({
					mine: shortenDiff(diffs.mine, maxDiffLength),
					remote: shortenDiff(diffs.remote, maxDiffLength),
					conflicts: conflicts.map(({ proposal, ...conflict }) => ({ ...conflict, proposal: proposal && (proposal.content.text ?? `(the file or lines of "${proposal.content.side}")`) })),
					language: this.lastQuestion()?.slice(0, maxLanguageSample),
					again,
				}),
			}],
			tools: () => mergeTools,
			maxRounds: this.settings.maxToolRounds,
			runTool: async (name, input) => {
				switch (name) {
					case 'summarize_merge':
						if (again) {
							return { ok: false, text: 'The user has the summary already.' };
						}
						await report({ type: 'summary', summary: { mine: oneLine(String(input.mine)), remote: oneLine(String(input.remote)), judgement: oneLine(String(input.judgement)) } });
						return { ok: true, text: 'Noted.' };
					case 'propose_merge': {
						const index = Number(input.conflict) - 1;
						const conflict = conflicts[index];
						if (!conflict || again && index !== again.index) {
							return { ok: false, text: again ? `Propose something only for conflict ${again.index + 1}.` : `There is no conflict ${input.conflict}. They are numbered from 1 to ${conflicts.length}.` };
						}
						const content = contentOf(input, conflict.mine !== undefined);
						if (typeof content === 'string') {
							return { ok: false, text: content };
						}
						proposed.add(conflict.id);
						isAnswered = true;
						await report({ type: 'proposal', conflict: conflict.id, proposal: { content, explanation: oneLine(String(input.explanation)), reason: oneLine(String(input.reason ?? '')) } });
						return { ok: true, text: 'Noted.' };
					}
					case 'report_break': {
						if (again) {
							return { ok: false, text: 'Only the proposal for the conflict is asked for.' };
						}
						const path = String(input.path);
						const text = await git<string | undefined>('text', path);
						const found = text === undefined || conflicts.some(conflict => conflict.path === path && conflict.mine === undefined) ? `${path} cannot be changed.` : placeOf(text, String(input.find));
						if (typeof found === 'string') {
							return { ok: false, text: found };
						}
						const replace = found.find.includes('\r\n') ? String(input.replace).replace(/\r?\n/g, '\r\n') : String(input.replace);
						await report({ type: 'break', found: { path, line: found.line, find: found.find, replace, problem: oneLine(String(input.problem)), reason: oneLine(String(input.reason ?? '')) } });
						return { ok: true, text: 'Noted.' };
					}
					case 'read_file': return read(input, await git<string | undefined>('text', String(input.path)));
					case 'list_files': {
						const files = (await git<string[]>('files')).filter(globMatcher(editorGlobs(String(input.pattern || '**'), false)));
						return { ok: true, text: [...files.slice(0, maxListed), ...(files.length > maxListed ? [`[… ${files.length - maxListed} more]`] : [])].join('\n') || 'No files match.' };
					}
					case 'search': return search(input, (...args) => git<string>('search', ...args));
					default: return { ok: false, text: `Unknown tool: ${name}` };
				}
			},
			...withoutChat,
		}, token);
		return again ? isAnswered : conflicts.every(({ id }) => proposed.has(id));
	}
}

/** What the model proposes, or what to tell it when that cannot be taken. */
function contentOf(input: ToolInput, hasLines: boolean): Content | string {
	const text = String(input.text ?? '');
	switch (input.take) {
		case 'mine':
		case 'remote':
			return { side: input.take };
		case 'text':
			return !hasLines ? 'This conflict is about a whole file: take "mine" or "remote".'
				: /^(<{7}|>{7}|\|{7}|={7}$)/m.test(text) ? 'There are conflict markers in the text. Give only the merged lines.'
					: { text };
		default:
			return 'take has to be "text", "mine" or "remote".';
	}
}

function read(input: ToolInput, text: string | undefined): ToolOutcome {
	if (text === undefined) {
		return { ok: false, text: `${input.path} is not in the merged project, or is no text. Give the path from its root, as list_files does.` };
	}
	const count = text.split('\n').length;
	const first = Math.max(1, Number(input.start_line ?? 1));
	const last = Math.min(count, Number(input.end_line ?? count), first + maxReadLines - 1);
	const lines = numberedLines(text, first, last, 200_000, maxLineLength);
	return { ok: true, text: `${lines.text}${lines.lastLine < count ? `\n[The file has ${count} lines.]` : ''}` };
}

/** Whether a path fits one of `globs`. */
function globMatcher(globs: readonly string[]): (path: string) => boolean {
	const matchers = globs.map(pathMatcher);
	return path => matchers.some(matches => matches(path));
}

async function search(input: ToolInput, run: (query: string, isRegex: boolean, isCaseSensitive: boolean) => Thenable<string>): Promise<ToolOutcome> {
	const query = String(input.query);
	const isIncluded = input.include ? globMatcher(splitGlobs(String(input.include)).flatMap(glob => editorGlobs(glob, true))) : () => true;
	try {
		const isRegex = input.is_regex === true;
		const found = await run(query, isRegex, /[A-Z]/.test(isRegex ? query.replace(/\\./g, '') : query));
		const lines = found.split('\n').filter(line => line && isIncluded(line.slice(0, line.search(/:\d+:/))));
		return {
			ok: true,
			text: lines.length ? [...lines.slice(0, maxFound).map(line => line.length > 500 ? `${line.slice(0, 500)}…` : line), ...(lines.length > maxFound ? [`[… ${lines.length - maxFound} more lines. Narrow the search.]`] : [])].join('\n') : 'Nothing found.',
		};
	} catch {
		return { ok: false, text: 'This search is not possible. Look at the regular expression.' };
	}
}
