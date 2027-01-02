/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import { promises as fs, Stats } from 'fs';
import * as os from 'os';
import * as path from 'path';

// Merges what is on the remote into what is here, uncommitted edits included, without touching a file before the
// user decided about every conflict. All of it is done with trees of git: `git merge` would change the files at
// once, and `git merge-tree` needs a newer git than many servers have.

/** Runs git in the repository. Rejects when it ends with a code that is not in `codes` (default: only 0). */
export type RunGit = (args: readonly string[], options?: { readonly input?: string | Buffer; readonly env?: Record<string, string>; readonly codes?: readonly number[] }) => Promise<Buffer>;

/** Text that is the same whatever the user decides, or a place where both sides changed the same lines. */
export type MergePart =
	| { readonly text: string }
	| { readonly mine: string; readonly base: string | undefined; readonly remote: string };

/** A file that git cannot merge by itself. */
export interface MergeFile {
	readonly path: string;
	/** Undefined when only one of the two files as a whole can be taken. */
	readonly parts?: readonly MergePart[];
	/** Whether the file exists on each side. */
	readonly hasMine: boolean;
	readonly hasRemote: boolean;
}

/** A file that is merged without a question. */
export interface MergedFile {
	readonly path: string;
	readonly change: 'added' | 'modified' | 'deleted';
	/** Both sides changed it. */
	readonly isMixed: boolean;
	/** The blobs before and after. */
	readonly before?: string;
	readonly after?: string;
}

/** `remote`: nothing was merged yet. The others: git stopped in the middle and left conflicts in the files. */
export type MergeKind = 'remote' | 'merge' | 'stash' | 'rebase' | 'other';

export interface MergeSession {
	readonly id: string;
	readonly root: string;
	readonly kind: MergeKind;
	readonly branch: string;
	readonly upstream: string;
	/** Commits that only one side has. */
	readonly ahead: number;
	readonly behind: number;
	readonly hasUncommitted: boolean;
	readonly files: readonly MergeFile[];
	readonly merged: readonly MergedFile[];
}

/** What a file becomes: a text, or the file of one side, which can mean that it is deleted. */
export type MergeResult = { readonly path: string; readonly text: string } | { readonly path: string; readonly side: 'mine' | 'remote' };

export interface MergeOutcome {
	readonly commit?: string;
	/** Files whose uncommitted edits are in the merge commit, because they cannot be told apart from it. */
	readonly included: readonly string[];
	/** Why the merge commit was not made although all files are merged. */
	readonly commitError?: string;
}

/** The files or the branch are not what they were when they were compared. */
export class MergeChangedError extends Error { }

interface Blob {
	readonly mode: string;
	readonly oid: string;
}

interface Entry {
	readonly path: string;
	/** Other paths of the same file, which go away. */
	readonly removes: readonly string[];
	readonly mine?: Blob;
	readonly remote?: Blob;
	/** The result when there is no question, with `undefined` for a deleted file. */
	readonly merged?: { readonly blob: Blob | undefined; readonly isMixed: boolean };
	readonly parts?: readonly MergePart[];
	/** The mode of a file that is merged from `parts`. */
	readonly mode?: string;
}

interface Change {
	readonly status: string;
	readonly before: Blob | undefined;
	readonly after: Blob | undefined;
	readonly from: string;
	readonly to: string;
}

interface State {
	readonly session: MergeSession;
	readonly entries: readonly Entry[];
	readonly head: string;
	readonly theirs: string;
	readonly base: string;
	readonly withRenames: boolean;
	/** The files here with uncommitted edits, as a tree. */
	readonly mine: string;
	/** What the merge would give now, with markers in the conflicts. For the AI to look around in. */
	readonly preview: string;
}

/** A file as it was on disk, without an object when there was none. */
interface RawFile {
	readonly path: string;
	readonly oid?: string;
	readonly isLink?: boolean;
	readonly permissions?: number;
}

interface Undo {
	readonly before: string;
	readonly after: string;
	/** What the files were and became, as trees. */
	readonly mine: string;
	readonly result: string;
	readonly paths: readonly string[];
	/** The entries that the index had for `paths`. */
	readonly index: string;
	/** Files as they were in the middle of a merge, where markers are in them, as blobs of their bytes, or of the target of a link. */
	readonly raw?: readonly RawFile[];
	/** Files with which git remembers the merge. */
	readonly mergeState?: readonly { readonly name: string; readonly text: string }[];
}

/** What git takes for no object: as long as the other names, which are longer in a repository with SHA-256. */
const nullOid = (like: string) => '0'.repeat(like.length);
const maxTextSize = 5_000_000;
/** Largest untracked file that the AI can look at. */
const maxUntrackedSize = 500_000;
const maxUntrackedFiles = 2000;
const markerSize = 43;
const mergeStateFiles = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'];
const isSame = (a: Blob | undefined, b: Blob | undefined) => a?.oid === b?.oid && a?.mode === b?.mode;
/** Whether it has a text of its own, and not one for each side or that of a side. */
const isText = <T extends object>(value: T): value is Extract<T, { readonly text: string }> => (value as { readonly text?: string }).text !== undefined;
const isRegular = (blob: Blob) => blob.mode.startsWith('100');
const splitZero = (output: Buffer) => output.toString('utf8').split('\0').filter(part => part);
const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** Whether it cannot be merged line by line. */
function isBinary(content: Buffer): boolean {
	return content.length > maxTextSize || content.includes(0) || content.subarray(0, 40).toString('latin1').startsWith('version https://git-lfs');
}

function textOf(content: Buffer): string | undefined {
	if (isBinary(content)) {
		return undefined;
	}
	const text = content.toString('utf8');
	return Buffer.from(text, 'utf8').equals(content) ? text : undefined;
}

