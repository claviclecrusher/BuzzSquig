/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { openCurrent } from './documents';
import { runLocation } from './runLocation';
import { BackgroundCommands, describeBackground } from './background';
import { CommandResult, runCommand } from './commands';
import { CommandChanges, CommandWatcher, describeChanges, WatchedCommand } from './commandChanges';
import { Action } from './decisionLog';
import { editorGlobs, literalGlob, splitGlobs } from './globs';
import { Mark, Marks } from './marks';
import { ToolInput, ToolOutcome } from './model';
import { planName, tempPath } from './modes';
import { isNotebook, notebookRefusal } from './notebooks';
import { EditResult, PendingEdits, ReviewSnapshot } from './pendingEdits';
import { Projects, Scope } from './projects';
import { protectedReason } from './protectedFiles';
import { exists, tempFolder, writeTempFile } from './tempFiles';
import { findUnique, keepEnds, numberedLines, sameLinesAtStart } from './textEdits';
import { defaultOutputLines, maxLineLength, maxOutputLines, maxReadLines, maxWaitSeconds } from './toolDefinitions';

// The tools the chat model works with: reading and searching the workspace, the problems the
// editor reports, highlights, edits that wait for review, commands, and the questions and files of a plan.
// What the model is told about them is in toolDefinitions.ts.

/** What one answer did, for the chat panel to show. */
export interface ToolLog {
	/** Files it changed. */
	readonly edited: Map<string, vscode.Uri>;
	readonly marks: Mark[];
	/** Background commands it started. */
	readonly started: Set<number>;
}

/** Something the user has to agree to. */
export interface Approval {
	/** Run a command and wait for it, let one run in the background, stop one that does, change a file, or mark important code. */
	readonly kind: 'run' | 'background' | 'stop' | 'change' | 'important';
	readonly command?: string;
	/** Where it runs, when that is not the workspace folder. */
	readonly folder?: string;
	/** The node of the cluster it runs on, when that is not the machine of the window. */
	readonly node?: string;
	/** Why the user is asked about a change, or about a command in any mode, or why the code is important. */
	readonly reason?: string;
	/** The new text of a change, or the code to mark. */
	readonly text?: string;
}

/** Something the user has to decide, with the choices for it. */
export interface Question {
	readonly text: string;
	/** What it is about and why it matters. */
	readonly detail?: string;
	readonly options: readonly { readonly label: string; readonly detail?: string }[];
}

/** What a tool call has to do with the chat it is made for. */
export interface ToolCall {
	/** Who edits, for the review. */
	readonly by: string;
	readonly log: ToolLog;
	readonly token: vscode.CancellationToken;
	/** What may be read and changed. */
	readonly scope: Scope;
	/** Called before a file is changed or created. When that then does not happen, the result has to be called. */
	willChange(uri: vscode.Uri): Promise<() => Promise<void>>;
	/** Asks the user. */
	approve(approval: Approval): Promise<boolean>;
	/** Lets the user choose or write an answer. Undefined when they wrote a message instead. */
	ask(question: Question): Promise<string | undefined>;
	/** The plan that was saved last in this conversation. */
	readonly plan: string | undefined;
	/** Called with each file that a command changed or deleted, before that waits for review, with what it was before the command. */
	didChange(uri: vscode.Uri, before: ReviewSnapshot): Promise<void>;
	/** What a command did to files. */
	onChanges(changes: CommandChanges): void;
	/** What a running command printed so far. */
	onOutput(output: string): void;
	/** Writes decisions with their reasons into the log. Returns why it cannot be done. */
	record(reasons: readonly Record<string, string>[], decisions: readonly Record<string, string>[]): Promise<string | undefined>;
	/** Writes down what was done for a decision in the log. */
	act(decision: string, action: Action): Promise<void>;
	/** Whether the user wrote something that the model gets after this call. */
	hasMessage(): boolean;
}

/** Longest text of one read. Data files can have lines that alone would fill the conversation. */
const maxReadLength = 120_000;
const maxListed = 500;
const maxNamedProjects = 50;
const maxHits = 200;
const maxHitsInFile = 20;
/** How many files are looked at for being ignored: more than the ones in question, whose names can fit others. */
const maxFound = 5000;
const maxGlobLength = 2000;
/** Longest text of a line with a match. */
const maxHitLength = 300;
/** Never searched, also when no ignore file names them. What a project ignores is left out as well. */
const ignored = ['**/node_modules/**', '**/.git/**', '**/.hg/**', '**/.svn/**', '**/.venv/**', '**/__pycache__/**', '**/.nazar/symbols/**', '**/.nazar/view/**'];
const useIgnoreFiles = { local: true, parent: true, global: true };

/** Longest output of a background command in one look. */
const maxOutputLength = 30_000;
/** What the model is told about a file in which there is no text to find, such as a new `__init__.py`. */
const emptyFile = 'The file exists and is empty. Fill it by propose_edit with an empty find.';
/** What a background command gets to fail at once, for example over a missing file. */
const firstLookSeconds = 4;

/** The reason of an edit, in one line. An edit without one is made all the same. */
function reasonOf(input: ToolInput): string | undefined {
	const reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/g, ' ').trim() : '';
	return reason || undefined;
}

