/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Event } from '../../../../base/common/event.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { IObservable, IReader, ISettableObservable } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IRuleItem } from './comparison.js';
import { IAcceptedChange, ICoreMark, ILines } from './coreMarks.js';
import { CoreProject } from './coreProject.js';
import { ISymbolCall, ISymbolEntry } from './symbolMap.js';

export const coreViewEditorId = 'workbench.editor.coreView';
export const algorithmViewEditorId = 'workbench.editor.algorithmView';
export const aiViewEditorId = 'workbench.editor.aiView';
export const comparisonViewEditorId = 'workbench.editor.comparisonView';

/** Whether the editor pane is one of the views that show code of the whole project in editors of their own. */
export function isProjectView(paneId: string | undefined): boolean {
	return paneId === coreViewEditorId || paneId === algorithmViewEditorId || paneId === comparisonViewEditorId;
}

export const enum CoreViewCommandId {
	/** Goes through the views. */
	Toggle = 'coreView.toggle',
	ShowEditor = 'coreView.showEditor',
	ShowClasses = 'coreView.showClasses',
	ShowAlgorithms = 'coreView.showAlgorithms',
	ShowAi = 'coreView.showAi',
	ShowComparison = 'coreView.showComparison',
	LinkToRule = 'coreView.linkToRule',
	Mark = 'coreView.markSelection',
	Unmark = 'coreView.unmarkSelection',
	NextChange = 'coreView.nextChange',
	PreviousChange = 'coreView.previousChange',
	ToggleMarks = 'coreView.toggleMarks',
	ChooseProject = 'coreView.chooseProject',
	NextMark = 'coreView.nextMark',
	PreviousMark = 'coreView.previousMark',
}

export const ctxCoreViewActive = new RawContextKey<boolean>('coreViewActive', false, localize('coreViewActive', "Whether the structure view, the algorithm view, the AI view or the comparison view is the active editor"));
/** Set around the code editors in the structure view, the algorithm view and the comparison view. */
export const ctxInCoreView = new RawContextKey<boolean>('inCoreView', false, localize('inCoreView', "Whether the code editor is part of the structure view, the algorithm view or the comparison view"));
export const ctxOnCoreMark = new RawContextKey<boolean>('onCoreMark', false, localize('onCoreMark', "Whether the cursor of the code editor is in code that is marked as important"));

export const ctxCoreMarksShown = new RawContextKey<boolean>('coreMarksShown', false, localize('coreMarksShown', "Whether important code is highlighted in the editors"));

// --- the symbol map

export const enum SymbolMapState {
	/** Nobody asked for it yet. */
	Idle,
	/** The assistant does not run (yet), or does not make a map. */
	Missing,
	Loading,
	Ready,
	Failed,
}

/** How many of the source files were read. */
export interface ISymbolMapProgress {
	readonly done: number;
	readonly total: number;
}

export const ICoreSymbolMapService = createDecorator<ICoreSymbolMapService>('coreSymbolMapService');

export interface ICoreSymbolMapService {
	readonly _serviceBrand: undefined;
	readonly state: IObservable<SymbolMapState>;
	/** While the project is read for the first time. */
	readonly progress: IObservable<ISymbolMapProgress | undefined>;
	/** The symbols of each file, by its address. A new map after each change. */
	readonly files: IObservable<ReadonlyMap<string, readonly ISymbolEntry[]>>;
	/** What each file calls, by its address. Changes together with `files`. */
	readonly calls: IObservable<ReadonlyMap<string, readonly ISymbolCall[]>>;
	/** Asks for the map, unless that was done before. */
	load(): void;
}

// --- the project

export const ICoreProjectService = createDecorator<ICoreProjectService>('coreProjectService');

/** Which project of the opened folders the views show and AI Assist reads. */
export interface ICoreProjectService {
	readonly _serviceBrand: undefined;
	/** A new object after each change, also of the repositories that are known. */
	readonly current: IObservable<CoreProject>;
	contains(uri: URI, reader?: IReader): boolean;
	/** Looks for the repositories, unless that was done before. Until the user chooses, it is the project of `from` or of the active editor. */
	load(from?: URI): Promise<void>;
	/** Lets the user choose. */
	choose(): Promise<void>;
}

// --- important code