/** Splits text with conflict markers. Undefined when the markers do not fit together. */
export function parseConflicts(text: string, size: number): MergePart[] | undefined {
	const parts: MergePart[] = [];
	const marker = (line: string, character: string) => line.startsWith(character.repeat(size)) && /^(\s|$)/.test(line.slice(size));
	let plain: string[] = [];
	let conflict: { mine: string[]; base?: string[]; remote?: string[] } | undefined;
	const addPlain = () => {
		if (plain.length) {
			parts.push({ text: plain.join('') });
			plain = [];
		}
	};
	for (const line of linesOf(text)) {
		if (!conflict) {
			if (marker(line, '<')) {
				conflict = { mine: [] };
			} else {
				plain.push(line);
			}
		} else if (marker(line, '<')) {
			return undefined;
		} else if (marker(line, '|') && !conflict.base && !conflict.remote) {
			conflict.base = [];
		} else if (marker(line, '=')) {
			if (conflict.remote) {
				// Nothing tells which of them, like one below a title, is part of the text.
				return undefined;
			}
			conflict.remote = [];
		} else if (marker(line, '>')) {
			const { mine, base, remote } = conflict;
			if (!remote) {
				return undefined;
			}
			// What both sides have in common at the edges is no question.
			let start = 0;
			while (start < mine.length && start < remote.length && mine[start] === remote[start]) {
				start++;
			}
			let end = 0;
			while (end < mine.length - start && end < remote.length - start && mine[mine.length - 1 - end] === remote[remote.length - 1 - end]) {
				end++;
			}
			plain.push(...mine.slice(0, start));
			if (start + end < mine.length || start + end < remote.length) {
				addPlain();
				parts.push({ mine: mine.slice(start, mine.length - end).join(''), base: base?.join(''), remote: remote.slice(start, remote.length - end).join('') });
			}
			plain.push(...mine.slice(mine.length - end));
			conflict = undefined;
		} else {
			(conflict.remote ?? conflict.base ?? conflict.mine).push(line);
		}
	}
	addPlain();
	return conflict ? undefined : parts;
}

function swapSides(parts: readonly MergePart[]): MergePart[] {
	return parts.map(part => isText(part) ? part : { mine: part.remote, base: part.base, remote: part.mine });
}

async function inParallel<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	const queue = items.entries();
	await Promise.all(Array.from({ length: 8 }, async () => {
		for (const [index, item] of queue) {
			results[index] = await run(item);
		}
	}));
	return results;
}

export class RemoteMerge {

	private state: State | undefined;

	/** `gitDir` is the folder with the index and HEAD of this working tree. */
	constructor(private readonly root: string, private readonly gitDir: string, private readonly git: RunGit) { }

	get session(): MergeSession | undefined {
		return this.state?.session;
	}

	/** The files that the remote has different from the branch here. */
	static async incomingFiles(git: RunGit, head: string, upstream: string): Promise<ReadonlySet<string>> {
		return new Set(splitZero(await git(['diff', '--name-only', '--no-renames', '-z', head, upstream])));
	}