/** The part of a line around the match at `start`, for a line that is too long to show. */
function excerpt(line: string, start: number): string {
	const from = start > maxHitLength / 2 && line.length > maxHitLength ? start - maxHitLength / 3 : 0;
	const text = line.slice(from, from + maxHitLength).trim();
	return `${from ? '…' : ''}${text}${from + maxHitLength < line.length ? '…' : ''}`;
}

/** The workspace as the tools see it. */
export class WorkspaceTools {

	constructor(
		private readonly pending: PendingEdits,
		private readonly marks: Marks,
		private readonly background: BackgroundCommands,
		/** Looks up `query` in the symbol map, `within` a file or folder. */
		private readonly findSymbols: (query: string, within: string | undefined, scope: Scope) => Promise<string>,
		private readonly projects: Projects,
		private readonly watcher: CommandWatcher,
	) {
		// A moment later, so that an answer that waits for the end comes first: its changes belong to what one can go back from.
		background.onDidChange(() => setTimeout(() => this.reviewEnded(), 1000));
		// What commands of an earlier window do from now on.
		background.ready.then(() => background.list().filter(({ state }) => state === 'running').forEach(({ id, command }) => this.watch(id, this.watcher.start(command, 'AI'))));
	}

	/** The background commands that run, or whose changes do not wait for review yet. */
	private readonly watched = new Map<number, { readonly watched: Promise<WatchedCommand>; work: Promise<unknown> }>();

	/** What ended background commands changed, until the assistant looks at them. */
	private readonly untold = new Map<number, CommandChanges>();
	/** The text that each plan got here, by the address of its file. */
	private readonly plans = new Map<string, string>();

	private watch(id: number, watched: Promise<WatchedCommand>): void {
		this.watched.set(id, { watched, work: Promise.resolve() });
		this.reviewEnded();
	}

	/** Puts up for review what ended background commands changed while nobody looked at them. */
	private reviewEnded(): void {
		for (const id of this.watched.keys()) {
			this.reviewBackground(id, true).then(changes => changes && this.untold.set(id, changes)).catch(error => console.error('[ai-assist] could not review the changes of a background command', error));
		}
	}

	/** Puts up for review what a background command changed so far. */
	private async reviewBackground(id: number, onlyWhenEnded: boolean, call?: ToolCall): Promise<CommandChanges | undefined> {
		const entry = this.watched.get(id);
		const isRunning = () => ['running', 'stopping'].includes(this.background.get(id)?.state ?? '');
		if (!entry || onlyWhenEnded && isRunning()) {
			return undefined;
		}
		const work = entry.work.then(async () => {
			if (this.watched.get(id) !== entry) {
				return undefined;
			}
			const watched = await entry.watched;
			const isLast = !isRunning();
			const changes = await this.watcher.review(watched, async (uri, before) => call?.didChange(uri, before));
			if (isLast) {
				this.watched.delete(id);
				this.watcher.end(watched);
			}
			return changes;
		});
		entry.work = work.catch(() => undefined);
		return work;
	}

	/** Shows what a command did to files, and returns it for the model. */
	private tellChanges(changes: CommandChanges | undefined, call: ToolCall): string {
		if (!changes || !changes.files.length && !changes.notes.length) {
			return '';
		}
		for (const { uri } of changes.files) {
			call.log.edited.set(this.display(uri), uri);
		}
		call.onChanges(changes);
		return describeChanges(changes, uri => this.display(uri));
	}

	private get folders(): readonly vscode.WorkspaceFolder[] {
		return vscode.workspace.workspaceFolders ?? [];
	}

	/** The path the model uses for a file. */
	display(uri: vscode.Uri): string {
		return vscode.workspace.asRelativePath(uri, this.folders.length > 1).replace(/\\/g, '/');
	}

	/** How a project is called: by its path, which the folder of the workspace itself does not have. */
	private nameOf(uri: vscode.Uri): string {
		const folder = this.folders.find(folder => folder.uri.path === uri.path);
		return !folder ? this.display(uri) : this.folders.length > 1 ? folder.name : 'the workspace folder itself';
	}

	/** The file a path given by the model names. Throws when it is outside the workspace. */
	resolve(given: string): vscode.Uri {
		const folders = this.folders;
		if (!folders.length) {
			throw new Error('No folder is open in the editor.');
		}
		const raw = given.trim().replace(/\\/g, '/');
		if (!raw) {
			throw new Error('The path is empty.');
		}
		if (path.posix.isAbsolute(raw) || /^[a-zA-Z]:\//.test(raw)) {
			// On the side of a remote connection where the files are not, they have an address of another kind.
			const uri = folders[0].uri.with({ path: vscode.Uri.file(path.posix.normalize(raw)).path });
			const root = vscode.workspace.getWorkspaceFolder(uri)?.uri;
			if (!root) {
				throw new Error('The path is outside the workspace.');
			}
			// On Windows the folder can be written in another case, like the letter of its drive, and addresses are compared.
			return root.with({ path: root.path + uri.path.slice(root.path.length) });
		}
		const normalized = path.posix.normalize(raw);
		if (normalized === '..' || normalized.startsWith('../')) {
			throw new Error('The path is outside the workspace.');
		}
		let folder = folders[0];
		let relative = normalized;
		if (folders.length > 1) {
			const [first, ...rest] = normalized.split('/');
			const named = folders.find(f => f.name === first);
			if (named) {
				folder = named;
				relative = rest.join('/');
			}
		}
		return relative && relative !== '.' ? vscode.Uri.joinPath(folder.uri, relative) : folder.uri;
	}

