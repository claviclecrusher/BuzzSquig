/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { BackgroundCommands, describeBackground } from './background';
import { runCommand } from './commands';
import { Action } from './decisionLog';
import { Mark, Marks } from './marks';
import { ToolInput, ToolOutcome } from './model';
import { cellOf, fileOf, findInCells, isNotebook, newNotebook, notebookText } from './notebooks';
import { planName, tempPath } from './modes';
import { EditResult, PendingEdits } from './pendingEdits';
import { protectedReason } from './protectedFiles';
import { exists, tempFolder, writeTempFile } from './tempFiles';
import { findUnique, keepEnds, numberedLines } from './textEdits';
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
	/** Why the user is asked about a change, or why the code is important. */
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
	/** Called before a file is changed or created. When that then does not happen, the result has to be called. */
	willChange(uri: vscode.Uri): Promise<() => Promise<void>>;
	/** Asks the user. */
	approve(approval: Approval): Promise<boolean>;
	/** Lets the user choose or write an answer. Undefined when they wrote a message instead. */
	ask(question: Question): Promise<string | undefined>;
	/** The plan that was saved last in this conversation. */
	readonly plan: string | undefined;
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
const maxHits = 200;
const maxHitsInFile = 20;
/** Never searched, also when no ignore file names them. What a project ignores is left out as well. */
const ignored = ['**/node_modules/**', '**/.git/**', '**/.hg/**', '**/.svn/**', '**/.venv/**', '**/__pycache__/**', '**/.nazar/symbols/**', '**/.nazar/view/**'];
const useIgnoreFiles = { local: true, parent: true, global: true };

/** Longest output of a background command in one look. */
const maxOutputLength = 30_000;
/** What a background command gets to fail at once, for example over a missing file. */
const firstLookSeconds = 4;

/** The reason of an edit, in one line. An edit without one is made all the same. */
function reasonOf(input: ToolInput): string | undefined {
	const reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/g, ' ').trim() : '';
	return reason || undefined;
}

/** The workspace as the tools see it. */
export class WorkspaceTools {

	constructor(
		private readonly pending: PendingEdits,
		private readonly marks: Marks,
		private readonly background: BackgroundCommands,
		/** Looks up `query` in the symbol map, `within` a file or folder. */
		private readonly findSymbols: (query: string, within: string | undefined) => Promise<string>,
	) { }

	private get folders(): readonly vscode.WorkspaceFolder[] {
		return vscode.workspace.workspaceFolders ?? [];
	}

