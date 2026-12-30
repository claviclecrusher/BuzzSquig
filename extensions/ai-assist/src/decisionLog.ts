/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';

// The decisions of the assistant and the reasons they rest on, for the AI view of the workbench
// (src/vs/workbench/contrib/coreView/common/aiLog.ts reads what is written here).

/** One line of a log file. What belongs to a message of the user comes after the line of that message. */
export type LogEntry =
	| { readonly kind: 'request'; readonly id: string; readonly time: string; readonly mode: string; readonly text: string }
	| { readonly kind: 'decisions'; readonly request: string; readonly time: string; readonly reasons: readonly LoggedReason[]; readonly decisions: readonly LoggedDecision[] }
	| { readonly kind: 'action'; readonly request: string; readonly time: string; readonly decision: string } & Action;

export interface LoggedReason {
	readonly id: string;
	readonly text: string;
	/** Where it comes from. */
	readonly source?: string;
	/** The place of that, when it is in a file of the project. */
	readonly path?: string;
	readonly line?: number;
}

export interface LoggedDecision {
	readonly id: string;
	readonly text: string;
	/** The ids of its reasons. */
	readonly reasons: readonly string[];
}

/** What was done to carry out a decision: a change to a file, or a command. */
export interface Action {
	readonly path?: string;
	readonly line?: number;
	readonly command?: string;
}

/** The message that the assistant works on. */
export interface LoggedRequest {
	readonly id: string;
	readonly chat: string;
	readonly mode: string;
	readonly text: string;
}

interface RequestState {
	/** The name in the log. A message can be sent again. */
	readonly id: string;
	readonly file: string;
	readonly chat: string;
	readonly reasons: Map<string, LoggedReason>;
	readonly decisions: Set<string>;
}

const maxRequestLength = 1000;

/** The file of the log for a day, in the time of this computer. */
export function logName(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}.jsonl`;
}

/** The place that `source` names as path or path:line, optionally up to another line. */
export function placeIn(source: string): { readonly path: string; readonly line?: number } | undefined {
	const place = /^(?<path>[^:]+?)(?::(?<line>\d+)(?:-\d+)?)?$/.exec(source.trim())?.groups;
	return place && { path: place.path, ...(place.line ? { line: Number(place.line) } : {}) };
}

export class DecisionLog {

	private readonly requests = new Map<string, RequestState>();

	constructor(
		/** Adds lines to the end of a log file. */
		private readonly append: (file: string, text: string) => Promise<void>,
		/** Whether there is such a file in the project. */
		private readonly isFile: (path: string) => Promise<boolean>,
		private readonly now: () => Date = () => new Date(),
	) { }

	/** Writes down decisions with their reasons. Returns why it cannot be done, for the model. */
	async record(request: LoggedRequest, reasons: readonly Record<string, string>[], decisions: readonly Record<string, string>[]): Promise<string | undefined> {
		const state = this.requests.get(request.id);
		// A message written during the work goes on with it: the reasons from before are known.
		const known = new Map([...this.requests.values()].findLast(({ chat }) => chat === request.chat)?.reasons);
		const own = new Map(state?.reasons);
		const added: LoggedReason[] = [];
		for (const { id, text, source } of reasons) {
			const before = own.get(id);
			if (!id.trim() || !text.trim()) {
				return 'Each reason needs an id and a text.';
			}
			if (before && before.text !== text.trim()) {
				return `The reason ${id} exists with another text: ${before.text}. Give the new one another id.`;
			}
			if (!before) {
				const place = source?.trim() ? placeIn(source) : undefined;
				const reason = { id, text: text.trim(), ...(source?.trim() ? { source: source.trim() } : {}), ...(place && await this.isFile(place.path) ? place : {}) };
				own.set(id, reason);
				added.push(reason);
			}
		}
		if (!decisions.length) {
			return 'Give at least one decision.';
		}
		const logged: LoggedDecision[] = [];
		for (const { id, text, reasons } of decisions) {
			if (!id.trim() || !text.trim()) {
				return 'Each decision needs an id and a text.';
			}
			if (state?.decisions.has(id) || logged.some(other => other.id === id)) {
				return `There is a decision ${id} already. Give the new one another id.`;
			}
			const ids = [...new Set(reasons.split(/[\s,]+/).filter(Boolean))];
			for (const reason of ids) {
				const earlier = known.get(reason);
				if (!own.has(reason) && earlier) {
					own.set(reason, earlier);
					added.push(earlier);
				}
			}
			const missing = ids.filter(reason => !own.has(reason));
			if (missing.length || !ids.length) {
				return ids.length ? `The decision ${id} names reasons that do not exist: ${missing.join(', ')}.` : `The decision ${id} names no reason.`;
			}
			logged.push({ id, text: text.trim(), reasons: ids });
		}
		const time = this.now();
		const target = state ?? { id: crypto.randomUUID(), file: logName(time), chat: request.chat, reasons: new Map(), decisions: new Set() };
		const entries: LogEntry[] = [
			...(state ? [] : [{ kind: 'request' as const, id: target.id, time: time.toISOString(), mode: request.mode, text: request.text.slice(0, maxRequestLength) }]),
			{ kind: 'decisions', request: target.id, time: time.toISOString(), reasons: added, decisions: logged },
		];
		await this.write(target.file, entries);
		added.forEach(reason => target.reasons.set(reason.id, reason));
		logged.forEach(({ id }) => target.decisions.add(id));
		this.requests.set(request.id, target);
		return undefined;
	}

	/** Writes down what was done for a decision that `record` knows. */
	async act(request: LoggedRequest, decision: string, action: Action): Promise<void> {
		const state = this.requests.get(request.id);
		if (state?.decisions.has(decision)) {
			await this.write(state.file, [{ kind: 'action', request: state.id, time: this.now().toISOString(), decision, ...action }]);
		}
	}

	private write(file: string, entries: readonly LogEntry[]): Promise<void> {
		return this.append(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join(''));
	}
}
