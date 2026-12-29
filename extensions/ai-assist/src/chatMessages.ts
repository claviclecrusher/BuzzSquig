/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Reference } from './attachments';
import { ProblemKind } from './model';
import { Mode } from './modes';
import { Provider } from './settings';
import { Approval, Question } from './tools';

// The messages of a conversation, as they are kept on the disk and shown in the chat panel.

interface MarkEntry {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly note: string;
}

/** One thing the assistant did. */
export interface Step {
	readonly id: number;
	readonly tool: string;
	readonly label: string;
	path?: string;
	readonly line?: number;
	/** The command line, for a command. */
	command?: string;
	/** What the user is asked. Missing: to run the command and wait for it. */
	kind?: Approval['kind'];
	/** Why the user is asked about a change to a file, or what the important code does. */
	reason?: string;
	/** The new text of that change or the code to mark, while the user is asked. */
	text?: string;
	/** Where the command runs, when that is not the workspace folder. */
	folder?: string;
	/** Of a command: the end of what it printed. */
	output?: string;
	/** What the user is asked to decide for a plan, and their answer. */
	question?: Question;
	answer?: string;
	state: 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'stopped';
	/** Why it failed. */
	problem?: string;
}

/** An answer in the order it came: text, remarks between tool calls, and tool calls. */
type Part =
	| { readonly kind: 'text' | 'progress'; text: string }
	| { readonly kind: 'step'; readonly step: Step };

export interface ChatMessage {
	readonly role: 'user' | 'assistant';
	content: string;
	/** User: names the state of the files before the message. */
	readonly id?: string;
	/** User: the mode the message was sent in. */
	readonly mode?: Mode;
	/** User: what was attached. */
	readonly references?: readonly Reference[];
	/** User: the files with project rules that went along, when they are others than before. */
	rules?: readonly string[];
	/** User: what the editor showed when the message was sent. */
	readonly context?: string;
	/** Assistant: the model that answered. */
	model?: string;
	/** Assistant: how the answer came about. Missing in conversations from before this was kept. */
	parts?: Part[];
	/** Assistant: files it changed. */
	edited?: string[];
	/** Assistant: places it marked. */
	marks?: MarkEntry[];
	/** Assistant: remarks from the app (cut off, stopped). */
	notices?: string[];
	/** Assistant: why the request failed. */
	error?: string;
	/** Assistant: what can be done about that. */
	problem?: { readonly kind: ProblemKind; readonly provider: Provider };
	/** Assistant: it ended before it was done, so it can go on. */
	unfinished?: boolean;
}

/** A message that is ready to be sent. */
export interface Draft {
	readonly text: string;
	/** The mode it was sent in. */
	readonly mode: Mode;
	readonly references: readonly Reference[];
}

/** A message without what the webview does not show: the text of the attached files. */
export function forWebview(message: ChatMessage): ChatMessage {
	return message.references?.some(reference => reference.text !== undefined && reference.kind !== 'terminal')
		? { ...message, references: message.references.map(reference => reference.kind === 'terminal' ? reference : { ...reference, text: undefined }) }
		: message;
}

export function newAnswer(): ChatMessage {
	return { role: 'assistant', content: '', parts: [], notices: [] };
}

export function joinDrafts(drafts: readonly Draft[]): Draft {
	return { text: drafts.map(draft => draft.text).join('\n\n'), references: drafts.flatMap(draft => draft.references), mode: drafts[drafts.length - 1].mode };
}

/** Joins the first messages that are for the same mode. The others are for an answer of their own: what was sent in Ask must not run commands. */
export function splitDrafts(drafts: readonly Draft[]): { readonly next: Draft; readonly rest: Draft[] } {
	const other = drafts.findIndex(draft => draft.mode !== drafts[0].mode);
	const count = other < 0 ? drafts.length : other;
	return { next: joinDrafts(drafts.slice(0, count)), rest: drafts.slice(count) };
}

/** The path of the plan that was saved last. */
export function currentPlan(history: readonly ChatMessage[]): string | undefined {
	return history.flatMap(message => message.parts ?? []).flatMap(part => part.kind === 'step' ? [part.step] : []).findLast(step => step.tool === 'save_plan' && step.state === 'done')?.path;
}

/** What an answer did, for the model: later requests hold its text but not its tool calls. */
export function describeWork(message: ChatMessage): string[] {
	const out: string[] = [];
	const read = new Set<string>();
	for (const part of message.parts ?? []) {
		if (part.kind !== 'step') {
			continue;
		}
		const { tool, command, kind, label, state, problem, path, question, answer } = part.step;
		if (question) {
			out.push(`Asked: ${question.text} ${answer === undefined ? '(not answered)' : `The user decided: ${answer}`}`);
		} else if (kind === 'background' || tool === 'stop_command') {
			out.push(`${label}${command ? ` \`${command}\`` : ''}: ${kind === 'background' && state === 'done' ? 'started' : problem ?? state}`);
		} else if (command) {
			out.push(`Ran \`${command}\`: ${state === 'done' ? 'exit code 0' : problem ?? state}`);
		} else if (tool === 'save_plan' && state === 'done') {
			out.push(`Saved the plan in ${path}`);
		} else if (tool === 'write_temp_file' && state === 'done') {
			out.push(`Wrote the temporary file ${path}`);
		} else if (tool === 'read_file' && path) {
			read.add(path);
		}
	}
	if (read.size) {
		out.unshift(`Read: ${[...read].join(', ')}`);
	}
	if (message.edited?.length) {
		out.push(`Edited: ${message.edited.join(', ')}`);
	}
	if (message.marks?.length) {
		out.push(`Marked: ${message.marks.map(mark => `${mark.path}:${mark.startLine}-${mark.endLine}`).join('; ')}`);
	}
	if (message.unfinished) {
		out.push('This answer was ended before you were done.');
	}
	return out;
}