	/** A short description of the workspace for the model: its folders and what is at their top. */
	async describe(scope: Scope): Promise<string> {
		const folders = this.folders;
		if (!folders.length) {
			return 'No folder is open in the editor: there are no files to read or change.';
		}
		const { current, named, others } = scope;
		const isMultiple = folders.length > 1;
		const lines: string[] = [];
		if (current) {
			lines.push(`The current project, which the user chose, is ${this.nameOf(current)}. The tools only work with it.`);
			if (named.length) {
				lines.push(`The user also named these, so the tools work with them too: ${named.map(uri => this.nameOf(uri)).join(', ')}.`);
			}
			if (others.length) {
				lines.push(`Other projects in the workspace: ${others.slice(0, maxNamedProjects).map(uri => this.nameOf(uri)).join(', ')}. Do not read them, with a command either. When you need one, say so: the user opens it by naming it or attaching it with @.`);
			}
			const up = path.posix.relative(current.path, this.folder().path);
			lines.push(up
				? `Paths are relative to the workspace folder, not to the project. Only commands start in the folder of the project unless you give folder: the workspace folder is ${up} from there.`
				: 'Paths are relative to the workspace folder, not to the project, and commands start in the workspace folder unless you give folder.');
		} else {
			lines.push('The workspace (paths are relative to it):');
		}
		for (const folder of current ? [current, ...named] : folders.map(({ uri }) => uri)) {
			const isWhole = folders.some(({ uri }) => uri.path === folder.path);
			const name = isWhole && !isMultiple ? '' : this.nameOf(folder);
			const prefix = name && `${name}/`;
			if (name) {
				lines.push(`Folder ${name}:`);
			}
			let entries: [string, vscode.FileType][] = [];
			try {
				entries = await vscode.workspace.fs.readDirectory(folder);
			} catch {
				// Unreadable folder: listed without content.
			}
			entries.sort((a, b) => a[0].localeCompare(b[0]));
			const shown = entries.slice(0, 200);
			for (const [name, type] of shown) {
				lines.push(`  ${prefix}${name}${type & vscode.FileType.Directory ? '/' : ''}`);
			}
			if (entries.length > shown.length) {
				lines.push(`  … and ${entries.length - shown.length} more entries (use list_files)`);
			}
		}
		return lines.join('\n');
	}

	/** What a tool call does, for the user, and the file it is about. */
	describeCall(name: string, input: ToolInput): { readonly label: string; readonly path?: string; readonly line?: number } {
		const path = typeof input.path === 'string' ? input.path : undefined;
		const line = typeof input.start_line === 'number' ? input.start_line : undefined;
		switch (name) {
			case 'list_files': return { label: input.pattern ? vscode.l10n.t("List {0}", String(input.pattern)) : vscode.l10n.t("List files") };
			case 'read_file': return { label: vscode.l10n.t("Read"), path, line };
			case 'search': return { label: vscode.l10n.t("Search \"{0}\"", String(input.query).slice(0, 60)) };
			case 'find_symbols': return { label: input.query ? vscode.l10n.t("Find symbol \"{0}\"", String(input.query).slice(0, 60)) : vscode.l10n.t("List symbols of"), path };
			case 'get_problems': return { label: path ? vscode.l10n.t("Check problems in") : vscode.l10n.t("Check problems"), path };
			case 'propose_edit': return { label: vscode.l10n.t("Edit"), path };
			case 'create_file': return { label: vscode.l10n.t("Create"), path };
			case 'run_command': return { label: runLocation()?.node
				? input.background ? vscode.l10n.t("Run in the background on {0}", runLocation()!.node!.name) : vscode.l10n.t("Run on {0}", runLocation()!.node!.name)
				: input.background ? vscode.l10n.t("Run in the background") : vscode.l10n.t("Run") };
			case 'check_command': return { label: vscode.l10n.t("Check background command {0}", String(input.id)) };
			case 'stop_command': return { label: vscode.l10n.t("Stop background command {0}", String(input.id)) };
			case 'mark': return { label: vscode.l10n.t("Mark"), path, line };
			case 'mark_important': return { label: vscode.l10n.t("Mark as important"), path, line };
			case 'ask_user': return { label: vscode.l10n.t("Question") };
			case 'save_plan': return { label: vscode.l10n.t("Save the plan") };
			case 'write_temp_file': return { label: vscode.l10n.t("Write temporary file") };
			case 'record_decisions': return { label: Array.isArray(input.decisions) && input.decisions.length ? vscode.l10n.t("Decided: {0}", input.decisions.map(({ text }) => text).join('; ').slice(0, 300)) : vscode.l10n.t("Decision") };
			default: return { label: name };
		}
	}

