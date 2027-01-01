/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';

// The summaries of the files, functions and classes of one folder, by the hash of their code: an unchanged function keeps
// its summary, also in another file or after a branch was changed and changed back.

export interface Part {
	/** As in the symbol map, such as `model.py#GPT.forward`. */
	readonly id: string;
	readonly kind: string;
	readonly hash: string;
	readonly code: string;
	/** What of it tells whether the summary is outdated, when that is not the code. */
	readonly basis?: string;
}

/** A summary, and the lines of the code it was written for, each as a short hash. */
type Entry = readonly [summary: string, lines: string];

const version = 1;
const maxSummary = 300;
const lineHashLength = 4;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, maxSummary);

function linesOf(code: string): string {
	return code.split('\n').map(line => line.trim()).filter(Boolean)
		.map(line => createHash('sha1').update(line).digest('base64').slice(0, lineHashLength)).join('');
}

/** Which part of the lines is different, from 0 to 1. Their order does not count. */
function difference(before: string, after: string): number {
	const split = (lines: string) => lines.match(new RegExp(`.{${lineHashLength}}`, 'g')) ?? [];
	const [old, now] = [split(before), split(after)];
	const left = new Map<string, number>();
	for (const line of old) {
		left.set(line, (left.get(line) ?? 0) + 1);
	}
	let same = 0;
	for (const line of now) {
		const count = left.get(line) ?? 0;
		if (count) {
			left.set(line, count - 1);
			same++;
		}
	}
	const longer = Math.max(old.length, now.length);
	return longer ? (longer - same) / longer : 0;
}

export class SummaryStore {
	private readonly entries = new Map<string /* hash */, Entry>();
	/** The code of a symbol that was summarized last. */
	private last = new Map<string /* id */, string /* hash */>();
	/** Code that is only a little different from what was summarized, with the hash of that. */
	private readonly similar = new Map<string /* hash */, string /* hash */>();

	get size(): number {
		return this.entries.size;
	}

	has(hash: string): boolean {
		return this.entries.has(hash);
	}

	/** `withSimilar`: also of code that changed a little since. */
	get(hash: string, withSimilar: boolean): string | undefined {
		return (this.entries.get(hash) ?? (withSimilar ? this.entries.get(this.similar.get(hash) ?? '') : undefined))?.[0];
	}

	/** The last summary of a symbol, whatever changed since. */
	latest(id: string): string | undefined {
		return this.entries.get(this.last.get(id) ?? '')?.[0];
	}

	add({ id, hash, code, basis = code }: Part, summary: string): void {
		this.entries.set(hash, [oneLine(summary), linesOf(basis)]);
		this.last.set(id, hash);
	}

	/** Whether the code of `part` is new, or at least `changedPart` of it is different from what was summarized. */
	isOutdated({ id, hash, code, basis = code }: Part, changedPart: number): boolean {
		const last = this.last.get(id);
		const before = last === undefined ? undefined : this.entries.get(last);
		if (!before || difference(before[1], linesOf(basis)) >= changedPart) {
			this.similar.delete(hash);
			return true;
		}
		this.similar.set(hash, last!);
		return false;
	}

	/** Forgets the symbols that are gone. `current` has the hashes of the others. */
	keep(current: ReadonlyMap<string /* id */, string /* hash */>): void {
		const last = new Map<string, string>();
		for (const [id, hash] of current) {
			const known = this.entries.has(hash) ? hash : this.last.get(id);
			if (known !== undefined) {
				last.set(id, known);
			}
		}
		this.last = last;
	}

	/** Takes over what `toText` wrote. A text of another form counts as none. */
	read(text: string): void {
		try {
			const stored = JSON.parse(text);
			if (stored.version !== version) {
				return;
			}
			for (const [hash, [summary, lines]] of Object.entries<Entry>(stored.summaries)) {
				if (typeof summary === 'string' && typeof lines === 'string') {
					this.entries.set(hash, [oneLine(summary), lines]);
				}
			}
			for (const [id, hash] of Object.entries<string>(stored.last)) {
				if (this.entries.has(hash)) {
					this.last.set(id, hash);
				}
			}
		} catch {
			// Not written by us, or cut off.
		}
	}

	toText(): string {
		return JSON.stringify({ version, summaries: Object.fromEntries(this.entries), last: Object.fromEntries(this.last) });
	}
}

/** The summaries in an answer to `summaryMessage`, by the place of the part. A part without a line of its own has none. */
export function readSummaries(answer: string, count: number): (string | undefined)[] {
	const found: (string | undefined)[] = Array.from({ length: count }, () => undefined);
	for (const line of answer.split('\n')) {
		const { number, text } = /^\s*(?<number>\d+)\s*[:.)]\s*(?<text>\S.*)$/.exec(line)?.groups ?? {};
		if (number && Number(number) >= 1 && Number(number) <= count) {
			found[Number(number) - 1] ??= text;
		}
	}
	return found;
}
