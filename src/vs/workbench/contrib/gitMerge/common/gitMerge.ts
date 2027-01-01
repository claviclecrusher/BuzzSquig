/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasKey } from '../../../../base/common/types.js';

// What the git extension tells about a merge (extensions/git/src/remoteMerge.ts), what the user decides about it,
// and the files that come out of both.

export const gitMergeEditorId = 'workbench.editor.gitMerge';

export type MergeSide = 'mine' | 'remote';

export type IMergePart = { readonly text: string } | { readonly mine: string; readonly base?: string; readonly remote: string };

export interface IMergeFile {
	readonly path: string;
	/** Undefined when only one of the two files as a whole can be taken. */
	readonly parts?: readonly IMergePart[];
	readonly hasMine: boolean;
	readonly hasRemote: boolean;
}

export interface IMergedFile {
	readonly path: string;
	readonly change: 'added' | 'modified' | 'deleted';
	readonly isMixed: boolean;
	readonly before?: string;
	readonly after?: string;
}

export interface IMergeSession {
	readonly id: string;
	readonly root: string;
	readonly kind: 'remote' | 'merge' | 'stash' | 'rebase' | 'other';
	readonly branch: string;
	readonly upstream: string;
	readonly ahead: number;
	readonly behind: number;
	readonly hasUncommitted: boolean;
	readonly files: readonly IMergeFile[];
	readonly merged: readonly IMergedFile[];
}

export type IMergeResult = { readonly path: string; readonly text: string } | { readonly path: string; readonly side: MergeSide };

export interface IMergeOutcome {
	readonly commit?: string;
	readonly included: readonly string[];
	readonly commitError?: string;
}

/** What takes the place of a conflict: new text or, for a file as a whole, that of one side. */
export type IMergeContent = { readonly text: string } | { readonly side: MergeSide };

/** What the AI proposes for a conflict. */
export interface IMergeProposal {
	readonly content: IMergeContent;
	/** What the two sides changed here and why git cannot merge it. */
	readonly explanation: string;
	/** What the proposal takes from which side. */
	readonly reason: string;
}

export type MergeChoice = 'proposal' | 'mine' | 'remote' | 'edited';

export interface IMergeDecision {
	readonly choice: MergeChoice;
	readonly content: IMergeContent;
}

/** What the user is writing and has not decided for yet. Changed in place with every key. */
export interface IMergeDraft {
	text: string;
}

/** A place where both sides changed the same lines, or a file of which one side has to be taken. */
export interface IMergeConflict {
	readonly id: string;
	readonly file: IMergeFile;
	/** Undefined for a whole file. */
	readonly part?: { readonly index: number; readonly mine: string; readonly base?: string; readonly remote: string; readonly line: number; readonly before: string; readonly after: string };
	readonly proposal?: IMergeProposal;
	readonly decision?: IMergeDecision;
	readonly draft?: IMergeDraft;
}

/** Code that git merges without a conflict but that does not work afterwards. Found by the AI. */
export interface IMergeBreak {
	readonly id: string;
	readonly path: string;
	readonly line: number;
	/** The exact text that has to change, which is in the merged file once. */
	readonly find: string;
	readonly replace: string;
	readonly problem: string;
	readonly reason: string;
	/** What takes the place of `find`, or `undefined` in it when it stays. */
	readonly decision?: { readonly choice: 'proposal' | 'edited' | 'keep'; readonly text: string };
	readonly draft?: IMergeDraft;
}

export interface IMergeSummary {
	readonly mine: string;
	readonly remote: string;
	readonly judgement: string;
}