	/** Runs a tool that only looks. Undefined for another one. */
	async inspect(name: string, input: ToolInput, token: vscode.CancellationToken, scope: Scope): Promise<ToolOutcome | undefined> {
		const outside = this.outside(input.path, scope) ?? this.outside(input.folder, scope);
		if (outside) {
			return { ok: false, text: outside };
		}
		switch (name) {
			case 'list_files': return this.listFiles(input, token, scope);
			case 'read_file': return this.readFile(input);
			case 'search': return this.search(input, token, scope);
			case 'find_symbols': return this.findSymbolsByName(input, token, scope);
			case 'get_problems': return this.getProblems(input, token, scope);
			default: return undefined;
		}
	}

	/** Why a tool does not work with a path: it is in a project that the user neither chose nor named. */
	private outside(given: ToolInput[string], scope: Scope): string | undefined {
		if (typeof given !== 'string' || !given.trim() || scope.touches(this.resolve(given))) {
			return undefined;
		}
		return `${given} is not in the current project, ${this.nameOf(scope.current!)}. Only the user can open another project, by naming it in a message or attaching it with @. Go on without it, or tell them what you need it for.`;
	}

	async run(name: string, input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const seen = await this.inspect(name, input, call.token, call.scope);
		if (seen) {
			return seen;
		}
		switch (name) {
			case 'propose_edit': return this.proposeEdit(input, call);
			case 'create_file': return this.createFile(input, call);
			case 'run_command': return this.runCommand(input, call);
			case 'check_command': return this.checkCommand(input, call);
			case 'stop_command': return this.stopCommand(input, call);
			case 'mark': return this.mark(input, call.log);
			case 'mark_important': return this.markImportant(input, call);
			case 'ask_user': return this.askUser(input, call);
			case 'save_plan': return this.savePlan(input, call);
			case 'write_temp_file': return this.writeTemp(input, call);
			case 'record_decisions': return this.recordDecisions(input, call);
			default: return { ok: false, text: `Unknown tool: ${name}` };
		}
	}

	/** The files the model means by a glob, which may start with the name or the path of a workspace folder. */
	private patterns(given: string, isAnywhere: boolean): vscode.GlobPattern[] {
		return editorGlobs(given, isAnywhere).flatMap((glob): vscode.GlobPattern[] => {
			for (const folder of this.folders) {
				for (const start of [folder.uri.path.replace(/^\/+/, ''), ...(this.folders.length > 1 ? [folder.name] : [])]) {
					if (glob.startsWith(`${start}/`)) {
						return [new vscode.RelativePattern(folder, glob.slice(start.length + 1))];
					}
				}
			}
			return [glob];
		});
	}

	/** The files that match one of `patterns`. */
	async files(patterns: vscode.GlobPattern[], max: number, token?: vscode.CancellationToken, scope?: Scope): Promise<vscode.Uri[]> {
		const found = await vscode.workspace.findFiles2(patterns, { exclude: this.excluded(scope), useIgnoreFiles, maxResults: max }, token);
		return scope ? found.filter(uri => scope.contains(uri)) : found;
	}

