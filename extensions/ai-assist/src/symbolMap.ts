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
import { languageOf, RawFile, sourceExtensions } from './symbolExtract';
import { Call, SymbolCalls } from './symbolCalls';
import { MapSymbol, SymbolModel } from './symbolModel';
import { findText, generatedMark, Made, mapFiles, promptText } from './symbolText';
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
/** How often the structure view hears how far the first reading is. */
const progressDelay = 200;
/** The parser takes memory; it goes when it has nothing to do for this long. */
const idleTime = 60_000;
/** Raise it when `RawFile` or what is found in a file changes. */
const cacheVersion = 2;
const skipped = /(?:^|\/)(?:node_modules|\.git|\.hg|\.svn|\.venv|__pycache__|\.nazar)\//;

const agentFolder = '.nazar';
const ignoreText = `# Written by AI Assist. What it can make again at any time is not committed.
# Other files in this folder, such as what you marked as important, are.
/symbols/
/.gitignore
`;

interface CachedFile {
	readonly version: string;
	readonly file: RawFile;
}

/** The part of `WorkspaceTools` that finds and names files. */
interface WorkspaceFiles {
	files(patterns: string[], max: number, token?: vscode.CancellationToken): Promise<vscode.Uri[]>;
	display(uri: vscode.Uri): string;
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

	/** Whether the user has written to the assistant: then the map is written to the project. */
	private isWritten = false;
	private writing: Promise<void> = Promise.resolve();
	private readonly written = new Map<string /* uri */, string>();
	private readonly made = new Map<string /* uri of the workspace folder */, Made>();
	/** Whether the structure view follows the map. */
	private isFollowed = false;

	constructor(private readonly context: vscode.ExtensionContext, private readonly workspace: WorkspaceFiles) { }

	/** The map for a message: whole or an overview. Undefined when there is no source code. */
	async forMessage(): Promise<string | undefined> {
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
		return isReady ? promptText(this.model.files, maxPromptLength)
			: isReady === false ? '<symbol_map>\nThe map of the classes and functions is still being made. find_symbols waits for it.\n</symbol_map>' : undefined;
	}

	async find(query: string, within: string | undefined): Promise<string> {
		await this.ready();
		return findText(this.model.files, query, within, maxAnswerLength);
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
		const cache = await this.readCache();
		await this.take(await this.list(), cache);
		await this.writeCache();
	}

	private async list(): Promise<vscode.Uri[]> {
		const found = await this.workspace.files([`**/*.{${sourceExtensions.join(',')}}`], maxFiles);
		return found.filter(uri => languageOf(uri.path) && !skipped.test(this.workspace.display(uri)));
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

	private async read(uri: vscode.Uri, name: string, known: CachedFile | undefined): Promise<RawFile | undefined> {
		const language = languageOf(uri.path)!;
		try {
			const answer = await this.parser.parse(uri.scheme === 'file'
				? { language, path: uri.fsPath, known: known?.version }
				: { language, text: new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) });
			if (answer.error) {
				throw new Error(answer.error);
			}
			const file = answer.unchanged ? known!.file : answer.file!;
			if (uri.scheme === 'file') {
				this.versions.set(name, { version: answer.unchanged ? known!.version : answer.version!, file });
			}
			return file;
		} catch (error) {
			// Deleted meanwhile, or not readable.
			console.warn(`[ai-assist] no symbols of ${name}: ${error instanceof Error ? error.message : String(error)}`);
			this.versions.delete(name);
			return undefined;
		}
	}

	private apply(changes: ReadonlyMap<string, RawFile | undefined>): void {
		const changed = this.model.update(changes);
		const told = this.isFollowed ? [...new Set([...changed, ...this.calls.update(this.model, changes.keys())])] : [];
		if (told.length) {
			const entries = told.map(name => this.entry(name));
			// Not there in an editor without the structure view.
			vscode.commands.executeCommand('_coreView.symbolMapChanged', entries).then(undefined, () => { });
		}
		for (const [name, file] of changes) {
			if (!file) {
				this.uris.delete(name);
				this.versions.delete(name);
			}
		}
		if (changed.length && this.isWritten) {
			this.write();
		}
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
			watcher.onDidCreate(changed),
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
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.listAgain()),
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

	private async writeFolder(folder: vscode.WorkspaceFolder): Promise<void> {
		const agent = vscode.Uri.joinPath(folder.uri, agentFolder);
		const symbols = vscode.Uri.joinPath(agent, 'symbols');
		const made = this.made.get(folder.uri.toString()) ?? new Map();
		this.made.set(folder.uri.toString(), made);
		const texts = mapFiles(this.filesOf(folder), made);
		if (!texts.size && ![...this.written.keys()].some(uri => uri.startsWith(`${symbols}/`))) {
			return;
		}
		// A link in the project could lead the files elsewhere.
		if (await protectedReason(vscode.Uri.joinPath(symbols, '_overview.md'))) {
			return;
		}
		const ignore = vscode.Uri.joinPath(agent, '.gitignore');
		if (!await exists(ignore)) {
			await vscode.workspace.fs.writeFile(ignore, new TextEncoder().encode(ignoreText));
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
			return this.model.files;
		}
		const prefix = `${folder.name}/`;
		const short = <T extends string | undefined>(id: T) => (id?.startsWith(prefix) ? id.slice(prefix.length) : id) as T;
		const shorten = <T extends { readonly target?: string }>(relations: readonly T[] | undefined) => relations?.map(relation => ({ ...relation, target: short(relation.target) }));
		return new Map([...this.model.files].filter(([name]) => name.startsWith(prefix)).map(([name, symbols]) => [short(name), symbols.map(symbol => ({
			...symbol, id: short(symbol.id), parent: short(symbol.parent), bases: shorten(symbol.bases), has: shorten(symbol.has),
		}))]));
	}

	dispose(): void {
		clearTimeout(this.timer);
		this.disposables.forEach(disposable => disposable.dispose());
	}
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

async function exists(uri: vscode.Uri): Promise<boolean> {
	return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}
