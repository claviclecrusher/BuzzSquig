/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { ToolDefinition, ToolInput, ToolOutcome } from './model';
import { PendingEdits } from './pendingEdits';
import { findUnique, numberedLines } from './textEdits';

// The tools the chat model works with: reading and searching the workspace, the problems the
// editor reports, edits that wait for review (edit mode) and highlights (search mode).

export type Mode = 'edit' | 'read' | 'search';

/** A place the model highlighted for the user. */
export interface Mark {
	readonly uri: vscode.Uri;
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly note: string;
}

/** What one chat request did, for the chat panel to show. */
export interface ToolLog {
	/** Files with edits that wait for review. */
	readonly edited: Map<string, vscode.Uri>;
	readonly marks: Mark[];
}

const maxReadLines = 2000;
const maxListed = 500;
const maxHits = 200;
const maxSearchedFiles = 5000;
const maxSearchedBytes = 1_000_000;
const ignored = '**/{node_modules,.git,.hg,.svn,dist,out,build,target,.venv,venv,__pycache__,.next,.cache}/**';

const readTools: ToolDefinition[] = [
	{
		name: 'list_files',
		description: 'List files of the workspace, as paths relative to it. Dependency and build folders are left out.',
		input_schema: {
			type: 'object',
			properties: {
				pattern: { type: 'string', description: 'Glob such as "src/**/*.ts". Default: every file.' },
			},
			required: [],
			additionalProperties: false,
		},
	},
	{
		name: 'read_file',
		description: `Read a file: its lines, each prefixed with its number and a tab. Shows the text as it is in the editor, unsaved changes and edits waiting for review included. At most ${maxReadLines} lines a call; pass a line range for the rest of a longer file.`,
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path relative to the workspace.' },
				start_line: { type: 'integer', description: 'First line, from 1. Default 1.' },
				end_line: { type: 'integer', description: 'Last line, inclusive. Default: the end of the file.' },
			},
			required: ['path'],
			additionalProperties: false,
		},
	},
	{
		name: 'search',
		description: 'Search the text of the workspace files. Returns matching lines as path:line: text. Case is ignored unless the query has an upper-case letter.',
		input_schema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Text to find, or a JavaScript regular expression when is_regex is true.' },
				is_regex: { type: 'boolean', description: 'Treat query as a regular expression. Default false.' },
				include: { type: 'string', description: 'Glob of the files to search, such as "**/*.py". Default: every file.' },
			},
			required: ['query'],
			additionalProperties: false,
		},
	},
	{
		name: 'get_problems',
		description: 'The errors and warnings the editor reports (compilers, type checkers, linters), for one file or for the whole workspace. Use it after edits to see whether they introduced problems.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'File to report on. Default: every file with problems.' },
			},
			required: [],
			additionalProperties: false,
		},
	},
];

const editTools: ToolDefinition[] = [
	{
		name: 'propose_edit',
		description: 'Change a file: replace one passage with new text. The change is applied at once and shown to the user, who accepts or rejects it. To delete text pass an empty replace; to insert, include a neighbouring line in find and repeat it in replace.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path relative to the workspace.' },
				find: { type: 'string', description: 'The exact text to replace, copied from read_file without the line numbers. It must occur exactly once in the file: include enough lines to make it unique.' },
				replace: { type: 'string', description: 'The text to put in its place.' },
			},
			required: ['path', 'find', 'replace'],
			additionalProperties: false,
		},
	},
	{
		name: 'create_file',
		description: 'Create a new file with the given content. Fails when the file exists. The user can reject it, which deletes the file.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path relative to the workspace.' },
				content: { type: 'string', description: 'The whole content of the file.' },
			},
			required: ['path', 'content'],
			additionalProperties: false,
		},
	},
];

const markTool: ToolDefinition = {
	name: 'mark',
	description: 'Highlight a range of lines for the user and list it in the chat, with a short note saying why it is relevant. Call it once for each place you found.',
	input_schema: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path relative to the workspace.' },
			start_line: { type: 'integer', description: 'First line, from 1.' },
			end_line: { type: 'integer', description: 'Last line, inclusive.' },
			note: { type: 'string', description: 'One short sentence: what is here.' },
		},
		required: ['path', 'start_line', 'end_line', 'note'],
		additionalProperties: false,
	},
};

export function toolsFor(mode: Mode): ToolDefinition[] {
	return mode === 'edit' ? [...readTools, ...editTools] : mode === 'search' ? [...readTools, markTool] : readTools;
}

/** Yellow highlights of the places the model marked in search mode. */
export class Marks implements vscode.Disposable {

