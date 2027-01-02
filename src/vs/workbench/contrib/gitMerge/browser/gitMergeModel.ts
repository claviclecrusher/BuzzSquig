/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { IObservable, ISettableObservable, observableValue, transaction } from '../../../../base/common/observable.js';
import { hasKey } from '../../../../base/common/types.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { conflictsOf, IMergeBreak, IMergeConflict, IMergeContent, IMergeDecision, IMergeDraft, IMergeOutcome, IMergeProposal, IMergeSession, IMergeSummary, keepDecisions, MergeChoice, resultsOf } from '../common/gitMerge.js';

/** An answer of the git extension (extensions/git/src/remoteMergeCommands.ts). */
type Answer<T> = { readonly value: T } | { readonly error: string; readonly isChanged?: boolean };

/** What the AI Assist extension reports while the AI works (extensions/ai-assist/src/mergeAssist.ts). */
export type IMergeReport =
	| { readonly type: 'summary'; readonly summary: IMergeSummary }
	| { readonly type: 'proposal'; readonly conflict: string; readonly proposal: IMergeProposal }
	| { readonly type: 'break'; readonly found: Omit<IMergeBreak, 'id' | 'decision'> };

export type AiState =
	| { readonly type: 'working' }
	| { readonly type: 'done' }
	| { readonly type: 'failed'; readonly message: string };

/** Where the merge as a whole is. */
export type MergeState =
	| { readonly type: 'deciding'; readonly problem?: string; readonly isChanged?: boolean }
	| { readonly type: 'comparing' }
	| { readonly type: 'merging' }
	| { readonly type: 'merged'; readonly outcome: IMergeOutcome; readonly problem?: string }
	/** Git goes on with a rebase, after the conflicts of one commit. */
	| { readonly type: 'continuing' }
	| { readonly type: 'continued'; readonly isStopped: boolean }
	| { readonly type: 'undone' };

/** One merge: what there is to decide, what the AI proposes for it and what the user decided. */
export class GitMergeModel extends Disposable {

	private readonly _session: ISettableObservable<IMergeSession>;
	readonly session: IObservable<IMergeSession>;
	private readonly _conflicts: ISettableObservable<readonly IMergeConflict[]>;
	readonly conflicts: IObservable<readonly IMergeConflict[]>;
	private readonly _breaks = observableValue<readonly IMergeBreak[]>(this, []);
	readonly breaks: IObservable<readonly IMergeBreak[]> = this._breaks;
	private readonly _summary = observableValue<IMergeSummary | undefined>(this, undefined);
	readonly summary: IObservable<IMergeSummary | undefined> = this._summary;
	private readonly _ai = observableValue<AiState>(this, { type: 'working' });
	readonly ai: IObservable<AiState> = this._ai;
	/** The conflicts for which the AI was asked once more. */
	private readonly _asked = observableValue<ReadonlySet<string>>(this, new Set());
	readonly asked: IObservable<ReadonlySet<string>> = this._asked;
	private readonly _state = observableValue<MergeState>(this, { type: 'deciding' });
	readonly state: IObservable<MergeState> = this._state;
	private _breakCount = 0;

	constructor(
		session: IMergeSession,
		@ICommandService private readonly _commandService: ICommandService,
	) {
		super();
		this.session = this._session = observableValue(this, session);
		this.conflicts = this._conflicts = observableValue<readonly IMergeConflict[]>(this, conflictsOf(session));
		this.askAi();
	}

	override dispose(): void {
		const { id, root } = this._session.get();
		this._stopAi(id);
		this._commandService.executeCommand('_git.remoteMerge.stop', root, id).catch(() => undefined);
		super.dispose();
	}

	private _stopAi(id: string): void {
		this._commandService.executeCommand('_aiAssist.stopMerge', id).catch(() => undefined);
	}

	/** Takes another comparison of the same repository, with the decisions that still fit. */
	replace(session: IMergeSession): void {
		this._stopAi(this._session.get().id);
		transaction(tx => {
			this._session.set(session, tx);
			this._conflicts.set(keepDecisions(conflictsOf(session), this._conflicts.get()), tx);
			this._breaks.set([], tx);
			this._summary.set(undefined, tx);
			this._asked.set(new Set(), tx);
			this._state.set({ type: 'deciding' }, tx);
		});
		this.askAi();
	}

