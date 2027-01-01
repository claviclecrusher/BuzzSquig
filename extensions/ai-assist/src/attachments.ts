/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import * as vscode from 'vscode';
import { bestMatches } from './fuzzy';
import { ChatImage } from './model';
import { Scope } from './projects';
import { keepEnds } from './textEdits';
import { WorkspaceTools } from './tools';

// What a user can attach to a message: passages, files, folders, terminal output, problems, the
// changes in the working tree, and pictures.

export interface Reference {
	/** Missing in conversations from before there were other kinds. */
	readonly kind?: 'lines' | 'file' | 'folder' | 'terminal' | 'problems' | 'changes' | 'image';
	/** A path, or a name for what has none. */
	readonly path: string;
	readonly startLine?: number;
	readonly endLine?: number;
	/** The attached text. A file or folder gets it when the message is sent. */
	readonly text?: string;
	readonly image?: ChatImage;
}

/** An entry of the list that opens with @. */
export interface Suggestion {
	readonly kind: 'file' | 'folder' | 'problems' | 'changes';
	readonly path: string;
	readonly detail?: string;
}

/** Longest attached file; of a longer one the model gets the start and reads on by itself. */
const maxFileLength = 60_000;
const maxChangesLength = 100_000;
const maxKnownFiles = 50_000;
const maxSuggestions = 12;

export class Attachments {

	private known: { readonly at: number; readonly paths: Promise<string[]> } | undefined;

	constructor(private readonly tools: WorkspaceTools) { }

	/** The files and folders of the workspace. A folder ends with a slash. */
	private paths(): Promise<string[]> {
		if (!this.known || Date.now() - this.known.at > 15_000) {
			this.known = {
				at: Date.now(),
				paths: this.tools.files(['**/*'], maxKnownFiles).then(uris => {
					const files = uris.map(uri => this.tools.display(uri));
					const folders = new Set<string>();
					for (const file of files) {
						for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1)) {
							const folder = file.slice(0, at + 1);
							if (folders.has(folder)) {
								break;
							}
							folders.add(folder);
						}
					}
					return [...files, ...folders];
				}),
			};
		}
		return this.known.paths;
	}

	/** What fits the text after an @. */
	async suggest(query: string): Promise<Suggestion[]> {
		const special: Suggestion[] = [
			{ kind: 'problems', path: 'problems', detail: vscode.l10n.t("errors and warnings in the workspace") },
			{ kind: 'changes', path: 'changes', detail: vscode.l10n.t("uncommitted changes (git diff)") },
		];
		const wanted = query.toLowerCase();
		const open = vscode.window.tabGroups.all.flatMap(group => group.tabs)
			.map(tab => tab.input instanceof vscode.TabInputText ? tab.input.uri : undefined)
			.filter(uri => uri && vscode.workspace.getWorkspaceFolder(uri))
			.map(uri => this.tools.display(uri!));
		// Without a query: what is open.
		const paths = wanted ? bestMatches(await this.paths(), wanted, maxSuggestions) : [...new Set(open)].slice(0, maxSuggestions);
		return [
			...special.filter(entry => entry.path.startsWith(wanted)),
			...paths.map((path): Suggestion => path.endsWith('/') ? { kind: 'folder', path } : { kind: 'file', path }),
		];
	}

	/** Fills in the text of the references that stand for something as it is now. */
	resolve(references: readonly Reference[], scope: Scope): Promise<Reference[]> {
		return Promise.all(references.map(async reference => {
			try {
				switch (reference.kind) {
					case 'file': return { ...reference, text: await this.file(reference.path) };
					case 'folder': return { ...reference, text: await this.folder(reference.path) };
					case 'problems': return { ...reference, text: this.tools.problems(undefined, scope) };
					case 'changes': return { ...reference, text: await this.changes(scope) };
					default: return reference;
				}
			} catch (error) {
				return { ...reference, text: `(Not available: ${error instanceof Error ? error.message : String(error)})` };
			}
		}));
	}

	private async file(path: string): Promise<string> {
		return this.tools.fileText(this.tools.resolve(path), maxFileLength);
	}

	private async folder(path: string): Promise<string> {
		// The folder of the workspace itself has an absolute path, unlike what is in it.
		const wanted = this.tools.resolve(path.replace(/(?<=.)\/$/, '')).path;
		const root = vscode.workspace.workspaceFolders?.find(({ uri }) => uri.path === wanted);
		const start = !root ? path : vscode.workspace.workspaceFolders!.length > 1 ? `${root.name}/` : '';
		const inside = (await this.paths()).filter(other => other.startsWith(start) && !other.endsWith('/')).sort();
		if (!inside.length) {
			return '(No files. Those that git ignores are not listed.)';
		}
		const shown = inside.slice(0, 500);
		return shown.join('\n') + (inside.length > shown.length ? `\n(… and ${inside.length - shown.length} more files; use list_files)` : '');
	}

	private async changes(scope: Scope): Promise<string> {
		const folder = scope.current ?? vscode.workspace.workspaceFolders?.[0].uri;
		if (!folder) {
			return '(No folder is open.)';
		}
		const git = (...args: string[]) => new Promise<string>((resolve, reject) => {
			execFile('git', ['-c', 'core.quotePath=false', '-c', 'color.status=false', ...args], { cwd: folder.fsPath, maxBuffer: 50_000_000, windowsHide: true }, (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout));
		});
		const diffWith = (base: string) => git('diff', base, '--no-color', '--no-ext-diff', '--', '.');
		// Before the first commit there is no HEAD, only what is staged.
		const [status, diff] = await Promise.all([git('status', '--short', '--', '.'), diffWith('HEAD').catch(() => diffWith('--cached'))]);
		return status.trim() ? `${status}\n${keepEnds(diff, maxChangesLength)}` : '(No uncommitted changes.)';
	}
}

/** A reference as the model gets it. Pictures go another way. */
export function referenceText(reference: Reference): string {
	switch (reference.kind) {
		case 'image': return '';
		case 'terminal': return `<terminal_output>\n${reference.text}\n</terminal_output>`;
		case 'problems': return `<problems>\n${reference.text}\n</problems>`;
		case 'changes': return `<uncommitted_changes>\n${reference.text}\n</uncommitted_changes>`;
		case 'folder': return `<folder path="${reference.path}">\n${reference.text}\n</folder>`;
		case 'file': return `<reference file="${reference.path}">\n${reference.text}\n</reference>`;
		default: return `<reference file="${reference.path}" lines="${reference.startLine}-${reference.endLine}">\n${reference.text}\n</reference>`;
	}
}