	/** Those of `uris` that the project does not ignore: a search in a folder or for a kind of file finds ignored ones, too. */
	private async withoutIgnored(uris: readonly vscode.Uri[], token: vscode.CancellationToken): Promise<Set<string>> {
		const patterns = this.folders.flatMap(folder => {
			// The editor does not take a glob that is too long.
			const groups: string[][] = [];
			let length = maxGlobLength;
			for (const uri of uris.filter(uri => vscode.workspace.getWorkspaceFolder(uri)?.index === folder.index)) {
				const path = uri.path.slice(folder.uri.path.length).replace(/^\//, '').replace(/[*{}[\],]/g, '?');
				if (length + path.length > maxGlobLength) {
					groups.push([]);
					length = 0;
				}
				groups[groups.length - 1].push(path);
				length += path.length + 1;
			}
			return groups.map(paths => new vscode.RelativePattern(folder, paths.length > 1 ? `{${paths.join(',')}}` : paths[0]));
		});
		return new Set((await this.files(patterns, maxFound, token)).map(String));
	}

	/** What is not searched: other projects are left out from the start, so that they do not use up the limit. */
	private excluded(scope: Scope | undefined): vscode.GlobPattern[] {
		return [...ignored, ...(scope?.others ?? []).filter(other => !scope!.touches(other)).map(other => {
			const folder = vscode.workspace.getWorkspaceFolder(other)!;
			const path = literalGlob(other.path.slice(folder.uri.path.length).replace(/^\//, ''));
			return new vscode.RelativePattern(folder, path ? `${path}/**` : '**');
		})];
	}

	private async listFiles(input: ToolInput, token: vscode.CancellationToken, scope: Scope): Promise<ToolOutcome> {
		const pattern = typeof input.pattern === 'string' && input.pattern.trim() ? input.pattern.trim() : '**/*';
		const found = await this.files(this.patterns(pattern, false), maxListed + 1, token, scope);
		if (!found.length) {
			return { ok: true, text: 'No files match.' };
		}
		const paths = found.map(uri => this.display(uri)).sort();
		const shown = paths.slice(0, maxListed);
		const note = paths.length > maxListed ? `\n(Only the first ${maxListed} are listed. Narrow the pattern to see others.)` : '';
		return { ok: true, text: shown.join('\n') + note };
	}

	private async readFile(input: ToolInput): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		const document = await openCurrent(uri);
		const total = document.lineCount;
		const first = Math.max(1, Number(input.start_line ?? 1));
		const end = Number(input.end_line ?? total);
		// Some models write -1 for the end of the file.
		const asked = end < 1 ? total : Math.min(total, end);
		if (first > total) {
			return { ok: false, text: `The file has only ${total} lines.` };
		}
		if (asked < first) {
			return { ok: false, text: 'end_line is before start_line.' };
		}
		const last = Math.min(asked, first + maxReadLines - 1);
		const { text, lastLine, cutLines } = numberedLines(document.getText(), first, last, maxReadLength, maxLineLength);
		const header = `${this.display(uri)} — lines ${first}-${lastLine} of ${total}`;
		const notes = [
			...(lastLine < asked ? [`Stopped at line ${lastLine}. Call read_file again with start_line ${lastLine + 1} for the rest.`] : []),
			...(cutLines ? [`${cutLines} lines are longer than ${maxLineLength} characters and end with …; they cannot be used in find.`] : []),
		];
		return { ok: true, text: `${header}\n${text}${notes.length ? `\n(${notes.join(' ')})` : ''}` };
	}

	/** The content of a file, at most `maxLength` characters of it. */
	async fileText(uri: vscode.Uri, maxLength: number): Promise<string> {
		const text = (await openCurrent(uri)).getText();
		return text.length > maxLength ? `${text.slice(0, maxLength)}\n[… cut off after ${maxLength} of ${text.length} characters; use read_file for the rest]` : text;
	}

	private async findSymbolsByName(input: ToolInput, token: vscode.CancellationToken, scope: Scope): Promise<ToolOutcome> {
		const query = typeof input.query === 'string' ? input.query.trim() : '';
		const within = typeof input.path === 'string' ? input.path.trim() : '';
		if (!query && !within) {
			return { ok: false, text: 'Give a query, a path or both.' };
		}
		const uri = within ? this.resolve(within) : undefined;
		const isWhole = this.folders.length === 1 && uri?.toString() === this.folders[0].uri.toString();
		const folder = uri && !isWhole ? this.display(uri) : undefined;
		// The map of a large project takes a while, and a stop does not wait for it.
		let subscription: vscode.Disposable | undefined;
		const stopped = new Promise<undefined>(resolve => subscription = token.onCancellationRequested(() => resolve(undefined)));
		try {
			const text = await Promise.race([this.findSymbols(query, folder, scope), stopped]);
			return text === undefined ? { ok: false, text: 'Stopped.' } : { ok: true, text };
		} finally {
			subscription?.dispose();
		}
	}

	private async search(input: ToolInput, token: vscode.CancellationToken, scope: Scope): Promise<ToolOutcome> {
		const query = String(input.query);
		if (!query) {
			return { ok: false, text: 'The query is empty.' };
		}
		const include = typeof input.include === 'string' && input.include.trim() ? splitGlobs(input.include).flatMap(glob => this.patterns(glob, true)) : undefined;
		const response = vscode.workspace.findTextInFiles2(
			{ pattern: query, isRegExp: !!input.is_regex, isCaseSensitive: /[A-Z]/.test(input.is_regex ? query.replace(/\\./g, '') : query) },
			// More than is shown: one file can have most of the matches.
			{ include, exclude: this.excluded(scope), useIgnoreFiles, maxResults: maxHits * 10, previewOptions: { charsPerLine: maxHitLength } },
			token,
		);
		const files = new Map<string, { readonly uri: vscode.Uri; readonly lines: Map<number, string> }>();
		for await (const result of response.results) {
			if (result instanceof vscode.TextSearchMatch2 && scope.contains(result.uri)) {
				const name = this.display(result.uri);
				const file = files.get(name) ?? { uri: result.uri, lines: new Map<number, string>() };
				files.set(name, file);
				file.lines.set(result.ranges[0].sourceRange.start.line + 1, excerpt(result.previewText.split(/\r?\n/)[0], result.ranges[0].previewRange.start.character));
			}
		}
		const complete = await response.complete;

		const hits: string[] = [];
		const sortedFiles = [...files].sort(([a], [b]) => a.localeCompare(b));
		for (let i = 0; i < sortedFiles.length && hits.length <= maxHits; i += maxHits) {
			const some = sortedFiles.slice(i, i + maxHits);
			const wanted = include && await this.withoutIgnored(some.map(([, { uri }]) => uri), token);
			for (const [name, { lines }] of some.filter(([, { uri }]) => !wanted || wanted.has(uri.toString()))) {
				const sorted = [...lines].sort(([a], [b]) => a - b);
				hits.push(...sorted.slice(0, maxHitsInFile).map(([line, text]) => `${name}:${line}: ${text}`));
				if (sorted.length > maxHitsInFile) {
					hits.push(`${name}: … and ${sorted.length - maxHitsInFile} more lines`);
				}
			}
		}
		const shortened = hits.length > maxHits;
		hits.splice(maxHits);
		if (!files.size && include && !(await this.files(include, 1, token, scope)).length) {
			return { ok: true, text: `No matches: there is no file to search for include ${input.include}. Paths start at the workspace folder.` };
		}
		const note = shortened || complete?.limitHit ? '\n(There are more matches. Narrow the query or the include glob.)' : '';
		return { ok: true, text: (hits.join('\n') || 'No matches.') + note };
	}

	/** When a tool last changed a file. */
	private lastChange = 0;

	/** Waits until the checkers had time to look at the last change and stopped reporting. */
	private async problemsSettled(token: vscode.CancellationToken): Promise<void> {
		let lastReport = 0;
		const listener = vscode.languages.onDidChangeDiagnostics(() => lastReport = Date.now());
		try {
			while (!token.isCancellationRequested) {
				const sinceChange = Date.now() - this.lastChange;
				if (sinceChange > 8000 || (sinceChange > 2000 && Date.now() - lastReport > 800)) {
					return;
				}
				await new Promise(resolve => setTimeout(resolve, 200));
			}
		} finally {
			listener.dispose();
		}
	}

	private async getProblems(input: ToolInput, token: vscode.CancellationToken, scope: Scope): Promise<ToolOutcome> {
		await this.problemsSettled(token);
		return { ok: true, text: this.problems(typeof input.path === 'string' && input.path.trim() ? this.resolve(input.path) : undefined, scope) };
	}

	/** The errors and warnings of one file or of all in `scope`, as text. */
	problems(uri: vscode.Uri | undefined, scope: Scope): string {
		const only = uri?.toString();
		const lines: string[] = [];
		let more = 0;
		for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
			if (only ? uri.toString() !== only && !uri.toString().startsWith(`${only}/`) : !vscode.workspace.getWorkspaceFolder(uri) || !scope.contains(uri)) {
				continue;
			}
			for (const diagnostic of diagnostics) {
				if (diagnostic.severity > vscode.DiagnosticSeverity.Warning) {
					continue;
				}
				if (lines.length >= maxHits) {
					more++;
					continue;
				}
				const kind = diagnostic.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning';
				const source = diagnostic.source ? ` [${diagnostic.source}]` : '';
				lines.push(`${this.display(uri)}:${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1} ${kind}: ${diagnostic.message.replace(/\s+/g, ' ')}${source}`);
			}
		}
		if (!lines.length) {
			return 'The editor reports no errors or warnings. (Only languages with a checker installed are checked.)';
		}
		return lines.join('\n') + (more ? `\n(… and ${more} more)` : '');
	}

	/**
	 * Makes a change to `uri` that waits for review and that the user can go back from, after asking them where
	 * that is needed. `describe` says what was done.
	 */
	private async change(uri: vscode.Uri, text: string, input: ToolInput, call: ToolCall, make: () => Promise<EditResult>, describe: (lines: { readonly startLine: number; readonly endLine: number }) => string): Promise<ToolOutcome> {
		const reason = await protectedReason(uri);
		if (reason && !await call.approve({ kind: 'change', reason, text })) {
			return { ok: false, text: 'The user did not let this file be changed. Go on without it, or say what you need it for.' };
		}
		const isDirty = () => vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.toString() === uri.toString());
		const isUnsaved = isDirty();
		const didNotChange = await call.willChange(uri);
		let result: EditResult | undefined;
		try {
			result = await make();
		} finally {
			if (!result?.ok) {
				await didNotChange();
			}
		}
		if (!result.ok) {
			return { ok: false, text: result.message };
		}
		this.lastChange = Date.now();
		if (typeof input.decision === 'string') {
			await call.act(input.decision, { path: this.display(uri), line: result.startLine + (typeof input.find === 'string' ? sameLinesAtStart(input.find, text) : 0) });
		}
		const isFirst = !call.log.edited.size;
		call.log.edited.set(uri.toString(), uri);
		if (isFirst) {
			// The others are listed in the chat; opening each would take the user from file to file.
			await this.pending.reveal(uri, true);
		}
		const note = isUnsaved ? ' The user has unsaved changes in this file, so it is not saved: commands do not see the change until the user saves it.'
			: isDirty() ? ' It could not be saved, for example because the file is read-only: commands do not see the change. Tell the user.' : '';
		return { ok: true, text: describe(result) + note };
	}