	/** Compares both sides. Undefined when there is nothing to merge. The remote has to be fetched before. */
	async start(): Promise<MergeSession | undefined> {
		this.state = undefined;
		const unmerged = splitZero(await this.git(['ls-files', '-u', '-z']));
		const head = await this.commit('HEAD');
		const branch = (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'])).toString().trim();
		this.state = unmerged.length ? await this.startWithin(unmerged, head, branch) : await this.startRemote(head, branch);
		return this.state?.session;
	}

	stop(): void {
		this.state = undefined;
	}

	// --- comparing

	private async startRemote(head: string, branch: string): Promise<State | undefined> {
		const theirs = await this.commit('@{upstream}');
		const upstream = (await this.git(['rev-parse', '--abbrev-ref', '@{upstream}'])).toString().trim();
		const [ahead, behind] = (await this.git(['rev-list', '--left-right', '--count', `${head}...${theirs}`])).toString().trim().split(/\s+/).map(Number);
		if (!behind) {
			return undefined;
		}
		const base = (await this.git(['merge-base', head, theirs], { codes: [0, 1] })).toString().trim();
		if (!base) {
			throw new Error('The branches have no commit in common.');
		}
		const mine = await this.treeOfFiles(await this.changedIn(base, theirs));
		const renamed = await this.mergeTrees(base, mine, theirs, true);
		const entries = renamed ?? (await this.mergeTrees(base, mine, theirs, false))!;
		await this.checkPlaces(new Map(entries.flatMap(({ path: file, removes, merged }): [string, Blob | undefined][] =>
			[...removes.map((other): [string, undefined] => [other, undefined]), ...(merged ? [[file, merged.blob] satisfies [string, Blob | undefined]] : [])])));
		const preview = await this.previewOf(mine, entries);
		return {
			session: {
				id: crypto.randomUUID(), root: this.root, kind: 'remote', branch, upstream, ahead, behind,
				hasUncommitted: mine !== await this.tree(head),
				...describe(entries),
			},
			entries, head, theirs, base, withRenames: !!renamed, mine, preview,
		};
	}

	/** Git stopped in the middle: what is in the files now counts, since the user can have solved a part already. */
	private async startWithin(unmerged: readonly string[], head: string, branch: string): Promise<State> {
		const exists = async (name: string) => !!await fs.stat(path.join(this.gitDir, name)).catch(() => undefined);
		const kind: MergeKind = await exists('MERGE_HEAD') ? 'merge'
			: await exists('rebase-merge') || await exists('rebase-apply') ? 'rebase'
				: await exists('CHERRY_PICK_HEAD') || await exists('REVERT_HEAD') ? 'other' : 'stash';
		// Git puts the own commits and the stash on top of the other side.
		const isSwapped = kind === 'rebase' || kind === 'stash';
		const stages = new Map<string, (Blob | undefined)[]>();
		for (const line of unmerged) {
			const { mode, oid, stage, file } = /^(?<mode>\d+) (?<oid>\w+) (?<stage>\d)\t(?<file>[^]+)$/.exec(line)!.groups!;
			const blobs = stages.get(file) ?? [];
			blobs[Number(stage)] = { mode, oid };
			stages.set(file, blobs);
		}
		const markerSizes = await this.markerSizes([...stages.keys()]);
		const kinds = await this.attributes('merge', [...stages.keys()]);
		const entries = await inParallel([...stages], async ([file, blobs]): Promise<Entry> => {
			const [mine, remote] = isSwapped ? [blobs[3], blobs[2]] : [blobs[2], blobs[3]];
			const entry: Entry = { path: file, removes: [], mine, remote };
			if (!mine || !remote || !isRegular(mine) || !isRegular(remote) || (await Promise.all([mine, remote].map(async ({ oid }) => textOf(await this.blob(oid))))).includes(undefined)) {
				return entry;
			}
			const text = await fs.readFile(path.join(this.root, file)).then(textOf, () => undefined);
			if (['unset', 'binary'].includes(kinds.get(file)!) && text === textOf(await this.blob(blobs[2]!.oid))) {
				// Git writes no markers into such a file, so that it looks as if it was solved.
				return entry;
			}
			const parts = text === undefined ? undefined : parseConflicts(text, markerSizes.get(file) ?? 7);
			return parts ? { ...entry, parts: isSwapped ? swapSides(parts) : parts, mode: mine.mode } : entry;
		});
		const theirs = kind === 'merge' ? await this.commit('MERGE_HEAD') : head;
		const mine = await this.treeOfFiles([]);
		const base = (await this.git(['merge-base', head, theirs], { codes: [0, 1] })).toString().trim() || head;
		const [ahead, behind] = (await this.git(['rev-list', '--left-right', '--count', `${head}...${theirs}`])).toString().trim().split(/\s+/).map(Number);
		const upstream = kind === 'merge' ? (await this.git(['name-rev', '--name-only', '--always', theirs])).toString().trim().replace(/^remotes\//, '') : '';
		return {
			session: { id: crypto.randomUUID(), root: this.root, kind, branch, upstream, ahead, behind, hasUncommitted: false, ...describe(entries) },
			entries, head, theirs, base, withRenames: false, mine, preview: await this.previewOf(mine, []),
		};
	}

	/** How long the conflict markers are that git wrote into the files for which the attributes say that. */
	private async markerSizes(files: readonly string[]): Promise<ReadonlyMap<string, number>> {
		return new Map([...await this.attributes('conflict-marker-size', files)].map(([file, value]): [string, number] => [file, parseInt(value, 10)]).filter(([, size]) => size > 0));
	}

	/** What `.gitattributes` says about the files for the attribute `name`. */
	private async attributes(name: string, files: readonly string[]): Promise<ReadonlyMap<string, string>> {
		const fields = (await this.git(['check-attr', '-z', '--stdin', name], { input: files.map(file => `${file}\0`).join('') })).toString('utf8').split('\0');
		return new Map(files.map((file, index) => [file, fields[3 * index + 2]]));
	}

	/**
	 * Merges the files that `theirs` changed since `base` into the tree `mine`. Undefined when renames lead
	 * two files to the same path, which cannot happen without `withRenames`.
	 */
	private async mergeTrees(base: string, mine: string, theirs: string, withRenames: boolean): Promise<Entry[] | undefined> {
		const [ours, incoming] = await Promise.all([this.changes(base, mine, withRenames), this.changes(base, theirs, withRenames)]);
		const byOrigin = new Map(ours.filter(({ before }) => before).map(change => [change.from, change]));
		const byPath = new Map(ours.filter(({ after }) => after).map(change => [change.to, change]));
		if (incoming.some(({ before, after, from, to }) => before && after && from !== to && byPath.has(to) && byOrigin.has(from) && byOrigin.get(from) !== byPath.get(to))) {
			return undefined;
		}
		const kinds = await this.attributes('merge', incoming.map(({ to }) => to));
		const drivers = new Set(splitZero(await this.git(['config', '-z', '--name-only', '--get-regexp', '^merge\\..*\\.driver$'], { codes: [0, 1] })).map(name => name.slice('merge.'.length, -'.driver'.length)));
		/** Whether lines of both sides together would break it, such as a file that a program writes, or git has a command of its own for it. */
		const isWhole = (file: string) => ['unset', 'binary'].includes(kinds.get(file)!) || drivers.has(kinds.get(file)!);
		const entries = (await inParallel(incoming, async ({ before, after, from, to }): Promise<Entry | undefined> => {
			const own = before ? byOrigin.get(from) : byPath.get(to);
			if (!own) {
				// It is at its old place here, or, when it is new there, not here at all.
				const inTheWay = after && to !== from ? byPath.get(to) : undefined;
				return inTheWay
					? this.mergeFile(to, from !== to && before ? [from] : [], undefined, inTheWay.after!, after!, isWhole(to), kinds.get(to) === 'union')
					: { path: to, removes: from !== to && before ? [from] : [], mine: before, remote: after, merged: { blob: after, isMixed: false } };
			}
			if (isSame(own.after, after) && (!after || own.to === to)) {
				return undefined;
			}
			if (!own.after || !after) {
				// Deleted on one side and changed on the other.
				return own.after
					? { path: own.to, removes: [], mine: own.after }
					: { path: to, removes: [], remote: after };
			}
			const target = own.to !== from ? own.to : to;
			return this.mergeFile(target, [from, own.to, to].filter(file => file !== target && (file !== to || own.to !== to)), before, own.after, after, isWhole(to), kinds.get(to) === 'union');
		})).filter(entry => !!entry);
		const paths = entries.flatMap(({ path: file, removes }) => [file, ...removes]);
		return withRenames && new Set(paths).size < paths.length ? undefined : entries;
	}

	private async mergeFile(file: string, removes: readonly string[], base: Blob | undefined, mine: Blob, remote: Blob, isWhole: boolean, isUnion: boolean): Promise<Entry> {
		const entry = { path: file, removes: [...new Set(removes)], mine, remote };
		const mode = base && mine.mode === base.mode ? remote.mode : mine.mode;
		if (mine.oid === remote.oid) {
			return { ...entry, merged: { blob: { mode, oid: mine.oid }, isMixed: true } };
		}
		if (!isRegular(mine) || !isRegular(remote) || base && !isRegular(base)) {
			return entry;
		}
		if (base && (base.oid === mine.oid || base.oid === remote.oid)) {
			return { ...entry, merged: { blob: { mode, oid: base.oid === mine.oid ? remote.oid : mine.oid }, isMixed: true } };
		}
		const contents = await Promise.all([mine, base, remote].map(async blob => blob ? this.blob(blob.oid) : Buffer.alloc(0)));
		if (isWhole || contents.some(isBinary)) {
			return entry;
		}
		const { parts, oid } = await this.mergeTexts(contents, isUnion);
		return oid ? { ...entry, merged: { blob: { mode, oid }, isMixed: true } } : parts ? { ...entry, parts, mode } : entry;
	}

	/** Merges `[mine, base, remote]`. Gives the blob when that is possible, or with `isUnion` takes the lines of both sides where it is not, else the parts if the text can be shown. */
	private async mergeTexts(contents: readonly Buffer[], isUnion: boolean): Promise<{ readonly oid?: string; readonly parts?: MergePart[] }> {
		// Other encodings, such as EUC-KR, can be merged but not shown.
		const encoding = contents.some(content => textOf(content) === undefined) ? 'latin1' : 'utf8';
		const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'nazar-merge-'));
		try {
			const files = ['mine', 'base', 'remote'].map(name => path.join(folder, name));
			await Promise.all(files.map((file, index) => fs.writeFile(file, contents[index], { mode: 0o600 })));
			// The exit code is the number of conflicts, at most 127.
			const merged = (await this.git(['merge-file', '-p', isUnion ? '--union' : '--diff3', `--marker-size=${markerSize}`, ...files], { codes: Array.from({ length: 128 }, (_, code) => code) })).toString(encoding);
			const parts = parseConflicts(merged, markerSize);
			if (parts?.every(part => isText(part))) {
				return { oid: await this.write(Buffer.from(parts.map(part => isText(part) ? part.text : '').join(''), encoding)) };
			}
			return encoding === 'utf8' ? { parts } : {};
		} finally {
			await fs.rm(folder, { recursive: true, force: true });
		}
	}

