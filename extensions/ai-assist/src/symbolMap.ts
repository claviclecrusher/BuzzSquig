/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Worker } from 'worker_threads';
import { protectedReason } from './protectedFiles';
import { Language, languageOf, RawFile, sourceExtensions } from './symbolExtract';
import { Call, SymbolCalls } from './symbolCalls';
import { idsOf, MapSymbol, SymbolModel } from './symbolModel';
import { FileSummaries, findText, generatedMark, listText, Made, mapFiles, promptText } from './symbolText';
import { Part, SummaryStore } from './summaryStore';
import type { ParseAnswer, ParseRequest } from './symbolWorker';

// The symbol map of the workspace: classes, functions and how classes relate. It is made at the first message
// or when the structure view asks for it, follows the files from then on, and is written to `.nazar/symbols`
// from the first message on.

const maxFiles = 20_000;
/** Longest map that goes along whole with every message, in characters (about 7,000 tokens). */
const maxPromptLength = 24_000;
const maxAnswerLength = 20_000;
/** How long a message waits for the map. A large project is mapped while the assistant works. */
const maxWait = 3_000;
const parallel = 16;
/** With so many files waiting for each worker, another one starts. One core stays free for the rest. */
const busy = 4;
const maxWorkers = Math.max(1, Math.min(3, os.availableParallelism() - 1));
const updateDelay = 500;
/** How often a file is tried again that is there but cannot be read, each time after twice as long. */
const maxRetries = 5;
/** How often the structure view hears how far the first reading is. */
const progressDelay = 200;
/** The parser takes memory; it goes when it has nothing to do for this long. */
const idleTime = 60_000;
/** Raise it when `RawFile` or what is found in a file changes. */
const cacheVersion = 6;
const skipped = /(?:^|\/)(?:node_modules|\.git|\.hg|\.svn|\.venv|__pycache__|\.nazar)\//;

const agentFolder = '.nazar';
/** Next to the map. Holds what a model wrote, unlike the map itself. */
const summaryFile = 'summaries.json';
/** Longest code of one symbol that goes to the model for a summary. */
const maxPartLength = 8_000;
/** Of the code of a file outside of its functions and classes. */
const maxOutsideLength = 4_000;
const ignoreText = `# Written by AI Assist. What it can make again at any time is not committed.
# Other files in this folder, such as what you marked as important, are.
/symbols/
/.gitignore
`;

/** A symbol or file without a summary, and where that belongs. */
export interface Unsummarized {
	/** The file it is in. */
	readonly name: string;
	readonly part: Part;
	readonly store: SummaryStore;
}

/** The symbols of a file with their summaries, and what they were made from. */
interface Described {
	readonly from: readonly MapSymbol[];
	readonly raw: RawFile | undefined;
	readonly revision: number;
	readonly symbols: readonly MapSymbol[];
}

interface CachedFile {
	readonly version: string;
	readonly file: RawFile;
}

/** The part of `WorkspaceTools` that finds and names files. */
interface WorkspaceFiles {
	files(patterns: string[], max: number, token?: vscode.CancellationToken): Promise<vscode.Uri[]>;
	display(uri: vscode.Uri): string;
}

/** The files that count. */
interface Within {
	contains(uri: vscode.Uri): boolean;
}

/** A file as the structure view gets it. Without `symbols` it is gone. */
interface FileEntry {
	readonly uri: vscode.Uri;
	readonly symbols?: readonly MapSymbol[];
	readonly calls?: readonly Call[];
}

/** The folder of the grammars. The packaged editor keeps them next to the archive of its modules. */
async function grammarFolder(): Promise<string> {
	const inModules = path.join('@vscode', 'tree-sitter-wasm', 'wasm');
	const unpacked = path.join(vscode.env.appRoot, 'node_modules.asar.unpacked', inModules);
	return fs.promises.access(unpacked).then(() => unpacked, () => path.join(vscode.env.appRoot, 'node_modules', inModules));
}

interface Waiting {
	readonly resolve: (answer: ParseAnswer) => void;
	readonly reject: (error: Error) => void;
}

class Parser implements vscode.Disposable {
	/** The workers with what they have not answered yet. One is enough, except to read a project for the first time. */
	private readonly workers = new Map<Worker, Map<number, Waiting>>();
	private lastId = 0;
	private grammars: Promise<string> | undefined;
	private idle: NodeJS.Timeout | undefined;