	private async proposeEdit(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		if (isNotebook(uri)) {
			return notebookRefusal;
		}
		const find = String(input.find);
		const document = await openCurrent(uri);
		const look = () => {
			const text = document.getText();
			if (!text) {
				return find ? emptyFile : { offset: 0, length: 0 };
			}
			const found = findUnique(text, find);
			switch (found.kind) {
				case 'missing': return 'find was not found in the file. Read the file again and copy the text exactly, without line numbers.';
				case 'ambiguous': return `find occurs ${found.count} times in the file. Include more surrounding lines so that it occurs once.`;
				// The length in the document, where the text may use \r\n.
				case 'found': return { offset: found.offset, length: text.startsWith(find, found.offset) ? find.length : find.replace(/\n/g, '\r\n').length };
			}
		};
		const problem = look();
		if (typeof problem === 'string') {
			return { ok: false, text: problem };
		}
		return this.change(uri, String(input.replace), input, call, async () => {
			// The user can have typed in the file since, for example while they were asked.
			const place = look();
			return typeof place === 'string' ? { ok: false, message: place } : this.pending.propose(document, place.offset, place.length, String(input.replace), call.by, reasonOf(input));
		}, ({ startLine, endLine }) => `Applied to ${this.display(document.uri)} (now lines ${startLine}-${endLine}). It waits for the user to accept or reject it.`);
	}