	// --- what the AI and the view ask for

	/** What each side changed since they parted, as patches. */
	async diffs(): Promise<{ readonly mine: string; readonly remote: string }> {
		const { session, base, head, mine, theirs, entries } = this.current();
		if (session.kind === 'remote' || session.kind === 'merge') {
			const [own, other] = await Promise.all([session.kind === 'remote' ? mine : head, theirs].map(tree => this.git(['-c', 'core.quotePath=false', 'diff', '-M', '--no-color', '--no-ext-diff', '--no-textconv', base, tree])));
			return { mine: own.toString('utf8'), remote: other.toString('utf8') };
		}
		const against = async (stage: 2 | 3) => (await inParallel(entries.filter(({ mine, remote }) => mine && remote), ({ path: file }) =>
			this.git(['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', `:1:${file}`, `:${stage}:${file}`], { codes: [0, 1, 128] }))).join('\n');
		const [second, third] = await Promise.all([against(2), against(3)]);
		return session.kind === 'other' ? { mine: second, remote: third } : { mine: third, remote: second };
	}

	/** The text of a file in the merged project, with markers where it has conflicts. */
	async previewText(file: string): Promise<string | undefined> {
		const output = await this.git(['cat-file', 'blob', `${this.current().preview}:${file}`], { codes: [0, 128] });
		return output.length || await this.has(file) ? textOf(output) : undefined;
	}

	private async has(file: string): Promise<boolean> {
		return (await this.git(['ls-tree', '-z', '--name-only', this.current().preview, '--', `:(literal)${file}`], { codes: [0, 128] })).length > 0;
	}

	async previewFiles(): Promise<string[]> {
		return splitZero(await this.git(['ls-tree', '-r', '-z', '--name-only', this.current().preview]));
	}

	/** The lines of the merged project that have `query`, as path:line:text. */
	async previewSearch(query: string, isRegex: boolean, isCaseSensitive: boolean): Promise<string> {
		const { preview } = this.current();
		const search = (kind: string) => this.git(['-c', 'core.quotePath=false', 'grep', '-n', '-I', '--no-color', ...(isCaseSensitive ? [] : ['-i']), kind, '-e', query, preview], { codes: [0, 1] });
		// Only the expressions of Perl know `\d`, which the others take for a d. Some git are made without them.
		const output = isRegex ? await search('-P').catch(() => search('-E')) : await search('-F');
		return output.toString('utf8').split('\n').map(line => line.startsWith(`${preview}:`) ? line.slice(preview.length + 1) : line).join('\n').trim();
	}


	async blobText(oid: string): Promise<string | undefined> {
		if (!/^[0-9a-f]{40,64}$/.test(oid)) {
			return undefined;
		}
		return textOf(await this.blob(oid));
	}

	// --- merging

	/** Merges with what the user decided: one result for each file of the session, and for others that change as well. */
	async apply(id: string, results: readonly MergeResult[]): Promise<MergeOutcome> {
		const state = this.current();
		if (state.session.id !== id) {
			throw new MergeChangedError();
		}
		const byPath = new Map(results.map(result => [result.path, result]));
		const missing = state.entries.find(entry => !entry.merged && !byPath.has(entry.path));
		if (missing) {
			throw new Error(`There is no decision about ${missing.path}.`);
		}
		const outcome = state.session.kind === 'remote' ? await this.applyRemote(state, byPath) : await this.applyWithin(state, byPath);
		this.state = undefined;
		return outcome;
	}

	private async applyRemote(state: State, results: ReadonlyMap<string, MergeResult>): Promise<MergeOutcome> {
		const { entries, head, theirs, base, session, preview } = state;
		const changed = await this.changedIn(base, theirs);
		if (await this.commit('HEAD') !== head || await this.treeOfFiles(changed) !== state.mine) {
			throw new MergeChangedError();
		}
		// Files that are not in git yet count only when something in them changes.
		const tracked = new Set(splitZero(await this.git(['ls-tree', '-r', '-z', '--name-only', state.mine])));
		const untracked = [...results.keys()].filter(file => !tracked.has(file) && !entries.some(entry => entry.path === file));
		const mine = untracked.length ? await this.treeOfFiles([...changed, ...untracked]) : state.mine;
		for (const file of untracked) {
			if (!isSame(await this.blobAt(mine, file), await this.blobAt(preview, file))) {
				throw new MergeChangedError();
			}
		}
		const updates = new Map<string, Blob | undefined>();
		for (const entry of entries) {
			entry.removes.forEach(file => updates.set(file, undefined));
		}
		for (const entry of entries) {
			updates.set(entry.path, entry.merged ? entry.merged.blob : await this.resultOf(entry, results.get(entry.path)!));
		}
		for (const result of results.values()) {
			if (isText(result) && !entries.some(entry => entry.path === result.path && !entry.merged)) {
				const before = updates.has(result.path) ? updates.get(result.path) : await this.blobAt(mine, result.path);
				if (!before) {
					throw new MergeChangedError();
				}
				updates.set(result.path, { mode: before.mode, oid: await this.write(await this.withLineEnds(result.text, before)) });
			}
		}
		await this.checkPlaces(updates);
		const result = await this.changedTree(mine, updates);

		const included: string[] = [];
		let commit = theirs;
		if (session.ahead) {
			const tree = mine === await this.tree(head) ? result : await this.committedTree({ ...state, mine }, result, results, included);
			const config = (await this.git(['config', '--type=bool', '--get', 'commit.gpgSign'], { codes: [0, 1] })).toString().trim();
			commit = (await this.git(['commit-tree', ...(config === 'true' ? ['-S'] : []), '-p', head, '-p', theirs, '-m', `Merge remote-tracking branch '${session.upstream}' into ${session.branch}`, tree])).toString().trim();
		}

		// From here on the repository changes.
		const fileChanges = await this.changes(mine, result, false);
		await this.checkPlaces(new Map(fileChanges.map(({ to, after }) => [to, after])), fileChanges.filter(({ before }) => !before).map(({ to }) => to));
		const paths = [...new Set([...fileChanges, ...await this.changes(head, commit, false)].map(({ to }) => to))];
		const undo: Undo = { before: head, after: commit, mine, result, paths, index: await this.indexEntries(paths) };
		await this.saveUndo(undo);
		try {
			await this.setIndex(paths, await this.entriesOf(commit, paths));
			await this.checkout(result, fileChanges);
			await this.git(['update-ref', '-m', `merge ${session.upstream}`, 'HEAD', commit, head]);
		} catch (error) {
			const isBack = await this.changes(result, mine, false).then(changes => this.checkout(mine, changes)).then(() => true, () => false);
			await this.setIndex(paths, undo.index).catch(() => undefined);
			await this.dropUndo();
			throw isBack ? error : notPutBack(error, mine);
		}
		await this.git(['update-ref', 'ORIG_HEAD', head]).catch(() => undefined);
		await this.refreshIndex();
		return { commit: session.ahead ? commit : undefined, included };
	}

