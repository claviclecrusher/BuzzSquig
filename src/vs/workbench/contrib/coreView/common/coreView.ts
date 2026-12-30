/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Event } from '../../../../base/common/event.js';
import { IObservable, ISettableObservable } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IAcceptedChange, ICoreMark } from './coreMarks.js';
import { ISymbolCall, ISymbolEntry } from './symbolMap.js';

export const coreViewEditorId = 'workbench.editor.coreView';
export const algorithmViewEditorId = 'workbench.editor.algorithmView';
export const aiViewEditorId = 'workbench.editor.aiView';

/** Whether the editor pane is one of the views that show code of the whole project in editors of their own. */
export function isProjectView(paneId: string | undefined): boolean {
	return paneId === coreViewEditorId || paneId === algorithmViewEditorId;
}

export const enum CoreViewCommandId {
	/** Goes through the views. */
	Toggle = 'coreView.toggle',
	ShowEditor = 'coreView.showEditor',
	ShowClasses = 'coreView.showClasses',
	ShowAlgorithms = 'coreView.showAlgorithms',
	ShowAi = 'coreView.showAi',
	Mark = 'coreView.markSelection',
	Unmark = 'coreView.unmarkSelection',
	NextChange = 'coreView.nextChange',
	PreviousChange = 'coreView.previousChange',
	ToggleMarks = 'coreView.toggleMarks',
	NextMark = 'coreView.nextMark',
	PreviousMark = 'coreView.previousMark',
}

export const ctxCoreViewActive = new RawContextKey<boolean>('coreViewActive', false, localize('coreViewActive', "Whether the structure view, the algorithm view or the AI view is the active editor"));
/** Set around the code editors in the structure view and the algorithm view. */
export const ctxInCoreView = new RawContextKey<boolean>('inCoreView', false, localize('inCoreView', "Whether the code editor is part of the structure view or the algorithm view"));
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