	private marks: Mark[] = [];
	private readonly decoration = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.findMatchForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Center,
	});
	private readonly subscription = vscode.window.onDidChangeVisibleTextEditors(() => this.render());

	dispose(): void {
		this.decoration.dispose();
		this.subscription.dispose();
	}

	add(mark: Mark): void {
		this.marks.push(mark);
		this.render();
	}

	clear(): void {
		this.marks = [];
		this.render();
	}

	private render(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			const key = editor.document.uri.toString();
			const last = editor.document.lineCount - 1;
			editor.setDecorations(this.decoration, this.marks.filter(mark => mark.uri.toString() === key).map(mark => ({
				range: new vscode.Range(Math.min(mark.startLine - 1, last), 0, Math.min(mark.endLine - 1, last), 0),
				hoverMessage: mark.note,
			})));
		}
	}
}

/** The workspace as the tools see it. */
export class WorkspaceTools {

	constructor(
		private readonly pending: PendingEdits,
		private readonly marks: Marks,
	) { }

	private get folders(): readonly vscode.WorkspaceFolder[] {
		return vscode.workspace.workspaceFolders ?? [];
	}

	/** The path the model uses for a file. */
	display(uri: vscode.Uri): string {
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
			const uri = vscode.Uri.file(raw);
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

	/** A line for the user about a tool call that is starting. */
	describeCall(name: string, input: ToolInput): string {
		switch (name) {
			case 'list_files': return vscode.l10n.t("Listing files…");
			case 'read_file': return vscode.l10n.t("Reading {0}…", String(input.path));
			case 'search': return vscode.l10n.t("Searching for “{0}”…", String(input.query).slice(0, 60));
			case 'get_problems': return vscode.l10n.t("Checking problems…");
			case 'propose_edit': return vscode.l10n.t("Editing {0}…", String(input.path));
			case 'create_file': return vscode.l10n.t("Creating {0}…", String(input.path));
			case 'mark': return vscode.l10n.t("Marking {0}…", String(input.path));
			default: return vscode.l10n.t("Working…");
		}
	}

	async run(name: string, input: ToolInput, by: string, log: ToolLog): Promise<ToolOutcome> {
		switch (name) {
			case 'list_files': return this.listFiles(input);
			case 'read_file': return this.readFile(input);
			case 'search': return this.search(input);
			case 'get_problems': return this.getProblems(input);
			case 'propose_edit': return this.proposeEdit(input, by, log);
			case 'create_file': return this.createFile(input, by, log);
			case 'mark': return this.mark(input, log);
			default: return { ok: false, text: `Unknown tool: ${name}` };
		}
	}

	private async listFiles(input: ToolInput): Promise<ToolOutcome> {
		const pattern = typeof input.pattern === 'string' && input.pattern.trim() ? input.pattern.trim() : '**/*';
		const found = await vscode.workspace.findFiles(pattern, ignored, maxListed + 1);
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
		const document = await vscode.workspace.openTextDocument(uri);
		const total = document.lineCount;
		const first = Math.max(1, Number(input.start_line ?? 1));
		const asked = Math.min(total, Number(input.end_line ?? total));
		if (first > total) {
			return { ok: false, text: `The file has only ${total} lines.` };
		}
		const last = Math.min(asked, first + maxReadLines - 1);
		const header = `${this.display(uri)} — lines ${first}-${last} of ${total}`;
		const note = last < asked ? `\n(Stopped at line ${last}. Call read_file again with start_line ${last + 1} for the rest.)` : '';
		return { ok: true, text: `${header}\n${numberedLines(document.getText(), first, last)}${note}` };
	}

	private async search(input: ToolInput): Promise<ToolOutcome> {
		const query = String(input.query);
		if (!query) {
			return { ok: false, text: 'The query is empty.' };
		}
		const flags = /[A-Z]/.test(query) ? '' : 'i';
		let matcher: RegExp;
		try {
			matcher = input.is_regex ? new RegExp(query, flags) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
		} catch (err) {
			return { ok: false, text: `Not a valid regular expression: ${err instanceof Error ? err.message : String(err)}` };
		}
		const include = typeof input.include === 'string' && input.include.trim() ? input.include.trim() : '**/*';
		const files = await vscode.workspace.findFiles(include, ignored, maxSearchedFiles + 1);
		const capped = files.length > maxSearchedFiles;
		const searched = files.slice(0, maxSearchedFiles).sort((a, b) => a.path.localeCompare(b.path));
		const open = new Map(vscode.workspace.textDocuments.map(document => [document.uri.toString(), document]));
		const decoder = new TextDecoder();
		const hits: string[] = [];
		let skipped = 0;
		const searchOne = async (uri: vscode.Uri): Promise<string[]> => {
			let text: string;
			const document = open.get(uri.toString());
			if (document) {
				text = document.getText();
			} else {
				try {
					const stat = await vscode.workspace.fs.stat(uri);
					if (stat.size > maxSearchedBytes) {
						skipped++;
						return [];
					}
					const bytes = await vscode.workspace.fs.readFile(uri);
					if (bytes.subarray(0, 8000).includes(0)) {
						return []; // binary
					}
					text = decoder.decode(bytes);
				} catch {
					return [];
				}
			}
			if (!matcher.test(text)) {
				return [];
			}
			const out: string[] = [];
			const name = this.display(uri);
			const lines = text.split(/\r\n|\n/);
			for (let i = 0; i < lines.length && out.length < 20; i++) {
				if (matcher.test(lines[i])) {
					out.push(`${name}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
				}
			}
			return out;
		};
		for (let at = 0; at < searched.length && hits.length < maxHits; at += 32) {
			const batch = await Promise.all(searched.slice(at, at + 32).map(searchOne));
			for (const found of batch) {
				hits.push(...found);
			}
		}
		const notes: string[] = [];
		if (hits.length > maxHits) {
			hits.length = maxHits;
		}
		if (hits.length >= maxHits) {
			notes.push(`Stopped at ${maxHits} matching lines; there may be more. Narrow the query or the include glob.`);
		}
		if (capped) {
			notes.push(`Only the first ${maxSearchedFiles} files were searched. Narrow the include glob.`);
		}
		if (skipped) {
			notes.push(`${skipped} files over ${maxSearchedBytes / 1_000_000} MB were not searched.`);
		}
		const body = hits.length ? hits.join('\n') : 'No matches.';
		return { ok: true, text: notes.length ? `${body}\n(${notes.join(' ')})` : body };
	}

	private getProblems(input: ToolInput): ToolOutcome {
		const only = typeof input.path === 'string' && input.path.trim() ? this.resolve(input.path).toString() : undefined;
		const lines: string[] = [];
		let more = 0;
		for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
			if (only ? uri.toString() !== only : !vscode.workspace.getWorkspaceFolder(uri)) {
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
			return { ok: true, text: 'The editor reports no errors or warnings. (Checkers run a moment after a change, and only for languages that have one installed.)' };
		}
		return { ok: true, text: lines.join('\n') + (more ? `\n(… and ${more} more)` : '') };
	}

	private async proposeEdit(input: ToolInput, by: string, log: ToolLog): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		const document = await vscode.workspace.openTextDocument(uri);
		const find = String(input.find);
		const found = findUnique(document.getText(), find);
		if (found.kind === 'missing') {
			return { ok: false, text: 'find was not found in the file. Read the file again and copy the text exactly, without line numbers.' };
		}
		if (found.kind === 'ambiguous') {
			return { ok: false, text: `find occurs ${found.count} times in the file. Include more surrounding lines so that it occurs once.` };
		}
		// The length in the document, where the text may use \r\n.
		const length = document.getText().startsWith(find, found.offset) ? find.length : find.replace(/\n/g, '\r\n').length;
		const result = await this.pending.propose(document, found.offset, length, String(input.replace), by);
		if (!result.ok) {
			return { ok: false, text: result.message };
		}
		await this.logEdit(uri, log);
		return { ok: true, text: `Applied to ${this.display(uri)} (now lines ${result.startLine}-${result.endLine}). It waits for the user to accept or reject it.` };
	}

	private async createFile(input: ToolInput, by: string, log: ToolLog): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		try {
			await vscode.workspace.fs.stat(uri);
			return { ok: false, text: 'The file exists. Change it with propose_edit.' };
		} catch {
			// Not there: it can be created.
		}
		const result = await this.pending.proposeFile(uri, String(input.content), by);
		if (!result.ok) {
			return { ok: false, text: result.message };
		}
		await this.logEdit(uri, log);
		return { ok: true, text: `Created ${this.display(uri)}. It waits for the user to accept or reject it.` };
	}

	/** Shows the first file a request changes. The others are listed in the chat; opening each would take the user from file to file. */
	private async logEdit(uri: vscode.Uri, log: ToolLog): Promise<void> {
		const isFirst = !log.edited.size;
		log.edited.set(uri.toString(), uri);
		if (isFirst) {
			await this.pending.reveal(uri, true);
		}
	}

	private async mark(input: ToolInput, log: ToolLog): Promise<ToolOutcome> {
		const uri = this.resolve(String(input.path));
		const document = await vscode.workspace.openTextDocument(uri);
		const startLine = Math.max(1, Math.min(document.lineCount, Number(input.start_line)));
		const endLine = Math.max(startLine, Math.min(document.lineCount, Number(input.end_line)));
		const mark: Mark = { uri, path: this.display(uri), startLine, endLine, note: String(input.note) };
		this.marks.add(mark);
		log.marks.push(mark);
		return { ok: true, text: `Marked ${mark.path}:${startLine}-${endLine}.` };
	}
}