	/** What goes into the merge commit when there are uncommitted edits, which stay out of it. */
	private async committedTree({ head, theirs, base, mine, withRenames }: State, result: string, results: ReadonlyMap<string, MergeResult>, included: string[]): Promise<string> {
		const updates = new Map<string, Blob | undefined>();
		const entries = withRenames && await this.mergeTrees(base, head, theirs, true) || (await this.mergeTrees(base, head, theirs, false))!;
		entries.forEach(({ removes }) => removes.forEach(file => updates.set(file, undefined)));
		for (const entry of entries) {
			if (entry.merged) {
				updates.set(entry.path, entry.merged.blob);
				if (!results.has(entry.path)) {
					continue;
				}
			}
			const [merged, edited] = await Promise.all([this.blobAt(result, entry.path), this.blobAt(mine, entry.path)]);
			if (isSame(edited, entry.mine)) {
				updates.set(entry.path, merged);
				continue;
			}
			// Takes the uncommitted edits out of the result again.
			const clean = merged && edited && entry.mine && await this.withoutEdits(merged, edited, entry.mine);
			if (clean) {
				updates.set(entry.path, clean);
			} else if (!entry.merged) {
				updates.set(entry.path, merged ?? entry.remote);
				included.push(entry.path);
			}
		}
		// What the AI found in files that the remote did not change.
		for (const result_ of results.values()) {
			if (isText(result_) && !entries.some(entry => entry.path === result_.path)) {
				const [merged, edited, committed] = await Promise.all([result, mine, head].map(tree => this.blobAt(tree, result_.path)));
				const clean = merged && committed && (isSame(edited, committed) ? merged : edited && await this.withoutEdits(merged, edited, committed));
				if (clean) {
					updates.set(result_.path, clean);
				}
			}
		}
		return this.changedTree(head, updates);
	}

	private async withoutEdits(merged: Blob, edited: Blob, committed: Blob): Promise<Blob | undefined> {
		if (![merged, edited, committed].every(isRegular)) {
			return undefined;
		}
		const contents = await Promise.all([merged, edited, committed].map(({ oid }) => this.blob(oid)));
		const { oid } = contents.some(isBinary) ? {} : await this.mergeTexts(contents, false);
		return oid ? { mode: committed.mode, oid } : undefined;
	}

	private async applyWithin(state: State, results: ReadonlyMap<string, MergeResult>): Promise<MergeOutcome> {
		const { entries, head, mine, session } = state;
		if (await this.commit('HEAD') !== head || await this.treeOfFiles([]) !== mine) {
			throw new MergeChangedError();
		}
		const paths = [...new Set([...entries.map(entry => entry.path), ...results.keys()])];
		const contents = await inParallel(paths, async file => {
			const result = results.get(file);
			const before = await fs.readFile(path.join(this.root, file)).catch(() => undefined);
			if (!result || isText(result)) {
				return { file, before, after: result ? Buffer.from(toLineEnds(result.text, before?.toString('utf8') ?? '')) : before };
			}
			const blob = entries.find(entry => entry.path === file)?.[result.side];
			return { file, before, blob, isSide: true };
		});
		const raw = await inParallel(contents, async ({ file, before }) => {
			const stat = await fs.lstat(path.join(this.root, file)).catch(() => undefined);
			if (stat?.isSymbolicLink()) {
				return { path: file, oid: await this.write(await fs.readlink(path.join(this.root, file))), isLink: true };
			}
			return { path: file, oid: before && await this.write(before), permissions: stat && stat.mode & 0o777 };
		});
		const mergeState = session.kind !== 'merge' ? [] : (await Promise.all(mergeStateFiles.map(async name => ({ name, text: await fs.readFile(path.join(this.gitDir, name), 'utf8').catch(() => undefined) }))))
			.flatMap(({ name, text }) => text === undefined ? [] : [{ name, text }]);
		const index = await this.indexEntries(paths);
		const saveUndo = async () => this.saveUndo({ before: head, after: await this.commit('HEAD'), mine, result: await this.treeOfFiles(paths), paths, index, raw, mergeState });
		await saveUndo();
		// Of the other files only those without uncommitted edits go into the commit.
		const added = (await inParallel(paths, async file => entries.some(entry => entry.path === file)
			|| index.includes(`\t${file}\0`) && (await this.git(['diff', '--name-only', '--', `:(literal)${file}`])).length === 0 ? [`:(literal)${file}`] : [])).flat();
		const changed = new Set<string>();
		try {
			for (const content of contents) {
				const file = path.join(this.root, content.file);
				if (!content.isSide) {
					if (content.after && !content.before?.equals(content.after)) {
						changed.add(content.file);
						await fs.writeFile(file, content.after);
					}
					continue;
				}
				changed.add(content.file);
				if (content.blob) {
					await this.setIndex([content.file], `${content.blob.mode} ${content.blob.oid} 0\t${content.file}\0`);
					await this.git(['checkout-index', '-f', '-z', '--stdin'], { input: `${content.file}\0` });
				} else {
					await fs.rm(file, { force: true });
				}
			}
			await this.git(['add', '-A', '--', ...added]);
			if (session.kind === 'stash') {
				// The edits were not committed before either.
				await this.git(['reset', '-q', '--', ...added], { codes: [0, 1] });
			}
		} catch (error) {
			// Most often the disk is full, and a file can be cut off. What is larger now makes room for the others.
			let left: readonly RawFile[] = raw.filter(({ path: file }) => changed.has(file));
			for (let round = 0; round < 2 && left.length; round++) {
				left = (await inParallel(left, file => this.putBack(file).then(() => [], () => [file]))).flat();
			}
			await this.setIndex(paths, index).catch(() => undefined);
			await this.dropUndo();
			throw left.length ? notPutBack(error, mine) : error;
		}
		let commitError: string | undefined;
		if (session.kind === 'merge') {
			await this.git(['commit', '--no-edit', '-q'], { env: { GIT_EDITOR: 'true' } }).catch(error => commitError = error.stderr || error.message);
		}
		// The files are merged, also if there is no room left to remember how to undo it.
		await saveUndo().catch(() => this.dropUndo());
		const after = await this.commit('HEAD');
		return { commit: after === head ? undefined : after, included: [], commitError };
	}