export interface IPlacedMark extends ICoreMark {
	readonly uri: URI;
	/** The marked code was not found in the file any more. */
	readonly isLost: boolean;
}

export const ICoreMarksService = createDecorator<ICoreMarksService>('coreMarksService');

export interface ICoreMarksService {
	readonly _serviceBrand: undefined;
	readonly marks: IObservable<readonly IPlacedMark[]>;
	/** Whether the editors highlight the marks and show the bar to go through them. */
	readonly isShown: ISettableObservable<boolean>;
	whenReady(): Promise<void>;
	/** Marks lines of a file. Returns false when it is outside of the workspace or the marks cannot be saved. */
	add(uri: URI, startLine: number, endLine: number, note?: string): Promise<boolean>;
	remove(ids: readonly string[]): Promise<void>;
	/** Takes lines out of the marks of a file. What is left of a mark stays marked. */
	exclude(uri: URI, startLine: number, endLine: number): Promise<void>;
	/** Shows the marks `ids` right before the marks `target` in the algorithm view. */
	moveBefore(ids: readonly string[], target: readonly string[]): Promise<void>;
	/** Shows the marks by file and line again. */
	resetOrder(): Promise<void>;
}

// --- accepted AI changes

export const ICoreAcceptedService = createDecorator<ICoreAcceptedService>('coreAcceptedService');

/** Remembers what the user accepted from the AI until it is committed, to tell it from their own changes. */
export interface ICoreAcceptedService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;
	get(uri: URI): readonly IAcceptedChange[];
	/** Forgets what `keep` returns false for. */
	prune(uri: URI, keep: (change: IAcceptedChange) => boolean): void;
}

// --- the rules and their code

/** `check`: the assistant could not tell, has not looked yet, or something changed since it did. */
export type RuleState = 'kept' | 'broken' | 'check';

/** A piece of code that belongs to a rule. */
export interface IComparedPlace extends ILines {
	readonly id: string;
	readonly uri: URI;
	readonly isLost: boolean;
	/** The user linked it. */
	readonly isByUser: boolean;
	/** It is not what it was when it was checked. */
	readonly isChanged: boolean;
}

export interface IComparedBlock {
	/** What the code has to do for the rule. Empty until the assistant looked. */
	readonly title: string;
	readonly state: RuleState;
	/** Why it is in that state. */
	readonly note: string;
	/** It was not checked as it is now. */
	readonly isOutdated: boolean;
	readonly places: readonly IComparedPlace[];
}

export interface IComparedRule extends IRuleItem {
	/** Stays the same as long as the text does. */
	readonly id: string;
	/** The rules file. */
	readonly uri: URI;
	/** The assistant has looked for its code. */
	readonly isChecked: boolean;
	/** It was reworded since then. */
	readonly isChanged: boolean;
	readonly blocks: readonly IComparedBlock[];
}

export interface IComparisonProgress {
	readonly done: number;
	readonly total: number;
}

/** The setting to check by itself what changed. */
export const autoCheckSetting = 'aiAssist.comparison.autoCheck';

export const ICoreComparisonService = createDecorator<ICoreComparisonService>('coreComparisonService');

/** The rules of the project, the code that belongs to each, and whether it keeps to them. */
export interface ICoreComparisonService {
	readonly _serviceBrand: undefined;
	/** In the order of the rules file. */
	readonly rules: IObservable<readonly IComparedRule[]>;
	/** While the assistant looks for code and checks it. */
	readonly progress: IObservable<IComparisonProgress | undefined>;
	whenReady(): Promise<void>;
	/** Reads the files again: not every change is told. */
	refresh(): Promise<void>;
	/** Follows the code of the rules, also while no editor has it open, until the result is disposed of. */
	follow(): IDisposable;
	/** Has the assistant find and check the code of these rules, or of all. */
	check(ids?: readonly string[]): Promise<void>;
	/** Checks by itself what changes, until the result is disposed of. */
	checkChanges(): IDisposable;
	stop(): void;
	/** Links code to a rule. Returns false when that is not possible. */
	link(id: string, uri: URI, startLine: number, endLine: number): Promise<boolean>;
	/** Takes code away from its rule. The assistant does not link it again. */
	unlink(placeIds: readonly string[]): Promise<void>;
}