	async parse(request: Omit<ParseRequest, 'id'>): Promise<ParseAnswer> {
		const grammars = await (this.grammars ??= grammarFolder());
		clearTimeout(this.idle);
		const [worker, waiting] = this.leastBusy(grammars);
		const id = ++this.lastId;
		return new Promise((resolve, reject) => {
			waiting.set(id, { resolve, reject });
			worker.postMessage({ ...request, id } satisfies ParseRequest);
		});
	}

	private leastBusy(grammars: string): [Worker, Map<number, Waiting>] {
		const [first] = [...this.workers].sort(([, one], [, other]) => one.size - other.size);
		return first && (first[1].size < busy || this.workers.size >= maxWorkers) ? first : this.start(grammars);
	}

	private start(treeSitter: string): [Worker, Map<number, Waiting>] {
		const worker = new Worker(path.join(__dirname, 'symbolWorker.js'), { workerData: { treeSitter } });
		const waiting = new Map<number, Waiting>();
		this.workers.set(worker, waiting);
		worker.on('message', (answer: ParseAnswer) => {
			waiting.get(answer.id)?.resolve(answer);
			waiting.delete(answer.id);
			if ([...this.workers.values()].every(({ size }) => !size)) {
				[...this.workers.keys()].slice(1).forEach(other => this.stop(other));
				clearTimeout(this.idle);
				this.idle = setTimeout(() => this.dispose(), idleTime);
			}
		});
		worker.on('error', error => this.end(worker, error instanceof Error ? error : new Error(String(error))));
		worker.on('exit', () => this.end(worker, new Error('The parser ended.')));
		return [worker, waiting];
	}

	private end(worker: Worker, error: Error): void {
		const waiting = this.workers.get(worker);
		this.workers.delete(worker);
		waiting?.forEach(({ reject }) => reject(error));
	}

	private stop(worker: Worker): void {
		// At once, not when the worker has ended: what is asked for until then needs a new one.
		this.end(worker, new Error('The parser ended.'));
		worker.terminate();
	}

	dispose(): void {
		clearTimeout(this.idle);
		[...this.workers.keys()].forEach(worker => this.stop(worker));
	}
}

export class SymbolMap implements vscode.Disposable {
	private readonly model = new SymbolModel();
	/** Only kept up to date for the structure view. */
	private readonly calls = new SymbolCalls();
	private readonly uris = new Map<string /* path */, vscode.Uri>();
	private readonly versions = new Map<string /* path */, CachedFile>();
	private readonly parser = new Parser();
	private readonly disposables: vscode.Disposable[] = [this.parser];

	private built: Promise<void> | undefined;
	/** The last of the updates, which run one after the other. */
	private updating: Promise<void> = Promise.resolve();
	private readonly changedUris = new Map<string, vscode.Uri>();
	private listChanged = false;
	/** Changed files that the project ignores, such as what a build writes. */
	private readonly ignored = new Set<string /* uri */>();
	private timer: NodeJS.Timeout | undefined;
	/** Files that are there but could not be read, with how often they were tried again. */
	private readonly unreadable = new Map<string, number>();
	private readonly retryTimers = new Set<NodeJS.Timeout>();

	/** Whether the user has written to the assistant: then the map is written to the project. */
	private isWritten = false;
	private writing: Promise<void> = Promise.resolve();
	private readonly written = new Map<string /* uri */, string>();
	private readonly made = new Map<string /* uri of the workspace folder */, Made>();
	private readonly stores = new Map<string /* uri of the workspace folder */, SummaryStore>();
	private readonly described = new Map<string /* path */, Described>();
	/** Changes with the summaries. */
	private revision = 0;
	private withSimilar = false;
	private readonly changedFiles = new vscode.EventEmitter<readonly string[]>();
	/** Hears which files with code there are, each time that was looked for, and finds the projects they are in. */
	findProjects: (files: readonly vscode.Uri[]) => Promise<void> = async () => { };
	private findingProjects: Promise<void> = Promise.resolve();
	/** Tells the paths of files that were read anew. */
	readonly onDidChange = this.changedFiles.event;

	/** Whether the structure view follows the map. */
	private isFollowed = false;