	private async resultOf(entry: Entry, result: MergeResult): Promise<Blob | undefined> {
		if (!isText(result)) {
			return entry[result.side];
		}
		const before = entry.mine ?? entry.remote!;
		return { mode: entry.mode ?? before.mode, oid: await this.write(await this.withLineEnds(result.text, before)) };
	}

	private async withLineEnds(text: string, like: Blob): Promise<string> {
		return toLineEnds(text, (await this.blob(like.oid)).toString('utf8'));
	}

	/**
	 * Has git go on with a rebase, after the conflicts of one commit are merged. `conflicts`: another commit has some, too.
	 * `stopped`: git waits for something else, as where the user wanted to edit a commit.
	 */
	async continueRebase(): Promise<'finished' | 'conflicts' | 'stopped'> {
		let problem: unknown;
		const before = await this.commit('HEAD');
		await this.git(['rebase', '--continue'], { env: { GIT_EDITOR: 'true' } }).catch(error => problem = error);
		if (await this.commit('HEAD') !== before) {
			await this.dropUndo();
		}
		if ((await this.git(['ls-files', '-u', '-z'])).length) {
			return 'conflicts';
		}
		const isGoingOn = (await Promise.all(['rebase-merge', 'rebase-apply'].map(name => fs.stat(path.join(this.gitDir, name)).then(() => true, () => false)))).includes(true);
		if (isGoingOn && problem) {
			throw problem;
		}
		return isGoingOn ? 'stopped' : 'finished';
	}

	// --- going back

	private get undoFile(): string {
		return path.join(this.gitDir, 'nazar-merge-undo.json');
	}

	private async saveUndo(undo: Undo): Promise<void> {
		await fs.writeFile(this.undoFile, JSON.stringify(undo), { mode: 0o600 });
	}

	private async dropUndo(): Promise<void> {
		await fs.rm(this.undoFile, { force: true });
	}

	private async readUndo(): Promise<Undo | undefined> {
		try {
			return JSON.parse(await fs.readFile(this.undoFile, 'utf8'));
		} catch {
			return undefined;
		}
	}

	private async putBack({ path: relative, oid, isLink, permissions }: RawFile): Promise<void> {
		const file = path.join(this.root, relative);
		// What is written to a link goes into the file to which it leads.
		if (!oid || isLink || await fs.lstat(file).then(stat => stat.isSymbolicLink(), () => false)) {
			await fs.rm(file, { force: true });
		}
		if (!oid) {
			return;
		}
		await fs.mkdir(path.dirname(file), { recursive: true });
		if (isLink) {
			await fs.symlink((await this.blob(oid)).toString('utf8'), file);
			return;
		}
		await fs.writeFile(file, await this.blob(oid));
		if (permissions !== undefined) {
			await fs.chmod(file, permissions);
		}
	}

	/** Makes the branch and the files what they were before the last merge. Later edits in other files stay. */
	async undo(): Promise<void> {
		const undo = await this.readUndo();
		if (!undo || await this.commit('HEAD') !== undo.after) {
			throw new MergeChangedError();
		}
		const paths = new Set(undo.paths);
		const now = await this.treeOfFiles(undo.paths);
		for (const { to, before } of await this.changes(undo.result, now, false)) {
			// A file that git does not track any more was left alone by the merge, and stays so.
			if (paths.has(to) && (before || undo.raw || await this.blobAt(undo.mine, to))) {
				throw new MergeChangedError();
			}
		}
		if (undo.raw) {
			try {
				for (const file of undo.raw) {
					await this.putBack(file);
				}
			} catch (error) {
				throw notPutBack(error, undo.mine);
			}
		} else {
			const changes = await this.changes(undo.result, undo.mine, false);
			await this.checkPlaces(new Map(changes.map(({ to, after }) => [to, after])));
			try {
				await this.checkout(undo.mine, changes);
			} catch (error) {
				throw notPutBack(error, undo.mine);
			}
		}
		await this.git(['update-ref', '-m', 'undo merge', 'HEAD', undo.before, undo.after]);
		await this.setIndex(undo.paths, undo.index);
		for (const { name, text } of undo.mergeState ?? []) {
			await fs.writeFile(path.join(this.gitDir, name), text);
		}
		await this.refreshIndex();
		await this.dropUndo();
	}

	// --- git

	private current(): State {
		if (!this.state) {
			throw new MergeChangedError();
		}
		return this.state;
	}

	private async commit(name: string): Promise<string> {
		return (await this.git(['rev-parse', '--verify', '-q', `${name}^{commit}`])).toString().trim();
	}

	private async tree(commit: string): Promise<string> {
		return (await this.git(['rev-parse', '--verify', '-q', `${commit}^{tree}`])).toString().trim();
	}

	private blob(oid: string): Promise<Buffer> {
		return this.git(['cat-file', 'blob', oid]);
	}

	private async write(content: string | Buffer): Promise<string> {
		return (await this.git(['hash-object', '-w', '--stdin'], { input: content })).toString().trim();
	}

	private async entriesOf(tree: string, paths: readonly string[]): Promise<string> {
		const wanted = new Set(paths);
		return splitZero(await this.git(['ls-tree', '-r', '-z', tree])).flatMap(line => {
			const { mode, oid, file } = /^(?<mode>\d+) \w+ (?<oid>\w+)\t(?<file>[^]+)$/.exec(line)!.groups!;
			return wanted.has(file) ? [`${mode} ${oid} 0\t${file}\0`] : [];
		}).join('');
	}

