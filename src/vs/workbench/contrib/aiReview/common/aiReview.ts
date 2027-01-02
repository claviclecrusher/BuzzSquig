/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { IObservable, IReader } from '../../../../base/common/observable.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { IRange } from '../../../../editor/common/core/range.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { localize } from '../../../../nls.js';
import { RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { FocusedViewContext } from '../../../common/contextkeys.js';

// Review of the changes an AI made to files. The changed text is in the files at once; the text
// before the changes (the original) is kept until each change is accepted or rejected.

export const aiReviewOriginalScheme = 'ai-review-original';

export const enum AiReviewCommandId {
	AcceptHunk = 'aiReview.acceptChange',
	RejectHunk = 'aiReview.rejectChange',
	NextHunk = 'aiReview.nextChange',
	PreviousHunk = 'aiReview.previousChange',
	AcceptFile = 'aiReview.acceptFile',
	RejectFile = 'aiReview.rejectFile',
	NextFile = 'aiReview.nextFile',
	PreviousFile = 'aiReview.previousFile',
	AcceptAll = 'aiReview.acceptAll',
	RejectAll = 'aiReview.rejectAll',
	ReviewAll = 'aiReview.reviewAll',
	ToggleDiff = 'aiReview.openFileDiff',
}

export const ctxAiReviewPending = new RawContextKey<boolean>('aiReviewPending', false, localize('aiReviewPending', "Whether AI changes in any file wait for review"));
export const ctxAiReviewFilePending = new RawContextKey<boolean>('aiReviewFilePending', false, localize('aiReviewFilePending', "Whether AI changes in the file of the editor wait for review"));

/** The focus is in the chat of the AI Assist extension. */
export const ctxInAiChat = FocusedViewContext.isEqualTo('aiAssist.chat');

/** One file with AI changes. It stays known after its last change was decided, so that undoing the decision brings the change back. */
export interface IAiReviewFile {
	readonly uri: URI;
	/** The file without the changes that wait for review. */
	readonly original: ITextModel;
	readonly modified: ITextModel;
	/** The changes that wait for review, from the top of the file to its end. */
	readonly hunks: IObservable<readonly DetailedLineRangeMapping[]>;
	/** The AI created the file and that was not decided yet. Rejecting deletes it. */
	readonly isNew: IObservable<boolean>;
	/** A command of the AI deleted the file and that was not decided yet. `modified` is an empty text with an address of its own. Rejecting creates the file again. */
	readonly isDeleted: boolean;
	/** Whether anything waits for review. */
	readonly pending: IObservable<boolean>;
	/** Who made the last change, for example `AI (claude-opus-5-6)`. */
	readonly by: string;
	/** Why the AI made `hunk`, one line for each edit that is a part of it. Empty when it did not say or the user closed the reasons. */
	reasonsOf(hunk: DetailedLineRangeMapping, reader?: IReader): readonly string[];
	/** Closes the reasons of `hunk` for good. The change goes on waiting. */
	dismissReasons(hunk: DetailedLineRangeMapping): void;
}

/** Why the AI made a change, as plain data. */
export interface IAiReviewReason {
	/** The lines of the change in the file, both inclusive. */
	readonly startLine: number;
	readonly endLine: number;
	readonly text: string;
	readonly isDismissed?: boolean;
	/** Lines were only removed: the line is the one below them. */
	readonly removesLines?: boolean;
}

/** A change an AI wants to make: `newText` in place of `oldText` at `range`. */
export interface IAiReviewEdit {
	readonly range: IRange;
	/** What the AI saw at `range`. The edit is refused when the file has something else there by now. */
	readonly oldText: string;
	readonly newText: string;
	readonly by: string;
	/** Why, in one line for the user. */
	readonly reason?: string;
}

export type AiReviewEditResult =
	| { readonly ok: true; readonly startLine: number; readonly endLine: number }
	| { readonly ok: false; readonly message: string };

/** A file at one time, together with what waited for review in it. Plain data, so that the extension can store it. */
export interface IAiReviewSnapshot {
	/** Undefined when the file did not exist. */
	readonly text: string | undefined;
	/** The file without the changes that waited for review, when there were any. Without `text` its deletion waited. */
	readonly original: string | undefined;
	readonly isNew: boolean;
	/** Somebody other than the AI changed the new file as well. */
	readonly isEdited?: boolean;
	readonly by: string;
	readonly reasons?: readonly IAiReviewReason[];
}

/** A file with changes that wait for review, for display outside the editor. */
export interface IAiReviewFileSummary {
	readonly uri: UriComponents;
	readonly isNew: boolean;
	readonly isDeleted: boolean;
	readonly by: string;
	readonly hunks: number;
	readonly linesAdded: number;
	readonly linesRemoved: number;
}

/** Changes the user accepted, as whole lines. */
export interface IAiReviewAccepted {
	readonly uri: URI;
	readonly changes: readonly { readonly added: readonly string[]; readonly removed: readonly string[] }[];
}

export const IAiReviewService = createDecorator<IAiReviewService>('aiReviewService');

export interface IAiReviewService {
	readonly _serviceBrand: undefined;

	/** The files with changes that wait for review, in the order they were first changed. */
	readonly pendingFiles: IObservable<readonly IAiReviewFile[]>;

	readonly onDidAccept: Event<IAiReviewAccepted>;

	/** The changes of `uri`, also when all of them were decided. For a deleted file `uri` can be the address of its empty text, too. */
	getFile(uri: URI, reader?: IReader): IAiReviewFile | undefined;

	applyEdit(uri: URI, edit: IAiReviewEdit): Promise<AiReviewEditResult>;
	createFile(uri: URI, content: string, by: string, reason?: string): Promise<AiReviewEditResult>;

	/**
	 * Makes what a command of the AI did to `uri` wait for review. `before` is the file before the command, `reason` names
	 * the command and `since` when it started. Refused when the file has unsaved changes, which the editor does not replace by what is on disk.
	 */
	adoptChange(uri: URI, before: IAiReviewSnapshot, by: string, reason: string, since?: number): Promise<{ readonly ok: boolean }>;

	/** What `uri` is now, for going back to it with `restore`. */
	snapshot(uri: URI): Promise<IAiReviewSnapshot>;
	/** Makes `uri` what it was: its text, whether it exists, and what waits for review in it. */
	restore(uri: URI, snapshot: IAiReviewSnapshot): Promise<void>;

	/** Accepts one change. Returns false when the file changed since `hunk` was computed. */
	acceptHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping): Promise<boolean>;
	/**
	 * Rejects one change and saves the file, which takes several round trips over SSH. Returns the same as `acceptHunk`.
	 * `onDidReject` is called before the file is saved, unless that is deleted.
	 */
	rejectHunk(file: IAiReviewFile, hunk: DetailedLineRangeMapping, onDidReject?: () => void): Promise<boolean>;
	/** Accepts every change of a file. */
	acceptFile(uri: URI): Promise<void>;
	/** Rejects every change of a file. Asks first when that deletes a file with changes of the user. */
	rejectFile(uri: URI): Promise<void>;
	/** Accepts every change of all files, or of those that `isMeant`. */
	acceptAll(isMeant?: (uri: URI) => boolean): Promise<void>;
	rejectAll(isMeant?: (uri: URI) => boolean): Promise<void>;

	summary(reader?: IReader): IAiReviewFileSummary[];
	/** Resolves when changes kept from the last session are back. */
	whenReady(): Promise<void>;
}
