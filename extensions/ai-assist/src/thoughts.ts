/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Models that think first, such as Qwen3 and DeepSeek-R1, write their thoughts as `<think>…</think>` in front of
// the answer when the local server does not take them out. They are not part of the answer.

const start = '<think>';
const end = '</think>';
/** The blank lines before the answer. The first line of code keeps its indentation. */
const withoutGap = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/, '');

/** `answer` without the thoughts in front of it. */
export function withoutThoughts(answer: string): string {
	if (answer.trimStart().startsWith(start)) {
		const index = answer.indexOf(end);
		return index < 0 ? '' : withoutGap(answer.slice(index + end.length));
	}
	// With some models the start is part of the question. On a line of its own it is not a text in code.
	const closing = answer.includes(start) ? undefined : /^[ \t]*<\/think>[ \t]*$/m.exec(answer);
	return closing ? withoutGap(answer.slice(closing.index + closing[0].length)) : answer;
}

/** Takes the thoughts out of an answer that comes in pieces. */
export class ThoughtFilter {

	private state: 'start' | 'thoughts' | 'gap' | 'answer' = 'start';
	private held = '';

	/** What of the answer can be shown after `piece`. */
	push(piece: string): string {
		if (this.state === 'answer') {
			return piece;
		}
		this.held += piece;
		if (this.state === 'start') {
			const text = this.held.trimStart();
			if (text.startsWith(start)) {
				this.state = 'thoughts';
			} else if (!start.startsWith(text)) {
				return this.release(this.held);
			}
		}
		if (this.state === 'thoughts') {
			const index = this.held.indexOf(end);
			if (index >= 0) {
				this.state = 'gap';
				this.held = this.held.slice(index + end.length);
			}
		}
		if (this.state === 'gap') {
			return this.held.trim() && this.release(withoutGap(this.held));
		}
		return '';
	}

	/** What is left at the end: an answer that only looked like the start of thoughts. */
	finish(): string {
		return this.state === 'start' ? this.release(this.held) : '';
	}

	private release(text: string): string {
		this.state = 'answer';
		this.held = '';
		return text;
	}
}