	private async blobAt(tree: string, file: string): Promise<Blob | undefined> {
		const match = /^(?<mode>\d+) blob (?<oid>\w+)\t/.exec((await this.git(['ls-tree', '-z', tree, '--', `:(literal)${file}`])).toString('utf8'));
		return match ? { mode: match.groups!.mode, oid: match.groups!.oid } : undefined;
	}

	private async changes(from: string, to: string, withRenames: boolean): Promise<Change[]> {
		const fields = (await this.git(['diff-tree', '-r', '-z', '--raw', '--no-abbrev', withRenames ? '-M' : '--no-renames', from, to])).toString('utf8').split('\0');
		const changes: Change[] = [];
		for (let index = 0; index + 1 < fields.length;) {
			const [oldMode, newMode, oldOid, newOid, status] = fields[index++].slice(1).split(' ');
			const first = fields[index++];
			changes.push({
				status: status[0],
				before: status === 'A' ? undefined : { mode: oldMode, oid: oldOid },
				after: status === 'D' ? undefined : { mode: newMode, oid: newOid },
				from: first,
				to: status[0] === 'R' ? fields[index++] : first,
			});
		}
		return changes;
	}

	/** The files that the remote changed and that are tracked here or new there. */
	private async changedIn(base: string, theirs: string): Promise<string[]> {
		const tracked = new Set(splitZero(await this.git(['ls-files', '-z'])));
		return (await this.changes(base, theirs, false)).filter(({ status, to }) => status === 'A' || tracked.has(to)).map(({ to }) => to);
	}

	/**
	 * Throws when something here that is not in git, or a file where a folder is needed, would have to go for the
	 * files of `updates`. Git would remove it without a word. `added` are paths at which no file is known.
	 */
	private async checkPlaces(updates: ReadonlyMap<string, Blob | undefined>, added: readonly string[] = []): Promise<void> {
		const stat = (file: string) => this.stat(file);
		const isGone = (file: string) => updates.has(file) && !updates.get(file);
		const firstLeft = async (folder: string): Promise<string | undefined> => {
			for (const entry of await fs.readdir(path.join(this.root, folder), { withFileTypes: true })) {
				const file = `${folder}/${entry.name}`;
				const left = entry.isDirectory() ? await firstLeft(file) : isGone(file) ? undefined : file;
				if (left) {
					return left;
				}
			}
			return undefined;
		};
		const written = [...updates].flatMap(([file, blob]) => blob && blob.mode !== '160000' ? [file] : []);
		const inTheWay = async (file: string) => (await stat(file))?.isDirectory() ? firstLeft(file) : undefined;
		const folders = new Map<string, string>();
		for (const file of written) {
			for (let folder = path.posix.dirname(file); folder !== '.' && !folders.has(folder); folder = path.posix.dirname(folder)) {
				folders.set(folder, file);
			}
		}
		const found = [
			...await inParallel(written, async file => ({ file, other: await inTheWay(file) })),
			...await inParallel([...folders], async ([folder, file]) => ({ file, other: isGone(folder) || (await stat(folder))?.isDirectory() !== false ? undefined : folder })),
			...await inParallel(added, async file => ({ file, other: updates.get(file) && (await stat(file))?.isDirectory() === false ? file : undefined })),
		].find(({ other }) => other);
		if (found) {
			throw new Error(found.file === found.other
				? `${found.file} is here too, but not in git. Move it away or rename it, so that it is not lost, and try again.`
				: `The place of ${found.file} is taken by ${found.other}. Move it away or rename it, so that it is not lost, and try again.`);
		}
	}

	/** What is on disk at a path of the project. What is behind a link to a folder is not in the project, as for git. */
	private async stat(file: string): Promise<Stats | undefined> {
		for (let folder = path.dirname(file); folder !== '.'; folder = path.dirname(folder)) {
			if ((await fs.lstat(path.join(this.root, folder)).catch(() => undefined))?.isSymbolicLink()) {
				return undefined;
			}
		}
		return fs.lstat(path.join(this.root, file)).catch(() => undefined);
	}

	private async withIndex<T>(run: (env: Record<string, string>, file: string) => Promise<T>): Promise<T> {
		const folder = await fs.mkdtemp(path.join(this.gitDir, 'nazar-merge-'));
		try {
			const file = path.join(folder, 'index');
			return await run({ GIT_INDEX_FILE: file }, file);
		} finally {
			await fs.rm(folder, { recursive: true, force: true });
		}
	}

	/** The tracked files as they are on disk, and those of `others` that are there too. */
	private treeOfFiles(others: readonly string[], withUntracked = false): Promise<string> {
		return this.withIndex(async (env, file) => {
			const index = path.join(this.gitDir, 'index');
			const stat = await fs.stat(index).catch(() => undefined);
			if (stat) {
				await fs.copyFile(index, file);
				// Git looks closer at files that are not older than the index.
				await fs.utimes(file, stat.atime, stat.mtime);
			}
			// Edits that git was told to overlook (`--assume-unchanged`, `--skip-worktree`) count where the remote has changes.
			const overlooked = await this.overlooked(others, true);
			if (overlooked.length) {
				await this.git(['update-index', '--no-assume-unchanged', '-z', '--stdin'], { env, input: overlooked.map(({ file }) => `${file}\0`).join('') });
				await this.git(['update-index', '--no-skip-worktree', '-z', '--stdin'], { env, input: overlooked.map(({ file }) => `${file}\0`).join('') });
			}
			// The commit that a submodule is at here counts only once it is staged, as for git: it stays there when the remote has another one.
			const submodules = splitZero(await this.git(['ls-files', '-s', '-z'], { env })).filter(line => /^160000 \w+ 0\t/.test(line));
			await this.git(['add', '-u'], { env });
			if (submodules.length) {
				await this.git(['update-index', '-z', '--index-info'], { env, input: submodules.map(line => `${line}\0`).join('') });
			}
			const extra = (await inParallel(others, async other => {
				const stat = await this.stat(other);
				return stat?.isFile() || stat?.isSymbolicLink() ? [other] : [];
			})).flat();
			if (withUntracked) {
				const untracked = splitZero(await this.git(['ls-files', '--others', '--exclude-standard', '-z'])).slice(0, maxUntrackedFiles);
				extra.push(...(await inParallel(untracked, async other => await fs.lstat(path.join(this.root, other)).then(stat => stat.isFile() && stat.size <= maxUntrackedSize, () => false) ? [other] : [])).flat());
			}
			if (extra.length) {
				await this.git(['update-index', '--add', '-z', '--stdin'], { env, input: extra.map(other => `${other}\0`).join('') });
			}
			return (await this.git(['write-tree'], { env })).toString().trim();
		});
	}

