/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The rules of a project and the code that each of them is about, for the comparison view.

import { anchorOf, ILineAnchors, ILines, isInside, viewFolder } from './coreMarks.js';

/** The rules of the project, which the user writes. */
export const rulesPath = '.nazar/rules.md';
/** The code that belongs to them, and whether it keeps to them. */
export const comparisonPath = `${viewFolder}/comparison.json`;

/** What the assistant found about a block when it looked last. */
export type Verdict = 'kept' | 'broken' | 'unclear';

export function isVerdict(value: unknown): value is Verdict {
	return value === 'kept' || value === 'broken' || value === 'unclear';
}

// --- the rules file

export interface IRuleItem {
	/** Without the mark of the list. */
	readonly text: string;
	/** From 1. */
	readonly line: number;
	/** The heading above it, or the line that introduces its list. */
	readonly section?: string;
}

/**
 * The rules in a rules file: each item of a list, with what is indented below it, and each paragraph. Comments and
 * headings are none, and neither is a line that only introduces a list.
 */
export function parseRules(text: string): IRuleItem[] {
	// With as many lines as before.
	const lines = text.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, '')).split(/\r?\n/);
	const rules: { lines: string[]; readonly line: number; /** Of the mark of the list. Missing for a paragraph. */ readonly indent?: number; readonly section: string | undefined }[] = [];
	let heading: string | undefined;
	let section: string | undefined;
	let current: typeof rules[number] | undefined;
	let isAfterBlank = true;
	let fence: string | undefined;
	lines.forEach((line, index) => {
		const add = (first: string, indent?: number) => {
			current = { lines: [first], line: index + 1, indent, section };
			rules.push(current);
		};
		const mark = /^\s*(?<fence>```+|~~~+)/.exec(line)?.groups?.fence;
		if (fence || mark) {
			if (!fence) {
				fence = mark;
			} else if (mark?.startsWith(fence)) {
				fence = undefined;
			}
			if (current) {
				current.lines.push(line);
			} else {
				add(line);
			}
			isAfterBlank = false;
			return;
		}
		if (!line.trim()) {
			isAfterBlank = true;
			return;
		}
		const title = /^#{1,6}\s+(?<title>.*?)\s*#*\s*$/.exec(line)?.groups?.title;
		const listed = /^(?<space> {0,3})(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(?<item>\S.*)$/.exec(line)?.groups;
		// One that is further to the right belongs to the item above it.
		const item = listed && listed.space.length <= (current?.indent ?? 3) ? listed.item : undefined;
		if (title !== undefined) {
			heading = section = title || undefined;
			current = undefined;
		} else if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
			current = undefined;
		} else if (item !== undefined) {
			if (current && current.indent === undefined && current.lines.length === 1 && /[::]$/.test(current.lines[0].trim())) {
				section = current.lines[0].trim().slice(0, -1);
				rules.pop();
			}
			add(item, listed!.space.length);
		} else if (current && (/^\s/.test(line) && current.indent !== undefined || !isAfterBlank)) {
			current.lines.push(line);
		} else {
			section = heading;
			add(line);
		}
		isAfterBlank = false;
	});
	const items = rules.map(({ lines, line, section }): IRuleItem => ({ text: lines.join('\n').trim(), line, ...(section ? { section } : {}) }));
	// The same rule twice is one.
	return items.filter(({ text }, index) => items.findIndex(other => other.text === text) === index);
}

// --- what is known about the rules

export interface IRulePlace extends ILineAnchors {
	/** Relative to the folder, with '/'. */
	readonly path: string;
	/** What the code was when it was checked, from `codeHash`. Missing before that. */
	readonly code?: string;
	/** The user linked it. Then it stays, whatever the assistant finds. */
	readonly isByUser?: boolean;
}

/** One thing that a rule asks for, with the code that does it. A broad rule has several. */
export interface IRuleBlock<TPlace extends IRulePlace = IRulePlace> {
	/** Empty for code that the user linked and that was not checked yet. */
	readonly title: string;
	/** Missing before the first check. */
	readonly verdict?: Verdict;
	readonly reason?: string;
	readonly places: readonly TPlace[];
}

export interface IRuleRecord<TPlace extends IRulePlace = IRulePlace> {
	/** The text of the rule when it was checked, or when the user linked code to it. */
	readonly rule: string;
	/** Whether the assistant has looked for its code. */
	readonly isChecked: boolean;
	readonly blocks: readonly IRuleBlock<TPlace>[];
	/** What the user took out. It does not come back by itself. */
	readonly excluded: readonly TPlace[];
}

/** Reads the file of the comparison view. Throws when it is not one; entries that are not understood are left out. */
export function parseComparison(text: string): IRuleRecord[] {
	const content: { readonly version?: unknown; readonly rules?: unknown } | null = JSON.parse(text);
	if (!content || !Array.isArray(content.rules)) {
		throw new Error('No rules');
	}
	return objects(content.rules).flatMap((record): IRuleRecord[] => typeof record.rule !== 'string' || !record.rule ? [] : [{
		rule: record.rule,
		isChecked: record.isChecked === true,
		blocks: objects(record.blocks).map(({ title, verdict, reason, places }): IRuleBlock => ({
			title: typeof title === 'string' ? title : '',
			...(isVerdict(verdict) ? { verdict } : {}),
			...(typeof reason === 'string' && reason ? { reason } : {}),
			places: toPlaces(places),
		})).filter(({ places }) => places.length),
		excluded: toPlaces(record.excluded),
	}]);
}

function objects(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') : [];
}

function toPlaces(value: unknown): IRulePlace[] {
	return objects(value).flatMap(({ path, startLine, endLine, firstLine, lastLine, code, isByUser }): IRulePlace[] =>
		typeof path !== 'string' || !isInside(path) || !Number.isInteger(startLine) || !Number.isInteger(endLine) || Number(startLine) < 1 || Number(endLine) < Number(startLine) ? [] : [{
			path,
			startLine: Number(startLine),
			endLine: Number(endLine),
			firstLine: typeof firstLine === 'string' ? firstLine : '',
			lastLine: typeof lastLine === 'string' ? lastLine : '',
			...(typeof code === 'string' ? { code } : {}),
			...(isByUser === true ? { isByUser } : {}),
		}]);
}

export function serializeComparison(records: readonly IRuleRecord[]): string {
	const place = ({ path, startLine, endLine, firstLine, lastLine, code, isByUser }: IRulePlace): IRulePlace =>
	({ path, startLine, endLine, firstLine, lastLine, ...(code !== undefined ? { code } : {}), ...(isByUser ? { isByUser } : {}) });
	return JSON.stringify({
		version: 1,
		rules: records.map(({ rule, isChecked, blocks, excluded }) => ({
			rule,
			isChecked,
			blocks: blocks.map(({ title, verdict, reason, places }) => ({ title, verdict, reason, places: places.map(place) })),
			...(excluded.length ? { excluded: excluded.map(place) } : {}),
		})),
	}, undefined, '\t') + '\n';
}

/** How alike two texts have to be to count as versions of the same rule, from 0 to 1. */
const minSimilarity = 0.5;

/** Finds the record of each rule: the one with its text, else the one of a rule that was reworded into it. */
export function matchRecords<T extends { readonly rule: string }>(rules: readonly IRuleItem[], records: readonly T[]): Map<IRuleItem, T> {
	const free = [...records];
	const found = new Map<IRuleItem, T>();
	const take = (rule: IRuleItem, index: number) => {
		if (index >= 0) {
			found.set(rule, free.splice(index, 1)[0]);
		}
	};
	for (const rule of rules) {
		take(rule, free.findIndex(record => record.rule === rule.text));
	}
	for (const rule of rules) {
		if (!found.has(rule)) {
			const likeness = free.map(record => similarity(record.rule, rule.text));
			const best = Math.max(...likeness);
			take(rule, best >= minSimilarity ? likeness.indexOf(best) : -1);
		}
	}
	return found;
}

/** The part of the pairs of letters that two texts have in common, from 0 to 1. */
function similarity(a: string, b: string): number {
	const pairs = (text: string) => {
		const letters = text.toLowerCase().replace(/\s+/g, '');
		return Array.from({ length: Math.max(0, letters.length - 1) }, (_, index) => letters.slice(index, index + 2));
	};
	const [first, second] = [pairs(a), pairs(b)];
	const counts = new Map<string, number>();
	for (const pair of first) {
		counts.set(pair, (counts.get(pair) ?? 0) + 1);
	}
	let common = 0;
	for (const pair of second) {
		const count = counts.get(pair) ?? 0;
		if (count) {
			counts.set(pair, count - 1);
			common++;
		}
	}
	return first.length + second.length ? 2 * common / (first.length + second.length) : 0;
}

/** Tells whether code is still the same. Its indentation and empty lines do not count. */
export function codeHash(lines: readonly string[]): string {
	const text = lines.map(line => line.trim()).filter(line => line).join('\n');
	// FNV-1a with 53 bits, as in `cyrb53`: short enough to be read in a diff.
	let [high, low] = [0xdeadbeef, 0x41c6ce57];
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		high = Math.imul(high ^ code, 2654435761);
		low = Math.imul(low ^ code, 1597334677);
	}
	high = Math.imul(high ^ high >>> 16, 2246822507) ^ Math.imul(low ^ low >>> 13, 3266489909);
	low = Math.imul(low ^ low >>> 16, 2246822507) ^ Math.imul(high ^ high >>> 13, 3266489909);
	return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36);
}

/** A place that the code of `lines` is at now. */
export function placeAt(path: string, { startLine, endLine }: ILines, lines: readonly string[]): IRulePlace {
	return { path, startLine, endLine, firstLine: anchorOf(lines[startLine - 1] ?? ''), lastLine: anchorOf(lines[endLine - 1] ?? '') };
}

/** Whether at least half of one of the two places is in the other. */
export function isSamePlace(a: ILines & { readonly path: string }, b: ILines & { readonly path: string }): boolean {
	return isMostlyIn(a, b) || isMostlyIn(b, a);
}

/** Whether at least half of the lines of `a` are in `b`. */
function isMostlyIn(a: ILines & { readonly path: string }, b: ILines & { readonly path: string }): boolean {
	const common = Math.min(a.endLine, b.endLine) - Math.max(a.startLine, b.startLine) + 1;
	return a.path === b.path && common > 0 && 2 * common >= a.endLine - a.startLine + 1;
}

/**
 * The record of a rule after a check. What the user linked stays, also when the check found no use for it, and what
 * they took out stays out. `codeOf` is what the code of a linked place is now. With `isKept` only some blocks were checked, and the others stay as they are.
 */
export function withResult<T extends IRulePlace>(record: IRuleRecord<T>, rule: string, found: readonly IRuleBlock<T>[], codeOf: (place: T) => string | undefined, isKept?: (block: IRuleBlock<T>) => boolean): IRuleRecord<T> {
	const checked = record.blocks.filter(block => !isKept?.(block));
	const own = checked.flatMap(({ places }) => places.filter(place => place.isByUser));
	const isUsed = new Set<T>();
	const blocks = found.map(block => {
		const places: T[] = [];
		for (const place of block.places) {
			const linked = own.find(other => isSamePlace(other, place));
			if (linked && !isUsed.has(linked)) {
				places.push({ ...linked, code: codeOf(linked) });
				isUsed.add(linked);
			} else if (linked ? !places.some(other => isSamePlace(other, linked)) : !record.excluded.some(other => isMostlyIn(place, other))) {
				places.push(place);
			}
		}
		return { ...block, places };
	}).filter(({ places }) => places.length);
	for (const block of checked) {
		const left = block.places.filter(place => place.isByUser && !isUsed.has(place));
		if (left.length) {
			blocks.push({ title: block.title, verdict: 'unclear', places: left.map(place => ({ ...place, code: codeOf(place) })) });
		}
	}
	// Each at the place of the one it follows, so that the view stays as the user knows it.
	const result: IRuleBlock<T>[] = [];
	const rest = [...blocks];
	for (const block of record.blocks) {
		if (isKept?.(block)) {
			result.push(block);
			continue;
		}
		const index = rest.findIndex(other => other.title === block.title);
		if (index >= 0) {
			result.push(...rest.splice(index, 1));
		}
	}
	return { rule, isChecked: true, blocks: [...result, ...rest], excluded: record.excluded };
}
