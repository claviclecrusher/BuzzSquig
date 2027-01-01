/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// What the files of a folder were before a command ran, and what it made of them. The program git compares them, with a
// repository of our own outside of the folder: this works without a repository of the user, and never touches theirs.

/** A file that is different. */
export interface FileChange {
	/** With its whole path. */
	readonly file: string;
	readonly kind: 'changed' | 'created' | 'deleted';
	/** Undefined when the file was not there, or its content is not text that can be reviewed. */
	readonly before: string | undefined;
	readonly after: string | undefined;
	/** Too large, or not text in UTF-8. */
	readonly isOpaque: boolean;
}

export interface Comparison {
	readonly changes: readonly FileChange[];
	/** Files that are now what a commit has that was not made since, such as after a pull or a switch of the branch. */
	readonly fromCommit: number;
}

/** One state of a folder and of the repositories in it, by their paths. */
export type FolderSnapshot = ReadonlyMap<string, RootSnapshot>;

interface RootSnapshot {
	readonly tree: string;
	/** What is too large to keep, by its relative path, with what tells that it changed. */
	readonly large: ReadonlyMap<string, string>;
	readonly head: string | undefined;
	readonly takenAt: number;
}

export const limits = {
	/** Files larger than this are only listed. */
	size: 1_000_000,
	/** Files that git does not know. With more of them every command would wait. */
	untracked: 20_000,
	repositories: 40,
	milliseconds: 20_000,
};

interface Difference {
	readonly file: string;
	readonly oldId: string | undefined;
	readonly newId: string | undefined;
	readonly isLink: boolean;
}

const emptyId = /^0+$/;
const ownFolder = '.nazar/';

function runGit(args: readonly string[], options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv; readonly input?: string | Buffer; readonly signal?: AbortSignal }): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const env: NodeJS.ProcessEnv = {};
		for (const [name, value] of Object.entries(process.env)) {
			if (!name.startsWith('GIT_')) {
				env[name] = value;
			}
		}
		// Started elsewhere: Windows would look for git in the folder first.
		const child = spawn('git', ['-C', options.cwd, ...args], { cwd: os.homedir(), env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env }, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
		const output: Buffer[] = [];
		let errors = '';
		child.stdout.on('data', chunk => output.push(chunk));
		child.stderr.setEncoding('utf8').on('data', chunk => errors += chunk);
		// It can end without reading all of it.
		child.stdin.on('error', () => undefined);
		child.on('error', reject);
		child.on('close', code => code === 0 ? resolve(Buffer.concat(output)) : reject(new Error(errors.trim() || `git ${args[0]} ended with ${code}`)));
		child.stdin.end(options.input);
	});
}

function parts(output: Buffer): string[] {
	return output.toString('utf8').split('\0').filter(part => part);
}

function textOf(content: Buffer | undefined): string | undefined {
	if (!content || content.length > limits.size || content.includes(0)) {
		return undefined;
	}
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
		// What Git LFS keeps in place of a file.
		return text.startsWith('version https://git-lfs.github.com/spec/') ? undefined : text;
	} catch {
		return undefined;
	}
}

function withLf(text: string): string {
	return text.replace(/\r\n/g, '\n');
}

async function forEachOf<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(64, items.length) }, async () => {
		while (next < items.length) {
			await run(items[next++]);
		}
	}));
}

/** A folder that is a repository of the user, or the opened one. */
class Root {

	private constructor(
		readonly folder: string,
		/** The one of the user. */
		private readonly hasRepository: boolean,
		private readonly env: NodeJS.ProcessEnv,
		private readonly submodules: readonly string[],
	) { }