	constructor(private readonly context: vscode.ExtensionContext, private readonly workspace: WorkspaceFiles) { }

	/**
	 * The map for a message: whole or an overview. Undefined when there is no source code. When not all files fit in,
	 * those near the folder `near` do.
	 */
	async forMessage(scope: Within, near?: string): Promise<string | undefined> {
		this.isWritten = true;
		const ready = this.ready().then(() => {
			this.write();
			return true;
		}, error => {
			console.error('[ai-assist] could not make the symbol map', error);
			return undefined;
		});
		let timer: NodeJS.Timeout | undefined;
		const isReady = await Promise.race([ready, new Promise<false>(resolve => timer = setTimeout(() => resolve(false), maxWait))]);
		clearTimeout(timer);
		return isReady ? promptText(this.filesIn(scope), maxPromptLength, this.fileSummaries(scope), near)
			: isReady === false ? '<symbol_map>\nThe map of the classes and functions is still being made. find_symbols waits for it.\n</symbol_map>' : undefined;
	}

	async find(query: string, within: string | undefined, scope: Within): Promise<string> {
		await this.ready();
		return findText(this.filesIn(scope), query, within, maxAnswerLength, this.fileSummaries(scope));
	}

	/** The files of `scope` with what is in them. */
	private filesIn(scope: Within): ReadonlyMap<string, readonly MapSymbol[]> {
		return new Map([...this.describedFiles()].filter(([name]) => this.isIn(scope, name)));
	}

	private isIn(scope: Within, name: string): boolean {
		const uri = this.uris.get(name);
		return !!uri && scope.contains(uri);
	}

	/** Everything, for the structure view, which hears of changes from then on. */
	async all(): Promise<{ readonly files: readonly FileEntry[] }> {
		await this.ready();
		if (!this.isFollowed) {
			this.isFollowed = true;
			this.calls.update(this.model, this.model.files.keys());
		}
		return { files: [...this.model.files.keys()].map(path => this.entry(path)) };
	}

	/**
	 * What would be different in the map if `originals` were in the files: the entries of all files with other symbols or
	 * calls then. A file without a text would not exist. For the structure view, while changes of the AI wait for review.
	 */
	async without(originals: readonly { readonly uri: vscode.Uri; readonly text?: string }[]): Promise<readonly FileEntry[]> {
		await this.ready();
		const before = new Map<string, RawFile | undefined>();
		for (const { uri, text } of originals) {
			const language = languageOf(uri.path);
			const name = this.workspace.display(uri);
			if (language && this.uris.has(name)) {
				before.set(name, text === undefined ? undefined : (await this.parser.parse({ language, text })).file);
			}
		}
		if (!before.size) {
			return [];
		}
		// The map is changed and changed back at once, without anything in between that could see it.
		const now = new Map([...before.keys()].map(name => [name, this.model.rawFiles.get(name)]));
		const changed = new Set([...this.model.update(before), ...this.calls.update(this.model, before.keys())]);
		const entries = [...changed].map(name => this.entry(name));
		trace('without', entries.map(({ symbols }, index) => `${[...changed][index]}:${symbols?.length}`));
		this.model.update(now);
		this.calls.update(this.model, now.keys());
		return entries;
	}

	private entry(path: string): FileEntry {
		return { uri: this.uris.get(path)!, symbols: this.model.files.get(path), calls: this.calls.of(path) };
	}

	/** Waits until the map has every change of the files that is known. */
	private async ready(): Promise<void> {
		if (!this.built) {
			this.built = this.build();
			this.built.catch(() => this.built = undefined);
		}
		await this.built;
		await this.update();
	}

	private async build(): Promise<void> {
		if (!this.disposables.some(disposable => disposable !== this.parser)) {
			this.watch();
		}
		await this.readSummaries();
		const cache = await this.readCache();
		await this.take(await this.list(), cache);
		// What the names mean depends on them.
		await this.findingProjects;
		await this.writeCache();
	}

	private async codeFiles(): Promise<vscode.Uri[]> {
		const found = await this.workspace.files([`**/*.{${sourceExtensions.join(',')}}`], maxFiles);
		return found.filter(uri => languageOf(uri.path) && !skipped.test(this.workspace.display(uri)));
	}

