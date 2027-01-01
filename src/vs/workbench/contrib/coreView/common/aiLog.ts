/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The log of what the assistant decided and why. The AI Assist extension writes it
// (extensions/ai-assist/src/decisionLog.ts), a file for each day with an entry in each line.

import { escapeRegExpCharacters } from '../../../../base/common/strings.js';
import { isInside, viewFolder } from './coreMarks.js';

/** Where the log of a workspace folder is, relative to it. */
export const aiLogFolder = `${viewFolder}/ai`;

/** A place in a file of the project. */
export interface ILogPlace {
	/** Relative to the folder, with '/'. */
	readonly path: string;
	readonly line?: number;
}

export interface ILogReason {
	readonly id: string;
	readonly text: string;
	readonly source?: string;
	/** Where `source` is, when that is a file. */
	readonly place?: ILogPlace;
}

/** What was done to carry out a decision: a change to a file, or a command. */
export interface ILogAction {
	readonly place?: ILogPlace;
	readonly command?: string;
}

export interface ILogDecision {
	readonly id: string;
	readonly text: string;
	readonly time: number;
	/** The ids of its reasons. */
	readonly reasons: readonly string[];
	readonly actions: readonly ILogAction[];
}

/** What the assistant decided for one message of the user. */
export interface ILogRequest {
	readonly id: string;
	readonly time: number;
	readonly mode: string;
	/** Empty when the message was only a picture. */
	readonly text: string;
	/** In the order they were made. */
	readonly decisions: readonly ILogDecision[];
	/** Next to the decisions they belong to, so that few arrows cross. */
	readonly reasons: readonly ILogReason[];
}

/** The files that a request names, in its reasons and in what was done. */
export function placesOf({ decisions, reasons }: ILogRequest): ILogPlace[] {
	return [...reasons, ...decisions.flatMap(({ actions }) => actions)].flatMap(({ place }) => place ?? []);
}

/** The places of `query` in `text`, in any case. */
export function findInText(text: string, query: string): { readonly start: number; readonly end: number }[] {
	return query ? [...text.matchAll(new RegExp(escapeRegExpCharacters(query), 'giu'))].map(({ index, 0: found }) => ({ start: index, end: index + found.length })) : [];
}

/** Whether a request has `query` in one of the texts that the AI view shows of it. */
export function hasText({ text, decisions, reasons }: ILogRequest, query: string): boolean {
	return [
		oneLine(text),
		...decisions.flatMap(decision => [decision.text, ...decision.actions.map(actionLabel)]),
		...reasons.flatMap(reason => [reason.text, reason.source ?? '']),
	].some(shown => findInText(shown, query).length);
}

export function oneLine(text: string): string {
	return text.replace(/\s+/g, ' ');
}

export function actionLabel({ place, command }: ILogAction): string {
	return !place ? `$ ${command}` : place.line ? `${place.path}:${place.line}` : place.path;
}

type Entry = Partial<Record<'kind' | 'id' | 'request' | 'time' | 'mode' | 'text' | 'reasons' | 'decisions' | 'decision' | 'path' | 'line' | 'command' | 'source', unknown>>;

/** Reads a file of the log, the newest request first. Lines that are not understood are left out. */
export function parseAiLog(text: string): ILogRequest[] {
	const requests = new Map<string, { readonly id: string; readonly time: number; readonly mode: string; readonly text: string; readonly decisions: (ILogDecision & { readonly actions: ILogAction[] })[]; readonly reasons: ILogReason[] }>();
	for (const line of text.split('\n')) {
		const entry = parseLine(line);
		const time = typeof entry?.time === 'string' ? Date.parse(entry.time) : NaN;
		if (!entry || isNaN(time)) {
			continue;
		}
		if (entry.kind === 'request' && isText(entry.id) && typeof entry.text === 'string') {
			requests.set(entry.id, { id: entry.id, time, mode: isText(entry.mode) ? entry.mode : '', text: entry.text, decisions: [], reasons: [] });
			continue;
		}
		const request = isText(entry.request) ? requests.get(entry.request) : undefined;
		if (request && entry.kind === 'decisions') {
			for (const { id, text, source, path, line } of entriesOf(entry.reasons)) {
				if (isText(id) && isText(text)) {
					const place = toPlace(path, line);
					request.reasons.push({ id, text, ...(isText(source) ? { source } : {}), ...(place ? { place } : {}) });
				}
			}
			for (const { id, text, reasons } of entriesOf(entry.decisions)) {
				if (isText(id) && isText(text)) {
					request.decisions.push({ id, text, time, reasons: Array.isArray(reasons) ? reasons.filter(isText) : [], actions: [] });
				}
			}
		} else if (request && entry.kind === 'action') {
			const actions = request.decisions.find(({ id }) => id === entry.decision)?.actions;
			const place = toPlace(entry.path, entry.line);
			const action = place ? { place } : isText(entry.command) ? { command: entry.command } : undefined;
			// The same line is often changed more than once.
			if (actions && action && !actions.some(other => JSON.stringify(other) === JSON.stringify(action))) {
				actions.push(action);
			}
		}
	}
	return [...requests.values()].reverse().map(request => ({ ...request, reasons: arrange(request.reasons, request.decisions) }));
}

/** Orders the reasons by where their decisions are on average. */
function arrange(reasons: readonly ILogReason[], decisions: readonly ILogDecision[]): ILogReason[] {
	const place = new Map(reasons.map(({ id }) => {
		const rows = decisions.flatMap((decision, row) => decision.reasons.includes(id) ? [row] : []);
		return [id, rows.length ? rows.reduce((sum, row) => sum + row, 0) / rows.length : decisions.length];
	}));
	return [...reasons].sort((a, b) => place.get(a.id)! - place.get(b.id)!);
}

/** What is joined to a block by an arrow, and the block itself. */
export function connected(request: ILogRequest, kind: 'reason' | 'decision', id: string): { readonly reasons: ReadonlySet<string>; readonly decisions: ReadonlySet<string> } {
	return kind === 'reason'
		? { reasons: new Set([id]), decisions: new Set(request.decisions.filter(({ reasons }) => reasons.includes(id)).map(decision => decision.id)) }
		: { reasons: new Set(request.decisions.find(decision => decision.id === id)?.reasons), decisions: new Set([id]) };
}

function parseLine(line: string): Entry | undefined {
	try {
		const entry: Entry | null = JSON.parse(line);
		return entry && typeof entry === 'object' ? entry : undefined;
	} catch {
		// Empty, or cut off.
		return undefined;
	}
}

function entriesOf(value: unknown): Entry[] {
	return Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') : [];
}

function isText(value: unknown): value is string {
	return typeof value === 'string' && !!value;
}

function toPlace(path: unknown, line: unknown): ILogPlace | undefined {
	return isText(path) && isInside(path) ? { path, ...(Number.isInteger(line) && Number(line) > 0 ? { line: Number(line) } : {}) } : undefined;
}