	static async create(folder: string, gitDir: string, signal: AbortSignal): Promise<Root> {
		let workTree = folder;
		let own: { readonly index: string; readonly exclude: string; readonly objects: string } | undefined;
		try {
			const [top, index, exclude, objects] = (await runGit(['rev-parse', '--show-toplevel', '--git-path', 'index', '--git-path', 'info/exclude', '--git-path', 'objects'], { cwd: folder, signal })).toString('utf8').split('\n');
			// A folder that the repository around it leaves out is none of its business.
			const isIgnored = path.relative(top, folder) !== '' && await runGit(['check-ignore', '-q', '.'], { cwd: folder, signal }).then(() => true, () => false);
			if (!isIgnored) {
				workTree = path.resolve(top);
				own = { index: path.resolve(folder, index), exclude: path.resolve(folder, exclude), objects: path.resolve(folder, objects) };
			}
		} catch {
			signal.throwIfAborted();
			// Not in a repository.
		}
		await runGit(['init', '-q', '--bare', '--template=', gitDir], { cwd: path.dirname(gitDir), signal });
		// The bytes as they are, without the programs that a filter would start.
		for (const [name, value] of [['bare', 'false'], ['autocrlf', 'false'], ['safecrlf', 'false'], ['fsmonitor', 'false'], ['splitIndex', 'false'], ['untrackedCache', 'false'], ['longpaths', 'true']]) {
			await runGit(['config', '--file', path.join(gitDir, 'config'), `core.${name}`, value], { cwd: path.dirname(gitDir), signal });
		}
		await fs.promises.mkdir(path.join(gitDir, 'info'), { recursive: true });
		await fs.promises.writeFile(path.join(gitDir, 'info', 'attributes'), '* -text -eol -filter -ident -working-tree-encoding\n');
		const exclude = own && await fs.promises.readFile(own.exclude, 'utf8').catch(() => '');
		await fs.promises.writeFile(path.join(gitDir, 'info', 'exclude'), `${exclude ?? ''}\n${ownFolder}\n`);
		const env = { GIT_DIR: gitDir, GIT_WORK_TREE: workTree };
		if (own) {
			await fs.promises.mkdir(path.join(gitDir, 'objects', 'info'), { recursive: true });
			await fs.promises.writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${own.objects.replace(/\\/g, '/')}\n`);
			// With the times in it, what did not change since is not read again.
			const index = path.join(gitDir, 'index');
			try {
				const { atime, mtime } = await fs.promises.stat(own.index);
				await fs.promises.copyFile(own.index, index);
				await fs.promises.utimes(index, atime, mtime);
				await runGit(['ls-files', '--', '.gitignore'], { cwd: folder, env, signal });
			} catch {
				signal.throwIfAborted();
				// None yet, or in parts. Everything is read then.
				await fs.promises.rm(index, { force: true });
			}
		}
		const submodules = await runGit(['config', '--file', path.join(workTree, '.gitmodules'), '-z', '--get-regexp', '\\.path$'], { cwd: workTree, signal }).then(output => parts(output).map(entry => path.join(workTree, entry.slice(entry.indexOf('\n') + 1))), () => []);
		signal.throwIfAborted();
		return new Root(folder, !!own, env, submodules.filter(submodule => submodule.startsWith(folder + path.sep)));
	}

	private git(args: readonly string[], options: { readonly input?: string | Buffer; readonly signal?: AbortSignal } = {}): Promise<Buffer> {
		return runGit(args, { cwd: this.folder, env: this.env, ...options });
	}

	/** Returns the state and the repositories within this one. */
	async take(signal: AbortSignal): Promise<{ readonly snapshot: RootSnapshot; readonly nested: readonly string[] }> {
		const takenAt = Date.now();
		const head = this.hasRepository ? await runGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: this.folder, signal }).then(output => output.toString('utf8').trim(), () => undefined) : undefined;
		const known = new Set(parts(await this.git(['ls-files', '-m', '-z'], { signal })));
		const unknown = parts(await this.git(['ls-files', '-o', '--exclude-standard', '-z'], { signal }));
		if (unknown.length > limits.untracked) {
			throw new Error(`There are ${unknown.length} files that git neither has nor ignores.`);
		}
		const nested = [...this.submodules];
		const large = new Map<string, string>();
		const staged: string[] = [];
		await forEachOf([...known, ...unknown], async file => {
			const whole = path.join(this.folder, file);
			if (file.endsWith('/')) {
				nested.push(path.resolve(whole));
				return;
			}
			if (file.startsWith(ownFolder) || file.includes(`/${ownFolder}`)) {
				return;
			}
			try {
				const stat = await fs.promises.lstat(whole);
				if (stat.isFile() && stat.size > limits.size) {
					large.set(file, `${stat.size} ${stat.mtimeMs}`);
				} else if (stat.isFile()) {
					await fs.promises.access(whole, fs.constants.R_OK);
					staged.push(file);
				} else if (stat.isSymbolicLink()) {
					staged.push(file);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
					staged.push(file);
				}
			}
		});
		signal.throwIfAborted();
		if (staged.length) {
			await this.git(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: staged.join('\0') + '\0', signal });
		}
		const tree = (await this.git(['write-tree'], { signal })).toString('utf8').trim();
		const repositories = [];
		for (const folder of nested) {
			if (await fs.promises.stat(path.join(folder, '.git')).then(() => true, () => false)) {
				repositories.push(folder);
			}
		}
		return { snapshot: { tree, large, head, takenAt }, nested: repositories };
	}

	private async differences(before: string, after: string): Promise<Difference[]> {
		const fields = before === after ? [] : parts(await this.git(['diff-tree', '-r', '-z', '--no-renames', '--relative', before, after]));
		const found: Difference[] = [];
		for (let index = 0; index + 1 < fields.length; index += 2) {
			const [oldMode, newMode, oldId, newId] = fields[index].slice(1).split(' ');
			// A change of the mode alone is none of the text. Repositories within this one have their own state.
			if (oldId !== newId && oldMode !== '160000' && newMode !== '160000') {
				found.push({ file: fields[index + 1], oldId: emptyId.test(oldId) ? undefined : oldId, newId: emptyId.test(newId) ? undefined : newId, isLink: oldMode === '120000' || newMode === '120000' });
			}
		}
		return found;
	}

	/** Which of `files` are not what `commit` has. Its line breaks can be other ones than those of the files. */
	private async notIn(commit: string, tree: string, files: ReadonlySet<string>): Promise<Set<string>> {
		const different = (await this.differences(commit, tree)).filter(({ file }) => files.has(file));
		const contents = await this.read(different.flatMap(({ oldId, newId }) => [oldId, newId]));
		return new Set(different.filter(({ oldId, newId }) => {
			const [old, now] = [oldId, newId].map(id => id && textOf(contents.get(id)));
			return old === undefined || now === undefined || withLf(old) !== withLf(now);
		}).map(({ file }) => file));
	}

	async compare(before: RootSnapshot, after: RootSnapshot): Promise<Comparison> {
		let found = await this.differences(before.tree, after.tree);
		let fromCommit = 0;
		if (found.length && before.head && after.head && before.head !== after.head && !await this.isMadeSince(after.head, before.takenAt)) {
			// What was not committed before, or is not what the commit has, did not only come with it.
			const files = new Set(found.map(({ file }) => file));
			const [edited, different] = [await this.notIn(before.head, before.tree, files), await this.notIn(after.head, after.tree, files)];
			const rest = found.filter(({ file }) => edited.has(file) || different.has(file));
			fromCommit = found.length - rest.length;
			found = rest;
		}

		const contents = await this.read(found.flatMap(({ oldId, newId, isLink }) => isLink ? [] : [oldId, newId]));
		const changes = found.flatMap(({ file, oldId, newId, isLink }): FileChange[] => {
			const [old, now] = [oldId, newId].map(id => id && !isLink ? textOf(contents.get(id)) : undefined);
			const isSameText = old !== undefined && now !== undefined && withLf(old) === withLf(now);
			if (isSameText && this.hasRepository && now.includes('\r\n')) {
				// The file was written again. Until then the repository had it with other line breaks than the file.
				return [];
			}
			return [{
				file: path.join(this.folder, file), kind: !oldId ? 'created' : !newId ? 'deleted' : 'changed', before: old, after: now,
				isOpaque: isLink || isSameText || !!oldId && old === undefined || !!newId && now === undefined,
			}];
		});
		for (const [file, state] of before.large) {
			if (after.large.get(file) !== state && !found.some(other => other.file === file)) {
				const isThere = after.large.has(file) || await fs.promises.lstat(path.join(this.folder, file)).then(() => true, () => false);
				changes.push({ file: path.join(this.folder, file), kind: isThere ? 'changed' : 'deleted', before: undefined, after: undefined, isOpaque: true });
			}
		}
		const created = [...after.large.keys()].filter(file => !before.large.has(file) && !found.some(other => other.file === file));
		if (created.length) {
			const had = new Set(parts(await this.git(['ls-tree', '-r', '-z', '--name-only', before.tree])));
			for (const file of created) {
				changes.push({ file: path.join(this.folder, file), kind: had.has(file) ? 'changed' : 'created', before: undefined, after: undefined, isOpaque: true });
			}
		}
		return { changes, fromCommit };
	}

	private async isMadeSince(commit: string, time: number): Promise<boolean> {
		const madeAt = Number((await this.git(['show', '-s', '--format=%ct', commit])).toString('utf8').trim());
		return madeAt >= Math.floor(time / 1000);
	}

	/** The contents of `ids`, without those that are too large. */
	private async read(all: readonly (string | undefined)[]): Promise<Map<string, Buffer>> {
		const contents = new Map<string, Buffer>();
		const ids = new Set(all.filter(id => id !== undefined));
		if (!ids.size) {
			return contents;
		}
		const sizes = (await this.git(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: [...ids].join('\n') + '\n' })).toString('utf8').split('\n').map(line => line.split(' '));
		const small = sizes.filter(([, size]) => Number(size) <= limits.size).map(([id]) => id);
		const output = small.length ? await this.git(['cat-file', '--batch=%(objectname) %(objectsize)'], { input: small.join('\n') + '\n' }) : Buffer.alloc(0);
		for (let at = 0; at < output.length;) {
			const end = output.indexOf(10, at);
			const [id, size] = output.toString('utf8', at, end).split(' ');
			contents.set(id, output.subarray(end + 1, end + 1 + Number(size)));
			at = end + 1 + Number(size) + 1;
		}
		return contents;
	}
}

/** Takes and compares the states of a folder. */
export class FolderSnapshots {

	private home: Promise<string> | undefined;
	private readonly roots = new Map<string, Promise<Root>>();
	/** Only one at a time works with a repository. */
	private queue: Promise<unknown> = Promise.resolve();
	/** Why this folder cannot be followed. It is not tried again, since each try takes its time. */
	private problem: Error | undefined;

	constructor(private readonly folder: string) { }

	async dispose(): Promise<void> {
		const home = await this.home?.catch(() => undefined);
		if (home) {
			await fs.promises.rm(home, { recursive: true, force: true });
		}
	}

	private run<T>(task: () => Promise<T>): Promise<T> {
		const result = this.queue.then(task);
		this.queue = result.catch(() => undefined);
		return result;
	}

	take(): Promise<FolderSnapshot> {
		return this.run(async () => {
			if (this.problem) {
				throw this.problem;
			}
			const signal = AbortSignal.timeout(limits.milliseconds);
			try {
				// Only the user can read what mkdtemp makes.
				const home = await (this.home ??= fs.promises.mkdtemp(path.join(os.tmpdir(), 'nazar-changes-')));
				const taken = new Map<string, RootSnapshot>();
				const waiting = [this.folder];
				for (let folder = waiting.pop(); folder !== undefined; folder = waiting.pop()) {
					if (taken.has(folder)) {
						continue;
					}
					if (taken.size >= limits.repositories) {
						throw new Error(`There are more than ${limits.repositories} repositories in the folder.`);
					}
					let root = this.roots.get(folder);
					if (!root) {
						root = Root.create(folder, path.join(home, String(this.roots.size)), signal);
						this.roots.set(folder, root);
					}
					const { snapshot, nested } = await (await root).take(signal);
					taken.set(folder, snapshot);
					waiting.push(...nested);
				}
				return taken;
			} catch (error) {
				this.problem = signal.aborted ? new Error('Reading the files of the folder takes too long.') : error as Error;
				throw this.problem;
			}
		});
	}

	compare(before: FolderSnapshot, after: FolderSnapshot): Promise<Comparison> {
		return this.run(async () => {
			const changes: FileChange[] = [];
			let fromCommit = 0;
			const whole = (file: string, kind: FileChange['kind']): FileChange => ({ file, kind, before: undefined, after: undefined, isOpaque: true });
			changes.push(...[...before.keys()].filter(folder => !after.has(folder)).map(folder => whole(folder, 'deleted')));
			for (const [folder, now] of after) {
				const old = before.get(folder);
				if (!old) {
					// Such as by git clone.
					changes.push(whole(folder, 'created'));
				} else {
					const found = await (await this.roots.get(folder)!).compare(old, now);
					changes.push(...found.changes);
					fromCommit += found.fromCommit;
				}
			}
			return { changes, fromCommit };
		});
	}
}