	/** The files with code, looked for anew. The map takes over those it did not hear of: of a new folder only the folder is told. */
	async currentFiles(): Promise<vscode.Uri[]> {
		const found = await this.codeFiles();
		if (this.built && found.some(uri => !this.uris.has(this.workspace.display(uri)))) {
			this.listAgain();
		}
		return found;
	}

	private async list(): Promise<vscode.Uri[]> {
		const found = await this.codeFiles();
		this.findingProjects = this.findProjects(found).catch(error => console.warn('[ai-assist] could not find the projects', error));
		return found;
	}

	/** Parses `uris`, which are all files when `cache` is given. */
	private async take(uris: readonly vscode.Uri[], cache?: ReadonlyMap<string, CachedFile>): Promise<void> {
		const changes = new Map<string, RawFile | undefined>();
		const queue = uris[Symbol.iterator]();
		let done = 0;
		const tell = () => {
			// Not there in an editor without the structure view.
			vscode.commands.executeCommand('_coreView.symbolMapProgress', { done, total: uris.length }).then(undefined, () => { });
		};
		const timer = cache && setInterval(tell, progressDelay);
		await Promise.all(Array.from({ length: parallel }, async () => {
			for (const uri of queue) {
				const name = this.workspace.display(uri);
				const known = this.versions.get(name) ?? cache?.get(name);
				const file = await this.read(uri, name, known);
				this.uris.set(name, uri);
				if (file !== known?.file || !this.model.files.has(name)) {
					changes.set(name, file);
				}
				done++;
			}
		})).finally(() => clearInterval(timer));
		this.apply(changes);
	}