	private changedTree(tree: string, updates: ReadonlyMap<string, Blob | undefined>): Promise<string> {
		return this.withIndex(async env => {
			await this.git(['read-tree', tree], { env });
			// First what goes away: a folder can take the place of a file.
			const lines = [...updates].sort(([, a], [, b]) => Number(!!a) - Number(!!b)).map(([file, blob]) => blob ? `${blob.mode} ${blob.oid} 0\t${file}\0` : `0 ${nullOid(tree)}\t${file}\0`);
			if (lines.length) {
				await this.git(['update-index', '-z', '--index-info'], { env, input: lines.join('') });
			}
			return (await this.git(['write-tree'], { env })).toString().trim();
		});
	}

	private async previewOf(mine: string, entries: readonly Entry[]): Promise<string> {
		const updates = new Map<string, Blob | undefined>();
		for (const entry of entries) {
			entry.removes.forEach(file => updates.set(file, undefined));
			if (entry.merged) {
				updates.set(entry.path, entry.merged.blob);
			} else if (entry.parts) {
				const text = entry.parts.map(part => isText(part) ? part.text : `<<<<<<< mine\n${part.mine}=======\n${part.remote}>>>>>>> remote\n`).join('');
				updates.set(entry.path, { mode: entry.mode!, oid: await this.write(text) });
			}
		}
		const withUntracked = await this.treeOfFiles([], true);
		// The files of `mine` are in it as well, except for those that are ignored here and new there.
		const added = (await this.changes(withUntracked, mine, false)).filter(({ status }) => status === 'A');
		return this.changedTree(withUntracked, new Map([...added.map(({ to, after }): [string, Blob | undefined] => [to, after]), ...updates]));
	}

	private async indexEntries(paths: readonly string[]): Promise<string> {
		const wanted = new Set(paths);
		return splitZero(await this.git(['ls-files', '-s', '-z'])).filter(line => wanted.has(line.slice(line.indexOf('\t') + 1))).map(line => `${line}\0`).join('');
	}

	/** Those of `paths` of which git does not look at the file. */
	private async overlooked(paths: readonly string[], isPresent: boolean): Promise<{ readonly file: string; readonly flags: readonly string[] }[]> {
		const wanted = new Set(paths);
		const found = splitZero(await this.git(['ls-files', '-v', '-z'])).flatMap(line => {
			const [tag, file] = [line[0], line.slice(2)];
			const flags = [...(tag !== tag.toUpperCase() ? ['--assume-unchanged'] : []), ...(tag.toUpperCase() === 'S' ? ['--skip-worktree'] : [])];
			return flags.length && wanted.has(file) ? [{ file, flags }] : [];
		});
		return (await inParallel(found, async item => await fs.lstat(path.join(this.root, item.file)).then(() => true, () => false) === isPresent ? [item] : [])).flat();
	}

	private async setIndex(paths: readonly string[], entries: string): Promise<void> {
		if (paths.length) {
			const overlooked = [...await this.overlooked(paths, true), ...await this.overlooked(paths, false)];
			const none = nullOid(await this.commit('HEAD'));
			await this.git(['update-index', '-z', '--index-info'], { input: paths.map(file => `0 ${none}\t${file}\0`).join('') + entries });
			for (const flag of ['--assume-unchanged', '--skip-worktree']) {
				const files = overlooked.filter(({ file, flags }) => flags.includes(flag) && entries.includes(`\t${file}\0`));
				if (files.length) {
					await this.git(['update-index', flag, '-z', '--stdin'], { input: files.map(({ file }) => `${file}\0`).join('') });
				}
			}
		}
	}

	private async refreshIndex(): Promise<void> {
		await this.git(['update-index', '-q', '--refresh'], { codes: [0, 1] }).catch(() => undefined);
	}

	/** Brings the files of `changes` on disk to what they are in `tree`. */
	private async checkout(tree: string, all: readonly Change[]): Promise<void> {
		// A sparse checkout leaves files out.
		const left = new Set((await this.overlooked(all.map(({ to }) => to), false)).filter(({ flags }) => flags.includes('--skip-worktree')).map(({ file }) => file));
		const changes = all.filter(({ to }) => !left.has(to));
		// The folder of a submodule stays as it is, as git leaves it.
		for (const { to } of changes.filter(({ before, after }) => !after && before?.mode !== '160000')) {
			await fs.rm(path.join(this.root, to), { force: true });
			for (let folder = path.dirname(to); folder !== '.'; folder = path.dirname(folder)) {
				if (!await fs.rmdir(path.join(this.root, folder)).then(() => true, () => false)) {
					break;
				}
			}
		}
		const present = changes.filter(({ after }) => after && after.mode !== '160000').map(({ to }) => `${to}\0`).join('');
		if (present) {
			await this.withIndex(async env => {
				await this.git(['read-tree', tree], { env });
				await this.git(['checkout-index', '-f', '-z', '--stdin'], { env, input: present });
			});
		}
	}
}

/** For files that stay changed after a merge that failed. `tree` has them as they were. */
function notPutBack(error: Error, tree: string): Error {
	return new Error(`${error.message.trim()}\nSome files could not be put back. Their text is not lost: once there is room on the disk, run "git restore --source=${tree} -- ." in the repository.`);
}

/** `text` with Windows line ends when `like` has only those. */
function toLineEnds(text: string, like: string): string {
	const windows = like.split('\r\n').length;
	return windows > 1 && windows === like.split('\n').length ? text.replace(/\r?\n/g, '\r\n') : text;
}

function describe(entries: readonly Entry[]): Pick<MergeSession, 'files' | 'merged'> {
	return {
		files: entries.filter(({ merged }) => !merged).map(({ path, parts, mine, remote }) => ({ path, parts, hasMine: !!mine, hasRemote: !!remote })),
		merged: entries.flatMap(({ path, merged, mine }) => merged ? [{
			path,
			change: !merged.blob ? 'deleted' as const : mine ? 'modified' as const : 'added' as const,
			isMixed: merged.isMixed,
			before: mine?.oid,
			after: merged.blob?.oid,
		}] : []),
	};
}