	/** The path the model uses for a file. A cell is named by its notebook and number. */
	display(uri: vscode.Uri): string {
		const cell = cellOf(uri);
		if (cell) {
			return `${this.display(cell.notebook.uri)} cell ${cell.index + 1}`;
		}
		return vscode.workspace.asRelativePath(uri, this.folders.length > 1).replace(/\\/g, '/');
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
			const uri = folders[0].uri.with({ path: vscode.Uri.file(raw).path });
			if (!vscode.workspace.getWorkspaceFolder(uri)) {
				throw new Error('The path is outside the workspace.');
			}
			return uri;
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
	async describe(): Promise<string> {
		const folders = this.folders;
		if (!folders.length) {
			return 'No folder is open in the editor: there are no files to read or change.';
		}
		const lines: string[] = ['The workspace (paths are relative to it):'];
		for (const folder of folders) {
			const prefix = folders.length > 1 ? `${folder.name}/` : '';
			if (folders.length > 1) {
				lines.push(`Folder ${folder.name}:`);
			}
			let entries: [string, vscode.FileType][] = [];
			try {
				entries = await vscode.workspace.fs.readDirectory(folder.uri);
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
			case 'insert_cell': return { label: vscode.l10n.t("Add a cell to"), path };
			case 'delete_cell': return { label: vscode.l10n.t("Remove cell {0} of", String(input.cell)), path };
			case 'run_command': return { label: input.background ? vscode.l10n.t("Run in the background") : vscode.l10n.t("Run") };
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

	async run(name: string, input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		switch (name) {
			case 'list_files': return this.listFiles(input, call.token);
			case 'read_file': return this.readFile(input);
			case 'search': return this.search(input, call.token);
			case 'find_symbols': return this.findSymbolsByName(input, call.token);
			case 'get_problems': return this.getProblems(input, call.token);
			case 'propose_edit': return this.proposeEdit(input, call);
			case 'create_file': return this.createFile(input, call);
			case 'insert_cell': return this.insertCell(input, call);
			case 'delete_cell': return this.deleteCell(input, call);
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

	/** The files that match one of `patterns`. */
	async files(patterns: string[], max: number, token?: vscode.CancellationToken): Promise<vscode.Uri[]> {
		return vscode.workspace.findFiles2(patterns, { exclude: ignored, useIgnoreFiles, maxResults: max }, token);
	}

	private async listFiles(input: ToolInput, token: vscode.CancellationToken): Promise<ToolOutcome> {
		const pattern = typeof input.pattern === 'string' && input.pattern.trim() ? input.pattern.trim() : '**/*';
		const found = await this.files([pattern], maxListed + 1, token);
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
		if (isNotebook(uri)) {
			return this.readNotebook(uri, Number(input.start_line ?? 1), Number(input.end_line ?? Infinity));
		}
		const document = await vscode.workspace.openTextDocument(uri);
		const total = document.lineCount;
		const first = Math.max(1, Number(input.start_line ?? 1));
		const asked = Math.min(total, Number(input.end_line ?? total));
		if (first > total) {
			return { ok: false, text: `The file has only ${total} lines.` };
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

	private async readNotebook(uri: vscode.Uri, start: number, end: number): Promise<ToolOutcome> {
		const notebook = await vscode.workspace.openNotebookDocument(uri);
		const first = Math.max(1, start);
		if (first > notebook.cellCount) {
			return notebook.cellCount ? { ok: false, text: `The notebook has only ${notebook.cellCount} cells.` } : { ok: true, text: `${this.display(uri)} is a notebook without cells.` };
		}
		const { text, lastCell } = notebookText(notebook, first, end, maxReadLength, maxLineLength);
		const isCut = lastCell < Math.min(end, notebook.cellCount);
		return { ok: true, text: `${this.display(uri)} — cells ${first}-${lastCell} of ${notebook.cellCount}\n${text}${isCut ? `\n(Stopped at cell ${lastCell}. Call read_file again with start_line ${lastCell + 1} for the rest.)` : ''}` };
	}

	/** The content of a file, at most `maxLength` characters of it. */
	async fileText(uri: vscode.Uri, maxLength: number): Promise<string> {
		if (isNotebook(uri)) {
			const { text, lastCell } = notebookText(await vscode.workspace.openNotebookDocument(uri), 1, Infinity, maxLength, maxLineLength);
			return `${text}\n(Cells up to ${lastCell}; read_file has the rest, if any.)`;
		}
		const text = (await vscode.workspace.openTextDocument(uri)).getText();
		return text.length > maxLength ? `${text.slice(0, maxLength)}\n[… cut off after ${maxLength} of ${text.length} characters; use read_file for the rest]` : text;
	}

	private async findSymbolsByName(input: ToolInput, token: vscode.CancellationToken): Promise<ToolOutcome> {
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
			const text = await Promise.race([this.findSymbols(query, folder), stopped]);
			return text === undefined ? { ok: false, text: 'Stopped.' } : { ok: true, text };
		} finally {
			subscription?.dispose();
		}
	}

	private async search(input: ToolInput, token: vscode.CancellationToken): Promise<ToolOutcome> {
		const query = String(input.query);
		if (!query) {
			return { ok: false, text: 'The query is empty.' };
		}
		const include = typeof input.include === 'string' && input.include.trim() ? [input.include.trim()] : undefined;
		const response = vscode.workspace.findTextInFiles2(
			{ pattern: query, isRegExp: !!input.is_regex, isCaseSensitive: /[A-Z]/.test(input.is_regex ? query.replace(/\\./g, '') : query) },
			// More than is shown: one file can have most of the matches.
			{ include, exclude: ignored, useIgnoreFiles, maxResults: maxHits * 10, previewOptions: { charsPerLine: 300 } },
			token,
		);
		const files = new Map<string, Map<number, string>>();
		for await (const result of response.results) {
			if (result instanceof vscode.TextSearchMatch2) {
				const name = this.display(result.uri);
				const lines = files.get(name) ?? new Map<number, string>();
				files.set(name, lines);
				lines.set(result.ranges[0].sourceRange.start.line + 1, result.previewText.split(/\r?\n/)[0].trim().slice(0, 300));
			}
		}
		const complete = await response.complete;

		const hits: string[] = [];
		let shortened = false;
		for (const [name, lines] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
			const sorted = [...lines].sort(([a], [b]) => a - b);
			hits.push(...sorted.slice(0, maxHitsInFile).map(([line, text]) => `${name}:${line}: ${text}`));
			if (sorted.length > maxHitsInFile) {
				hits.push(`${name}: … and ${sorted.length - maxHitsInFile} more lines`);
			}
			if (hits.length > maxHits) {
				hits.length = maxHits;
				shortened = true;
				break;
			}
		}
		const note = shortened || complete?.limitHit ? '\n(There are more matches. Narrow the query or the include glob.)' : '';
		return { ok: true, text: hits.length ? hits.join('\n') + note : 'No matches.' };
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

	private async getProblems(input: ToolInput, token: vscode.CancellationToken): Promise<ToolOutcome> {
		await this.problemsSettled(token);
		return { ok: true, text: this.problems(typeof input.path === 'string' && input.path.trim() ? this.resolve(input.path) : undefined) };
	}

	/** The errors and warnings of one file or of the workspace, as text. */
	problems(uri: vscode.Uri | undefined): string {
		const only = uri?.toString();
		const lines: string[] = [];
		let more = 0;
		for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
			const file = fileOf(uri);
			if (only ? file.toString() !== only : !vscode.workspace.getWorkspaceFolder(file)) {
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
		const isUnsaved = [...vscode.workspace.textDocuments, ...vscode.workspace.notebookDocuments].some(document => document.isDirty && document.uri.toString() === uri.toString());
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
			// The lines in a notebook are those of a cell.
			await call.act(input.decision, { path: this.display(uri), ...(isNotebook(uri) ? {} : { line: result.startLine }) });
		}
		const isFirst = !call.log.edited.size;
		call.log.edited.set(uri.toString(), uri);
		if (isFirst) {
			// The others are listed in the chat; opening each would take the user from file to file.
			await this.pending.reveal(uri, true);
		}
		return { ok: true, text: describe(result) + (isUnsaved ? ' The user has unsaved changes in this file, so it is not saved: commands do not see the change until the user saves it.' : '') };
	}

	private async proposeEdit(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		const find = String(input.find);
		const inCells = isNotebook(uri) ? findInCells(await vscode.workspace.openNotebookDocument(uri), find) : undefined;
		const document = inCells ? inCells.cell?.document : await vscode.workspace.openTextDocument(uri);
		const found = inCells?.found ?? findUnique(document!.getText(), find);
		if (found.kind === 'missing') {
			return { ok: false, text: 'find was not found in the file. Read the file again and copy the text exactly, without line numbers.' };
		}
		if (found.kind === 'ambiguous' || !document) {
			return { ok: false, text: `find occurs ${found.kind === 'ambiguous' ? found.count : 0} times in the file. Include more surrounding lines so that it occurs once.` };
		}
		// The length in the document, where the text may use \r\n.
		const length = document.getText().startsWith(find, found.offset) ? find.length : find.replace(/\n/g, '\r\n').length;
		return this.change(uri, String(input.replace), input, call, () => this.pending.propose(document, found.offset, length, String(input.replace), call.by, reasonOf(input)),
			({ startLine, endLine }) => `Applied to ${this.display(document.uri)} (now lines ${startLine}-${endLine}). It waits for the user to accept or reject it.`);
	}

	private async createFile(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		try {
			await vscode.workspace.fs.stat(uri);
			return { ok: false, text: 'The file exists. Change it with propose_edit.' };
		} catch {
			// Not there: it can be created.
		}
		let content = String(input.content);
		if (isNotebook(uri)) {
			const notebook = newNotebook(content);
			if (notebook.problem !== undefined) {
				return { ok: false, text: notebook.problem };
			}
			content = notebook.text;
		}
		return this.change(uri, content, input, call, () => this.pending.proposeFile(uri, content, call.by, reasonOf(input)),
			() => `Created ${this.display(uri)}. It waits for the user to accept or reject it.`);
	}

	private async insertCell(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		if (!isNotebook(uri) || (input.kind !== 'code' && input.kind !== 'markdown')) {
			return { ok: false, text: 'path has to be a notebook (.ipynb) and kind "code" or "markdown".' };
		}
		const notebook = await vscode.workspace.openNotebookDocument(uri);
		const after = Number(input.after_cell);
		if (after < 0 || after > notebook.cellCount) {
			return { ok: false, text: `The notebook has ${notebook.cellCount} cells.` };
		}
		return this.change(uri, String(input.content), input, call, () => this.pending.insertCell(uri, after, input.kind === 'markdown', String(input.content), call.by, reasonOf(input)),
			() => `Added as cell ${after + 1} of ${this.display(uri)}; the cells after it moved by one. It waits for the user to accept or reject it.`);
	}

	private async deleteCell(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		if (!isNotebook(uri)) {
			return { ok: false, text: 'path has to be a notebook (.ipynb).' };
		}
		const notebook = await vscode.workspace.openNotebookDocument(uri);
		const number = Number(input.cell);
		const cell = number >= 1 && number <= notebook.cellCount ? notebook.cellAt(number - 1) : undefined;
		if (!cell) {
			return { ok: false, text: `The notebook has ${notebook.cellCount} cells.` };
		}
		const firstLine = cell.document.lineAt(0).text;
		if (firstLine.trim() !== String(input.first_line).split('\n')[0].trim()) {
			return { ok: false, text: `The first line of cell ${number} is another one: ${firstLine.slice(0, 200)}\nRead the notebook again.` };
		}
		const before = notebook.cellCount;
		return this.change(uri, '', input, call, () => this.pending.removeCell(cell.document.uri, call.by, reasonOf(input)),
			() => notebook.cellCount < before
				? `Removed cell ${number} of ${this.display(uri)}; the cells after it moved up by one.`
				: `Cell ${number} of ${this.display(uri)} is empty now and goes away when the user accepts that. The numbers of the other cells stay.`);
	}

	private async runCommand(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const command = String(input.command).trim();
		if (!command) {
			return { ok: false, text: 'The command is empty.' };
		}
		const folder = typeof input.folder === 'string' && input.folder.trim() ? this.resolve(input.folder) : this.folders[0].uri;
		const label = folder.path === this.folders[0].uri.path ? '' : this.display(folder);
		if (!await call.approve({ kind: input.background ? 'background' : 'run', command, folder: label })) {
			return { ok: false, text: 'The user did not let this command run. Go on without it, or say what you need it for.' };
		}
		if (typeof input.decision === 'string') {
			await call.act(input.decision, { command });
		}
		if (input.background) {
			const { id } = await this.background.start(command, folder, label);
			call.log.started.add(id);
			return this.look(id, firstLookSeconds, defaultOutputLines, call);
		}
		const seconds = typeof input.timeout_seconds === 'number' ? input.timeout_seconds : undefined;
		const result = await runCommand(command, folder, seconds, call.token, output => call.onOutput(output));
		// It can have changed files that the checkers look at.
		this.lastChange = Date.now();
		const end = result.timedOut ? 'Ended: it took too long. The output so far:' : result.exitCode === undefined ? 'Ended before it finished.' : `Exit code ${result.exitCode}.`;
		return { ok: result.exitCode === 0 && !result.timedOut, text: `${end}\n${result.output || '(no output)'}` };
	}

	private async checkCommand(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const count = (value: unknown, otherwise: number, min: number, max: number) => typeof value === 'number' ? Math.max(min, Math.min(max, value)) : otherwise;
		return this.look(Number(input.id), count(input.wait_seconds, 0, 0, maxWaitSeconds), count(input.lines, defaultOutputLines, 1, maxOutputLines), call);
	}

	/** How a background command is doing, after waiting up to `seconds` for its end. */
	private async look(id: number, seconds: number, lines: number, call: ToolCall): Promise<ToolOutcome> {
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
		return {
			ok: command.state !== 'lost' && !command.exitCode,
			text: `${describeBackground(command)}\nThe whole output is in ${command.log}\n${text ? `The last lines of it (at most ${lines}):\n${text}` : '(no output yet)'}`,
		};
	}

	private async stopCommand(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		await this.background.ready;
		const id = Number(input.id);
		const command = this.background.get(id);
		if (command?.state === 'running' && !call.log.started.has(id) && !await call.approve({ kind: 'stop', command: command.command, folder: command.folder })) {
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
		const document = await vscode.workspace.openTextDocument(uri);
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
		let name = before && path.posix.basename(before.path);
		for (let count = 1; !name; count++) {
			const candidate = planName(new Date(), count);
			name = await exists(vscode.Uri.joinPath(folder, tempFolder, candidate)) ? undefined : candidate;
		}
		const file = await this.writeTempFile(name, String(input.content), call);
		return { ok: true, path: file, text: `Saved as ${file}.` };
	}

	private async writeTemp(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const name = tempPath(String(input.name));
		if (!name) {
			return { ok: false, text: `name has to be a file within ${tempFolder}. In this mode no other files can be written.` };
		}
		const file = await this.writeTempFile(name, String(input.content), call);
		return { ok: true, path: file, text: `Wrote ${file}.` };
	}

	private async recordDecisions(input: ToolInput, call: ToolCall): Promise<ToolOutcome> {
		const listOf = (value: ToolInput[string]) => Array.isArray(value) ? value as readonly Record<string, string>[] : [];
		const problem = await call.record(listOf(input.reasons), listOf(input.decisions));
		return problem ? { ok: false, text: problem } : { ok: true, text: 'Recorded.' };
	}

	/** The folder that has the temporary files, which is the one that commands run in. */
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
		const document = await vscode.workspace.openTextDocument(uri);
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