	private async createFile(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		if (isNotebook(uri)) {
			return notebookRefusal;
		}
		try {
			const { size, type } = await vscode.workspace.fs.stat(uri);
			return { ok: false, text: size || type & vscode.FileType.Directory ? 'The file exists. Change it with propose_edit.' : emptyFile };
		} catch {
			// Not there: it can be created.
		}
		const content = String(input.content);
		return this.change(uri, content, input, call, () => this.pending.proposeFile(uri, content, call.by, reasonOf(input)),
			() => `Created ${this.display(uri)}. It waits for the user to accept or reject it.`);
	}

	private async runCommand(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const command = String(input.command).trim();
		if (!command) {
			return { ok: false, text: 'The command is empty.' };
		}
		const folder = typeof input.folder === 'string' && input.folder.trim() ? this.resolve(input.folder) : call.scope.current ?? this.folder();
		const label = folder.path === this.folders[0].uri.path ? '' : this.display(folder);
		if (!await exists(folder)) {
			// The shell would be what is said to be missing.
			return { ok: false, text: `There is no folder ${input.folder ?? '.'}. Paths start at the workspace folder.` };
		}
		// The one the user is asked about, also when they change the place meanwhile
		const node = runLocation()?.node;
		const other = this.projects.namedIn(command, call.scope);
		if (!await call.approve({ kind: input.background ? 'background' : 'run', command, folder: label, node: node?.name, reason: other && vscode.l10n.t("It names another project: {0}", this.nameOf(other)) })) {
			return { ok: false, text: 'The user did not let this command run. Go on without it, or say what you need it for.' };
		}
		if (typeof input.decision === 'string') {
			await call.act(input.decision, { command });
		}
		if (input.background) {
			const watched = await this.watcher.start(command, call.by);
			let id: number;
			try {
				({ id } = await this.background.start(command, folder, label, node));
			} catch (error) {
				this.watcher.end(watched);
				throw error;
			}
			this.watch(id, Promise.resolve(watched));
			call.log.started.add(id);
			return this.look(id, firstLookSeconds, defaultOutputLines, call);
		}
		const seconds = typeof input.timeout_seconds === 'number' ? input.timeout_seconds : undefined;
		const watched = await this.watcher.start(command, call.by);
		let changes: CommandChanges;
		let result: CommandResult;
		try {
			result = await runCommand(command, folder, node, seconds, call.token, output => call.onOutput(output));
			changes = await this.watcher.review(watched, (uri, before) => call.didChange(uri, before));
		} finally {
			this.watcher.end(watched);
		}
		// It can have changed files that the checkers look at.
		this.lastChange = Date.now();
		const end = result.timedOut ? 'Ended: it took too long. The output so far:' : result.exitCode === undefined ? 'Ended before it finished.' : `Exit code ${result.exitCode}.`;
		return { ok: result.exitCode === 0 && !result.timedOut, text: `${end}\n${result.output || '(no output)'}${this.tellChanges(changes, call)}` };
	}

	private async checkCommand(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const count = (value: unknown, otherwise: number, min: number, max: number) => typeof value === 'number' ? Math.max(min, Math.min(max, value)) : otherwise;
		return this.look(Number(input.id), count(input.wait_seconds, 0, 0, maxWaitSeconds), count(input.lines, defaultOutputLines, 1, maxOutputLines), call);
	}

	/** How a background command is doing, after waiting up to `seconds` for its end. */
	async look(id: number, seconds: number, lines: number, call: ToolCall): Promise<ToolOutcome> {
		await this.background.ready;
		const output = async () => keepEnds(await this.background.output(id, lines), maxOutputLength);
		await this.background.wait(id, seconds, () => call.token.isCancellationRequested || call.hasMessage(), async () => call.onOutput(await output()));
		const command = this.background.get(id);
		if (!command) {
			const known = this.background.list().map(({ id }) => id);
			return { ok: false, text: `There is no background command ${id}. ${known.length ? `There are: ${known.join(', ')}.` : 'There are none.'}` };
		}
		if (command.state === 'ended') {
			this.lastChange = Math.max(this.lastChange, command.endedAt!);
		}
		const text = await output();
		call.onOutput(text);
		const found = await this.reviewBackground(id, false, call);
		const changes = this.tellChanges(found ?? this.untold.get(id), call);
		this.untold.delete(id);
		return {
			ok: command.state !== 'lost' && !command.exitCode,
			text: `${describeBackground(command)}\nThe whole output is in ${command.log}\n${text ? `The last lines of it (at most ${lines}):\n${text}` : '(no output yet)'}${changes}`,
		};
	}

	private async stopCommand(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		await this.background.ready;
		const id = Number(input.id);
		const command = this.background.get(id);
		if (command?.state === 'running' && !call.log.started.has(id) && !await call.approve({ kind: 'stop', command: command.command, folder: command.folder, node: command.node })) {
			return { ok: false, text: 'The user wants this command to go on.' };
		}
		await this.background.stop(id);
		return { ...await this.look(id, 0, 20, call), ...(command ? { ok: true } : {}) };
	}