	private async parse(uri: vscode.Uri, language: Language, options: Pick<ParseRequest, 'known' | 'withCodes'>): Promise<ParseAnswer> {
		const answer = await this.parser.parse(uri.scheme === 'file'
			? { ...options, language, path: uri.fsPath }
			: { ...options, language, text: new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) });
		if (answer.error) {
			throw new Error(answer.error);
		}
		return answer;
	}

	private async read(uri: vscode.Uri, name: string, known: CachedFile | undefined): Promise<RawFile | undefined> {
		const language = languageOf(uri.path)!;
		try {
			const answer = await this.parse(uri, language, { known: known?.version });
			const file = answer.unchanged ? known!.file : answer.file!;
			if (uri.scheme === 'file') {
				this.versions.set(name, { version: answer.unchanged ? known!.version : answer.version!, file });
			}
			this.unreadable.delete(name);
			return file;
		} catch (error) {
			// On Windows another program can lock a file for a moment, and nothing tells when it is free again.
			const retries = this.unreadable.get(name) ?? 0;
			trace('unreadable', name, String(error), { retries, exists: await exists(uri) });
			if (retries < maxRetries && await exists(uri)) {
				this.unreadable.set(name, retries + 1);
				this.retryLater(uri, updateDelay * 2 ** retries);
				return known?.file ?? this.model.rawFiles.get(name);
			}
			// Deleted meanwhile, or not readable.
			this.unreadable.delete(name);
			console.warn(`[ai-assist] no symbols of ${name}: ${error instanceof Error ? error.message : String(error)}`);
			this.versions.delete(name);
			return undefined;
		}
	}

	/** Takes over which folders are repositories. */
	setProjects(folders: readonly vscode.Uri[]): void {
		const changed = this.model.setProjects(folders.map(uri => this.workspace.display(vscode.Uri.joinPath(uri, 'x')).replace(/\/?x$/, '')));
		this.calls.forget();
		this.tell(changed, this.model.files.keys());
		if (changed.length && this.isWritten) {
			this.write();
		}
	}

	/** Tells the structure view what is different in the files whose symbols changed, and in the calls after a change of `paths`. */
	private tell(changed: readonly string[], paths: Iterable<string>): void {
		const told = this.isFollowed ? [...new Set([...changed, ...this.calls.update(this.model, paths)])] : [];
		if (told.length) {
			const entries = told.map(name => this.entry(name));
			trace('told', entries.map(({ symbols }, index) => `${told[index]}:${symbols?.length}`));
			// Not there in an editor without the structure view.
			vscode.commands.executeCommand('_coreView.symbolMapChanged', entries).then(undefined, () => { });
		}
	}

	private apply(changes: ReadonlyMap<string, RawFile | undefined>): void {
		const changed = this.model.update(changes);
		this.tell(changed, changes.keys());
		for (const [name, file] of changes) {
			if (!file) {
				this.uris.delete(name);
				this.versions.delete(name);
			}
		}
		if ((changed.length || (changes.size && this.hasSummaries)) && this.isWritten) {
			this.write();
		}
		if (changes.size) {
			this.changedFiles.fire([...changes.keys()]);
		}
	}

	// --- summaries

	get hasSummaries(): boolean {
		return [...this.stores.values()].some(store => store.size);
	}

	/** Whether code that changed a little keeps the summary it had. */
	keepSimilar(keep: boolean): void {
		if (this.withSimilar !== keep) {
			this.withSimilar = keep;
			this.summariesChanged();
		}
	}

	private storeOf(name: string): SummaryStore | undefined {
		const folders = vscode.workspace.workspaceFolders ?? [];
		const folder = folders.length < 2 ? folders[0] : folders.find(folder => name.startsWith(`${folder.name}/`));
		return folder && this.stores.get(folder.uri.toString());
	}

	/** The map with the summaries. A file that did not change is the same object as before. */
	private describedFiles(): ReadonlyMap<string, readonly MapSymbol[]> {
		if (!this.hasSummaries) {
			return this.model.files;
		}
		return new Map([...this.model.files].map(([name, from]) => {
			const raw = this.model.rawFiles.get(name);
			let entry = this.described.get(name);
			if (entry?.from !== from || entry.raw !== raw || entry.revision !== this.revision) {
				const store = this.storeOf(name);
				entry = { from, raw, revision: this.revision, symbols: from.map((symbol, index) => ({ ...symbol, summary: raw && store?.get(raw.symbols[index].hash, this.withSimilar) })) };
				this.described.set(name, entry);
			}
			return [name, entry.symbols];
		}));
	}

	/** The summaries of the files of `scope`, or of all. One that changed keeps its summary until it gets a new one: what it is for stays. */
	private fileSummaries(scope?: Within): FileSummaries {
		const summaries = new Map<string, string>();
		if (this.hasSummaries) {
			for (const name of this.model.rawFiles.keys()) {
				const summary = !scope || this.isIn(scope, name) ? this.storeOf(name)?.latest(fileId(name)) : undefined;
				if (summary) {
					summaries.set(name, summary);
				}
			}
		}
		return summaries;
	}

	/** The files of `names` in `scope`, or all of it, that have no summary for what is in them now. */
	async unsummarizedFiles(scope: Within, names?: Iterable<string>, token?: vscode.CancellationToken): Promise<Unsummarized[]> {
		await this.ready();
		const described = this.describedFiles();
		const found = new Map<string, Unsummarized>();
		const wanted = [...names ?? this.model.rawFiles.keys()].filter(name => this.isIn(scope, name)).sort();
		const queue = wanted[Symbol.iterator]();
		await Promise.all(Array.from({ length: parallel }, async () => {
			for (const name of queue) {
				const store = this.storeOf(name);
				const uri = this.uris.get(name);
				const raw = this.model.rawFiles.get(name);
				if (token?.isCancellationRequested) {
					return;
				}
				if (!store || !uri || !raw?.hash || store.has(fileHash(name, raw.hash))) {
					continue;
				}
				try {
					const { file, codes } = await this.parse(uri, languageOf(uri.path)!, { withCodes: true });
					if (file!.hash !== raw.hash) {
						// It changes right now and is told of again.
						continue;
					}
					const outside = codes!.at(-1)!;
					const names = file!.symbols.map(({ name, signature }) => `${name}${signature ?? ''}`).join('\n');
					found.set(name, { name, store, part: {
						id: fileId(name), kind: 'file', hash: fileHash(name, raw.hash), basis: `${outside}\n${names}`,
						code: `${outside.slice(0, maxOutsideLength)}\n\n${listText(new Map([[name, described.get(name) ?? []]]))}`.trim().slice(0, maxPartLength),
					} });
				} catch (error) {
					// Deleted meanwhile, or not readable.
					console.warn(`[ai-assist] no code of ${name}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}));
		return wanted.flatMap(name => found.get(name) ?? []);
	}

	/** The symbols without a summary in the files `names` of `scope`, or in all of it. The code is read again: the map only keeps its hash. */
	async unsummarized(scope: Within, names?: Iterable<string>, token?: vscode.CancellationToken): Promise<Unsummarized[]> {
		await this.ready();
		const found = new Map<string, Unsummarized[]>();
		const wanted = [...names ?? this.model.rawFiles.keys()].filter(name => this.isIn(scope, name)).sort();
		const queue = wanted[Symbol.iterator]();
		await Promise.all(Array.from({ length: parallel }, async () => {
			for (const name of queue) {
				if (token?.isCancellationRequested) {
					return;
				}
				const store = this.storeOf(name);
				const uri = this.uris.get(name);
				if (!store || !uri || (this.model.rawFiles.get(name)?.symbols ?? []).every(({ hash }) => store.has(hash))) {
					continue;
				}
				try {
					const { file, codes } = await this.parse(uri, languageOf(uri.path)!, { withCodes: true });
					const ids = idsOf(name, file!);
					found.set(name, file!.symbols.map(({ kind, hash }, index) => ({ name, store, part: { id: ids[index], kind, hash, code: codes![index].slice(0, maxPartLength) } })).filter(({ part }) => !store.has(part.hash)));
				} catch (error) {
					// Deleted meanwhile, or not readable.
					console.warn(`[ai-assist] no code of ${name}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}));
		return wanted.flatMap(name => found.get(name) ?? []);
	}

	/** Shows the summaries as they are now in the map. */
	summariesChanged(): void {
		this.revision++;
		if (this.isWritten) {
			this.write();
		}
	}

	private async readSummaries(): Promise<void> {
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			const key = folder.uri.toString();
			if (!this.stores.has(key)) {
				const store = new SummaryStore();
				store.read(await readText(vscode.Uri.joinPath(folder.uri, agentFolder, 'symbols', summaryFile)) ?? '');
				this.stores.set(key, store);
			}
		}
	}

	/** Writes the summaries to the project, with the map. */
	async saveSummaries(): Promise<void> {
		const current = new Map<SummaryStore, Map<string, string>>();
		for (const [name, file] of this.model.rawFiles) {
			const store = this.storeOf(name);
			if (store) {
				const hashes = current.get(store) ?? new Map<string, string>();
				current.set(store, hashes);
				idsOf(name, file).forEach((id, index) => hashes.set(id, file.symbols[index].hash));
				if (file.hash) {
					hashes.set(fileId(name), fileHash(name, file.hash));
				}
			}
		}
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			const store = this.stores.get(folder.uri.toString());
			if (store?.size) {
				store.keep(current.get(store) ?? new Map());
				const symbols = await this.symbolFolder(folder);
				if (symbols) {
					await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(symbols, summaryFile), new TextEncoder().encode(store.toText()));
				}
			}
		}
		this.isWritten = true;
		this.summariesChanged();
	}

	// --- following the files

	private watch(): void {
		const watcher = vscode.workspace.createFileSystemWatcher('**/*');
		const changed = (uri: vscode.Uri) => {
			if (/(?:^|\/)\.gitignore$/.test(uri.path)) {
				this.listAgain();
			} else if (!this.ignored.has(uri.toString()) && languageOf(uri.path) && !skipped.test(this.workspace.display(uri))) {
				this.changedUris.set(uri.toString(), uri);
				this.schedule();
			}
		};
		this.disposables.push(
			watcher,
			watcher.onDidChange(changed),
			watcher.onDidCreate(async uri => {
				changed(uri);
				// Of a folder that was renamed or moved here only the folder is told.
				if (!languageOf(uri.path) && !skipped.test(`${this.workspace.display(uri)}/`) && await isFolder(uri)) {
					this.listChanged = true;
					this.schedule();
				}
			}),
			// Sooner than the watcher, for a look-up right after an edit.
			vscode.workspace.onDidSaveTextDocument(document => changed(document.uri)),
			watcher.onDidDelete(uri => {
				changed(uri);
				const folder = `${this.workspace.display(uri)}/`;
				for (const [name, file] of this.uris) {
					// Of a deleted folder only the folder is told.
					if (name.startsWith(folder)) {
						this.changedUris.set(file.toString(), file);
						this.schedule();
					}
				}
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(async () => {
				await this.readSummaries();
				this.listAgain();
			}),
		);
	}

	private listAgain(): void {
		this.ignored.clear();
		this.listChanged = true;
		this.schedule();
	}

	private schedule(): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.update().catch(error => console.error('[ai-assist] could not update the symbol map', error)), updateDelay);
	}

	private retryLater(uri: vscode.Uri, delay: number): void {
		const timer = setTimeout(() => {
			this.retryTimers.delete(timer);
			this.changedUris.set(uri.toString(), uri);
			this.schedule();
		}, delay);
		this.retryTimers.add(timer);
	}

	private update(): Promise<void> {
		clearTimeout(this.timer);
		const next = this.updating.catch(() => { }).then(() => this.takeChanges());
		this.updating = next;
		return next;
	}

	private async takeChanges(): Promise<void> {
		await this.built;
		if (!this.changedUris.size && !this.listChanged) {
			return;
		}
		const uris = [...this.changedUris.values()];
		const listAgain = this.listChanged;
		this.changedUris.clear();
		this.listChanged = false;
		const isKnown = (uri: vscode.Uri) => this.uris.has(this.workspace.display(uri));
		if (!listAgain && uris.every(isKnown)) {
			await this.take(uris);
			return;
		}
		// A new file can be one that the project ignores.
		const all = await this.list();
		const names = new Set(all.map(uri => this.workspace.display(uri)));
		const gone = [...this.uris.keys()].filter(name => !names.has(name));
		trace('listed', [...names], 'gone', gone, 'changed', uris.map(uri => this.workspace.display(uri)));
		this.apply(new Map(gone.map(name => [name, undefined])));
		const changed = new Set(uris.map(uri => uri.toString()));
		const listed = new Set(all.map(uri => uri.toString()));
		for (const uri of uris) {
			// Not a file that was deleted: it can come back.
			if (!listed.has(uri.toString()) && await exists(uri)) {
				this.ignored.add(uri.toString());
			}
		}
		await this.take(all.filter(uri => changed.has(uri.toString()) || !isKnown(uri)));
	}

	// --- what is kept

	private get cacheFile(): vscode.Uri | undefined {
		return this.context.storageUri && vscode.Uri.joinPath(this.context.storageUri, 'symbols.json');
	}

	private async readCache(): Promise<ReadonlyMap<string, CachedFile>> {
		try {
			const { version, files } = JSON.parse(await fs.promises.readFile(this.cacheFile!.fsPath, 'utf8'));
			return new Map(version === cacheVersion ? files : []);
		} catch {
			return new Map();
		}
	}

	/** Keeps what was found, so that the next window only parses files that changed since. */
	private async writeCache(): Promise<void> {
		const file = this.cacheFile;
		if (!file || !this.versions.size) {
			return;
		}
		try {
			await fs.promises.mkdir(path.dirname(file.fsPath), { recursive: true });
			await fs.promises.writeFile(`${file.fsPath}.new`, JSON.stringify({ version: cacheVersion, files: [...this.versions] }));
			await fs.promises.rename(`${file.fsPath}.new`, file.fsPath);
		} catch (error) {
			console.warn('[ai-assist] could not keep the symbol map', error);
		}
	}

	/** Writes the map to `.nazar/symbols` of each workspace folder, after what is being written. */
	private write(): void {
		this.writing = this.writing.then(async () => {
			for (const folder of vscode.workspace.workspaceFolders ?? []) {
				await this.writeFolder(folder);
			}
		}).catch(error => console.error('[ai-assist] could not write the symbol map', error));
	}

	/** The folder for the map, ready to be written to, or undefined when a link leads it elsewhere. */
	private async symbolFolder(folder: vscode.WorkspaceFolder): Promise<vscode.Uri | undefined> {
		const agent = vscode.Uri.joinPath(folder.uri, agentFolder);
		const symbols = vscode.Uri.joinPath(agent, 'symbols');
		// A link in the project could lead the files elsewhere.
		if (await protectedReason(vscode.Uri.joinPath(symbols, '_overview.md')) || await protectedReason(vscode.Uri.joinPath(symbols, summaryFile))) {
			return undefined;
		}
		const ignore = vscode.Uri.joinPath(agent, '.gitignore');
		if (!await exists(ignore)) {
			await vscode.workspace.fs.writeFile(ignore, new TextEncoder().encode(ignoreText));
		}
		return symbols;
	}

	private async writeFolder(folder: vscode.WorkspaceFolder): Promise<void> {
		const symbols = vscode.Uri.joinPath(folder.uri, agentFolder, 'symbols');
		const made = this.made.get(folder.uri.toString()) ?? new Map();
		this.made.set(folder.uri.toString(), made);
		const prefix = (vscode.workspace.workspaceFolders?.length ?? 0) < 2 ? '' : `${folder.name}/`;
		const summaries = new Map([...this.fileSummaries()].filter(([name]) => name.startsWith(prefix)).map(([name, summary]) => [name.slice(prefix.length), summary]));
		const texts = mapFiles(this.filesOf(folder), made, summaries);
		if (!texts.size && ![...this.written.keys()].some(uri => uri.startsWith(`${symbols}/`))) {
			return;
		}
		if (!await this.symbolFolder(folder)) {
			return;
		}
		for (const [name, text] of texts) {
			const uri = vscode.Uri.joinPath(symbols, name);
			if (this.written.get(uri.toString()) !== text) {
				const before = await readText(uri);
				if (before !== text && (before === undefined || before.startsWith(generatedMark))) {
					await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
				}
				this.written.set(uri.toString(), text);
			}
		}
		await this.removeOld(symbols, '', texts);
	}

	/** Deletes the map files of folders that are gone. */
	private async removeOld(symbols: vscode.Uri, folder: string, texts: ReadonlyMap<string, string>): Promise<void> {
		const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(symbols, folder)).then(found => found, () => []);
		for (const [name, type] of entries) {
			const relative = folder ? `${folder}/${name}` : name;
			const uri = vscode.Uri.joinPath(symbols, relative);
			if (type === vscode.FileType.Directory) {
				await this.removeOld(symbols, relative, texts);
			} else if (type === vscode.FileType.File && name.endsWith('.md') && !texts.has(relative) && (await readText(uri))?.startsWith(generatedMark)) {
				await vscode.workspace.fs.delete(uri);
				this.written.delete(uri.toString());
			}
		}
	}

	/** The files in `folder` with paths from there. */
	private filesOf(folder: vscode.WorkspaceFolder): ReadonlyMap<string, readonly MapSymbol[]> {
		if ((vscode.workspace.workspaceFolders?.length ?? 0) < 2) {
			return this.describedFiles();
		}
		const prefix = `${folder.name}/`;
		const short = <T extends string | undefined>(id: T) => (id?.startsWith(prefix) ? id.slice(prefix.length) : id) as T;
		const shorten = <T extends { readonly target?: string }>(relations: readonly T[] | undefined) => relations?.map(relation => ({ ...relation, target: short(relation.target) }));
		return new Map([...this.describedFiles()].filter(([name]) => name.startsWith(prefix)).map(([name, symbols]) => [short(name), symbols.map(symbol => ({
			...symbol, id: short(symbol.id), parent: short(symbol.parent), bases: shorten(symbol.bases), has: shorten(symbol.has),
		}))]));
	}

	dispose(): void {
		clearTimeout(this.timer);
		this.retryTimers.forEach(timer => clearTimeout(timer));
		this.changedFiles.dispose();
		this.disposables.forEach(disposable => disposable.dispose());
	}
}

/** A file among the symbols that have summaries. No symbol has an empty name. */
const fileId = (name: string) => `${name}#`;
/** Only for a test run: what happens to the map. */
function trace(...what: unknown[]): void {
	if (process.env.SYMBOL_MAP_TRACE) {
		fs.appendFileSync(process.env.SYMBOL_MAP_TRACE, `${new Date().toISOString().slice(11, 23)} ${what.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join(' ')}\n`);
	}
}

/** With the name: small files can have the same code but another purpose. */
const fileHash = (name: string, hash: string) => `${name}#${hash}`;

async function readText(uri: vscode.Uri): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

async function isFolder(uri: vscode.Uri): Promise<boolean> {
	return vscode.workspace.fs.stat(uri).then(({ type }) => !!(type & vscode.FileType.Directory), () => false);
}

async function exists(uri: vscode.Uri): Promise<boolean> {
	return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}