	// --- the AI

	/** Has the AI compare both sides, and propose something for the conflicts where nothing is proposed yet. */
	async askAi(): Promise<void> {
		const session = this._session.get();
		this._ai.set({ type: 'working' }, undefined);
		const answer = await this._propose(session);
		if (this._store.isDisposed || session !== this._session.get()) {
			return;
		}
		this._ai.set(answer ? { type: 'failed', message: answer } : { type: 'done' }, undefined);
	}

	/** Asks the AI once more about one conflict or finding, with what the user has to say about it. */
	async askAgain(id: string, note: string): Promise<string | undefined> {
		const session = this._session.get();
		this._asked.set(new Set([...this._asked.get(), id]), undefined);
		try {
			return await this._propose(session, { id, note });
		} finally {
			this._asked.set(new Set([...this._asked.get()].filter(other => other !== id)), undefined);
		}
	}

	/** Returns what went wrong. */
	private async _propose(session: IMergeSession, only?: { readonly id: string; readonly note: string }): Promise<string | undefined> {
		try {
			const conflicts = this._conflicts.get().map(({ id, file, part, proposal }) => ({
				id, path: file.path, hasMine: file.hasMine, hasRemote: file.hasRemote, line: part?.line, mine: part?.mine, base: part?.base, remote: part?.remote, before: part?.before, after: part?.after, proposal,
			}));
			return (await this._commandService.executeCommand<{ readonly error?: string }>('_aiAssist.proposeMerge', { session: { ...session, files: undefined }, conflicts, only }))?.error;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	report(id: string, report: IMergeReport): void {
		if (id !== this._session.get().id || this._state.get().type !== 'deciding') {
			return;
		}
		switch (report.type) {
			case 'summary':
				this._summary.set(report.summary, undefined);
				break;
			case 'proposal':
				this._conflicts.set(this._conflicts.get().map(conflict => conflict.id !== report.conflict ? conflict : {
					...conflict,
					proposal: report.proposal,
					// What the user accepted is never exchanged behind their back.
					decision: conflict.decision?.choice === 'proposal' ? undefined : conflict.decision,
				}), undefined);
				break;
			case 'break': {
				const { found } = report;
				if (!this._breaks.get().some(({ path, find }) => path === found.path && find === found.find)) {
					this._breaks.set([...this._breaks.get(), { ...found, id: `break ${++this._breakCount}` }], undefined);
				}
			}
		}
	}

	// --- the user

	decide(id: string, choice: MergeChoice, text?: string): void {
		this._conflicts.set(this._conflicts.get().map(conflict => {
			const content: IMergeContent | undefined = conflict.id !== id ? undefined : choice === 'edited' ? { text: text! } : choice === 'proposal' ? conflict.proposal?.content : { side: choice };
			return content ? { ...conflict, decision: { choice, content } satisfies IMergeDecision, draft: undefined } : conflict;
		}), undefined);
	}

	decideBreak(id: string, choice: 'proposal' | 'edited' | 'keep', text?: string): void {
		this._breaks.set(this._breaks.get().map(found => found.id === id ? { ...found, decision: { choice, text: text ?? (choice === 'keep' ? found.find : found.replace) }, draft: undefined } : found), undefined);
	}

	/** Starts or ends the time in which the user writes an own version. It is kept here, because the tab has no editors while another one is shown. */
	setDraft(id: string, draft: IMergeDraft | undefined): void {
		const change = <T extends { readonly id: string }>(items: readonly T[]) => items.map(item => item.id === id ? { ...item, draft } : item);
		transaction(tx => {
			this._conflicts.set(change(this._conflicts.get()), tx);
			this._breaks.set(change(this._breaks.get()), tx);
		});
	}

	/** Accepts the proposals of the AI wherever nothing was decided yet and the user is not writing. */
	acceptAll(): void {
		for (const { id, decision, proposal, draft } of this._conflicts.get()) {
			if (!decision && !draft && proposal) {
				this.decide(id, 'proposal');
			}
		}
		for (const { id, decision, draft } of this._breaks.get()) {
			if (!decision && !draft) {
				this.decideBreak(id, 'proposal');
			}
		}
	}

	async merge(): Promise<void> {
		if (this._state.get().type !== 'deciding') {
			return;
		}
		const session = this._session.get();
		this._state.set({ type: 'merging' }, undefined);
		try {
			const texts = new Map<string, string>();
			for (const { path, decision } of this._breaks.get()) {
				if (decision && decision.choice !== 'keep' && !session.files.some(file => file.path === path)) {
					const text = await this._commandService.executeCommand<string>('_git.remoteMerge.text', session.root, path);
					if (text !== undefined) {
						texts.set(path, text);
					}
				}
			}
			let results;
			try {
				results = resultsOf(session, this._conflicts.get(), this._breaks.get(), texts);
			} catch (error) {
				this._state.set({ type: 'deciding', problem: localize('cannotFix', "What the AI found in {0} cannot be changed there. Choose Leave as Is for it, or edit the file after the merge.", (error as Error).message) }, undefined);
				return;
			}
			const answer = await this._commandService.executeCommand<Answer<IMergeOutcome | undefined>>('_git.remoteMerge.apply', session.root, session.id, results);
			if (!answer || hasKey(answer, { error: true })) {
				this._state.set({ type: 'deciding', problem: answer?.error ?? '', isChanged: answer?.isChanged }, undefined);
			} else if (answer.value) {
				this._stopAi(session.id);
				this._state.set({ type: 'merged', outcome: answer.value }, undefined);
			} else {
				this._state.set({ type: 'deciding' }, undefined);
			}
		} catch (error) {
			this._state.set({ type: 'deciding', problem: error instanceof Error ? error.message : String(error) }, undefined);
		}
	}

	/** Compares once more, after the files or the branch changed. */
	async compareAgain(): Promise<void> {
		this._state.set({ type: 'comparing' }, undefined);
		const answer = await this._commandService.executeCommand<Answer<IMergeSession | undefined>>('_git.remoteMerge.compare', this._session.get().root);
		if (answer && hasKey(answer, { value: true }) && answer.value) {
			this.replace(answer.value);
		} else {
			this._state.set({ type: 'deciding', problem: answer && hasKey(answer, { error: true }) ? answer.error : localize('nothingLeft', "There is nothing left to merge."), isChanged: true }, undefined);
		}
	}

	/** Has git go on with the rebase. When the next commit has conflicts, they take the place of those that are merged. */
	async continueRebase(): Promise<void> {
		const state = this._state.get();
		if (state.type !== 'merged') {
			return;
		}
		this._state.set({ type: 'continuing' }, undefined);
		const answer = await this._commandService.executeCommand<Answer<{ readonly isStopped: boolean; readonly session?: IMergeSession } | undefined>>('_git.remoteMerge.continueRebase', this._session.get().root)
			.catch(error => ({ error: error instanceof Error ? error.message : String(error) }));
		if (!answer || hasKey(answer, { error: true })) {
			this._state.set({ ...state, problem: answer?.error }, undefined);
		} else if (!answer.value) {
			this._state.set(state, undefined);
		} else if (answer.value.session) {
			this.replace(answer.value.session);
		} else {
			this._state.set({ type: 'continued', isStopped: answer.value.isStopped }, undefined);
		}
	}

	async undo(): Promise<void> {
		const state = this._state.get();
		if (state.type !== 'merged') {
			return;
		}
		const answer = await this._commandService.executeCommand<Answer<void>>('_git.remoteMerge.undo', this._session.get().root);
		this._state.set(answer && hasKey(answer, { error: true }) ? { ...state, problem: answer.error } : { type: 'undone' }, undefined);
	}

	/** The texts of a file that is merged without a question, before and after. */
	async textsOf(before: string | undefined, after: string | undefined): Promise<readonly [string | undefined, string | undefined]> {
		const { root } = this._session.get();
		const text = (oid: string | undefined) => oid ? this._commandService.executeCommand<string>('_git.remoteMerge.blob', root, oid) : Promise.resolve('');
		return Promise.all([text(before), text(after)]);
	}
}