	private async markImportant(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		if (isNotebook(uri)) {
			return { ok: false, text: 'Code in notebooks cannot be marked as important.' };
		}
		const document = await openCurrent(uri);
		const [first, last] = [Number(input.start_line), Number(input.end_line)];
		if (!(first >= 1 && first <= last && last <= document.lineCount)) {
			return { ok: false, text: `The file has the lines 1-${document.lineCount}.` };
		}
		const note = String(input.note).trim();
		const text = document.getText(new vscode.Range(first - 1, 0, last - 1, document.lineAt(last - 1).text.length));
		const version = document.version;
		if (!await call.approve({ kind: 'important', reason: note, text })) {
			return { ok: false, text: 'The user does not want this place marked. Go on with the others, if any.' };
		}
		if (document.version !== version) {
			return { ok: false, text: 'The file changed while the user was asked. Read it again and call mark_important with the lines of now.' };
		}
		const done = await vscode.commands.executeCommand<boolean>('_coreView.addMark', uri, first, last, note);
		return done ? { ok: true, text: `Marked ${this.display(uri)}:${first}-${last} as important.` } : { ok: false, text: 'It could not be marked.' };
	}

	private async askUser(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const options = Array.isArray(input.options) ? input.options.map(({ label, detail }) => ({ label, detail })) : [];
		if (options.length < 2) {
			return { ok: false, text: 'Give at least two options.' };
		}
		const answer = call.hasMessage() ? undefined : await call.ask({ text: String(input.question), detail: String(input.explanation), options });
		return answer === undefined
			? { ok: false, text: 'Not answered: the user wrote a message instead, which comes next. Do not ask again before you have read it.' }
			: { ok: true, text: `The user's answer: ${answer}` };
	}

	private async savePlan(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const folder = this.folder();
		const before = input.new_plan || !call.plan ? undefined : this.resolve(call.plan);
		// What the user wrote into the plan must not go without a word.
		const isEdited = !!before && await exists(before) && (await openCurrent(before)).getText() !== this.plans.get(before.toString());
		let name = isEdited ? undefined : before && path.posix.basename(before.path);
		for (let count = 1; !name; count++) {
			const candidate = planName(new Date(), count);
			name = await exists(vscode.Uri.joinPath(folder, tempFolder, candidate)) ? undefined : candidate;
		}
		const file = await this.writeTempFile(name, String(input.content), call);
		const uri = vscode.Uri.joinPath(folder, tempFolder, name);
		this.plans.set(uri.toString(), (await openCurrent(uri)).getText());
		return { ok: true, path: file, text: `Saved as ${file}.${isEdited ? ` ${call.plan} can have edits of the user, so it stays as it is. Tell the user that the plan is in a new file. If you have not read their edits yet, read them and save the plan again with them.` : ''}` };
	}

	private async writeTemp(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const name = tempPath(String(input.name));
		if (!name) {
			return { ok: false, text: `name has to be a file within ${tempFolder}. This tool writes no other files.` };
		}
		const file = await this.writeTempFile(name, String(input.content), call);
		const { current } = call.scope;
		const fromProject = current && path.posix.relative(current.path, vscode.Uri.joinPath(this.folder(), tempFolder, name).path);
		return { ok: true, path: file, text: `Wrote ${file}.${fromProject && fromProject !== file ? ` In a command that starts in the folder of the project it is ${fromProject}.` : ''}` };
	}

	private async recordDecisions(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const listOf = (value: ToolInput[string]) => Array.isArray(value) ? value as readonly Record<string, string>[] : [];
		const problem = await call.record(listOf(input.reasons), listOf(input.decisions));
		return problem ? { ok: false, text: problem } : { ok: true, text: 'Recorded.' };
	}

	/** The folder that has the temporary files. Commands run in the one of the project. */
	private folder(): vscode.Uri {
		return this.resolve('.');
	}

	/** Writes a temporary file. It does not wait for review, but the user can go back from it. Returns its path. */
	private async writeTempFile(name: string, text: string, call: ToolCall): Promise<string> {
		const folder = this.folder();
		const uri = vscode.Uri.joinPath(folder, tempFolder, name);
		const didNotChange = await call.willChange(uri);
		try {
			await writeTempFile(folder, name, text);
		} catch (error) {
			await didNotChange();
			throw error;
		}
		return this.display(uri);
	}

	private async mark(input: ToolInput, log: ToolLog): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		const document = await openCurrent(uri);
		const startLine = Math.max(1, Math.min(document.lineCount, Number(input.start_line)));
		const endLine = Math.max(startLine, Math.min(document.lineCount, Number(input.end_line)));
		const mark: Mark = { uri, path: this.display(uri), startLine, endLine, note: String(input.note) };
		if (!log.marks.length) {
			// Those of an earlier answer.
			this.marks.clear();
		}
		this.marks.add(mark);
		log.marks.push(mark);
		return { ok: true, text: `Marked ${mark.path}:${startLine}-${endLine}.` };
	}
}