const contextLines = 2;
const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function conflictsOf({ files }: IMergeSession): IMergeConflict[] {
	return files.flatMap((file, fileIndex): IMergeConflict[] => {
		if (!file.parts) {
			return [{ id: `${fileIndex}`, file }];
		}
		const conflicts: IMergeConflict[] = [];
		let line = 1;
		file.parts.forEach((part, index) => {
			if (hasKey(part, { text: true })) {
				line += linesOf(part.text).length;
				return;
			}
			const textAt = (at: number) => {
				const neighbour = file.parts![at];
				return neighbour && hasKey(neighbour, { text: true }) ? linesOf(neighbour.text) : [];
			};
			conflicts.push({
				id: `${fileIndex}.${index}`, file,
				part: { ...part, index, line, before: textAt(index - 1).slice(-contextLines).join(''), after: textAt(index + 1).slice(0, contextLines).join('') },
			});
			line += linesOf(part.mine).length;
		});
		return conflicts;
	});
}

/** Takes over what was proposed and decided before for conflicts that are still the same. */
export function keepDecisions(conflicts: readonly IMergeConflict[], before: readonly IMergeConflict[]): IMergeConflict[] {
	const keyOf = ({ file, part }: IMergeConflict) => JSON.stringify([file.path, file.hasMine, file.hasRemote, part?.mine, part?.remote, part?.before, part?.after]);
	const known = new Map<string, IMergeConflict[]>();
	for (const conflict of before) {
		// Nothing tells whether a file as a whole is still the same.
		if (conflict.part) {
			known.set(keyOf(conflict), [...known.get(keyOf(conflict)) ?? [], conflict]);
		}
	}
	return conflicts.map(conflict => {
		const same = known.get(keyOf(conflict))?.shift();
		return same ? { ...conflict, proposal: same.proposal, decision: same.decision, draft: same.draft } : conflict;
	});
}

/** The text that is put into the place of a conflict. Its last line ends like those of both sides, since the next ones come after it. */
function fitText(text: string, { mine, remote }: { readonly mine: string; readonly remote: string }): string {
	return text && !text.endsWith('\n') && (mine.endsWith('\n') || remote.endsWith('\n')) ? `${text}\n` : text;
}

/** How often `find` is in the text that is merged already, without the conflicts. */
export function countInParts(parts: readonly IMergePart[], find: string): number {
	return find ? parts.reduce((count, part) => count + (hasKey(part, { text: true }) ? part.text.split(find).length - 1 : 0), 0) : 0;
}

/**
 * The files as the user decided. Throws the path of a file for which a decision is missing or whose
 * code to fix is not there. `texts` has the merged texts of files without conflicts.
 */
export function resultsOf(session: IMergeSession, conflicts: readonly IMergeConflict[], breaks: readonly IMergeBreak[], texts: ReadonlyMap<string, string>): IMergeResult[] {
	const fixes = breaks.filter(({ decision }) => decision && decision.choice !== 'keep');
	const fix = (path: string, parts: readonly IMergePart[]) => fixes.filter(other => other.path === path).reduce((parts, { find, decision }) => {
		if (countInParts(parts, find) !== 1) {
			throw new Error(path);
		}
		return parts.map(part => hasKey(part, { text: true }) ? { text: part.text.split(find).join(decision!.text) } : part);
	}, parts);

	const results = session.files.map((file): IMergeResult => {
		const own = conflicts.filter(conflict => conflict.file.path === file.path);
		if (own.some(({ decision }) => !decision)) {
			throw new Error(file.path);
		}
		if (!file.parts) {
			const content = own[0].decision!.content;
			return { path: file.path, ...content };
		}
		const parts = fix(file.path, file.parts);
		return {
			path: file.path,
			text: parts.map((part, index) => {
				if (hasKey(part, { text: true })) {
					return part.text;
				}
				const { content } = own.find(conflict => conflict.part?.index === index)!.decision!;
				return hasKey(content, { text: true }) ? fitText(content.text, part) : part[content.side];
			}).join(''),
		};
	});
	for (const path of new Set(fixes.map(({ path }) => path))) {
		if (!session.files.some(file => file.path === path)) {
			const text = texts.get(path);
			if (text === undefined) {
				throw new Error(path);
			}
			results.push({ path, text: fix(path, [{ text }]).map(part => hasKey(part, { text: true }) ? part.text : '').join('') });
		}
	}
	return results;
}
