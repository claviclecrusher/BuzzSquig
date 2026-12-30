/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, IDisposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { basename, isEqual } from '../../../../base/common/resources.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { getCodeEditor, ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize, localize2 } from '../../../../nls.js';
import { ICommandActionTitle } from '../../../../platform/action/common/action.js';
import { Action2, IAction2Options, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorsOrder, isDiffEditorInput } from '../../../common/editor.js';
import { IDecorationData, IDecorationsProvider, IDecorationsService } from '../../../services/decorations/common/decorations.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { getNotebookEditorFromEditorPane, INotebookEditor } from '../../notebook/browser/notebookBrowser.js';
import { CellUri } from '../../notebook/common/notebookCommon.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { AiReviewCommandId, aiReviewOriginalScheme, ctxAiReviewFilePending, ctxAiReviewPending, ctxInAiChat, IAiReviewEdit, IAiReviewFile, IAiReviewNewCell, IAiReviewService, IAiReviewSnapshot, resourceOf } from '../common/aiReview.js';
import { ProjectViewPane } from '../../coreView/browser/projectViewPane.js';
import { CoreViewCommandId, isProjectView } from '../../coreView/common/coreView.js';
import './aiReviewNotebook.contribution.js';
import { AiReviewController } from './aiReviewController.js';
import { AiReviewService } from './aiReviewService.js';

registerSingleton(IAiReviewService, AiReviewService, InstantiationType.Delayed);
registerEditorContribution(AiReviewController.ID, AiReviewController, EditorContributionInstantiation.AfterFirstRender);

// --- commands for the extension that runs the AI

CommandsRegistry.registerCommand('_aiReview.applyEdit', (accessor, uri: UriComponents, edit: IAiReviewEdit) => accessor.get(IAiReviewService).applyEdit(URI.revive(uri), edit));
CommandsRegistry.registerCommand('_aiReview.createFile', (accessor, uri: UriComponents, content: string, by: string, reason?: string) => accessor.get(IAiReviewService).createFile(URI.revive(uri), content, by, reason));
CommandsRegistry.registerCommand('_aiReview.insertCell', (accessor, notebook: UriComponents, cell: IAiReviewNewCell) => accessor.get(IAiReviewService).insertCell(URI.revive(notebook), cell));
CommandsRegistry.registerCommand('_aiReview.removeCell', (accessor, cell: UriComponents, by: string, reason?: string) => accessor.get(IAiReviewService).removeCell(URI.revive(cell), by, reason));
CommandsRegistry.registerCommand('_aiReview.summary', async accessor => {
	const service = accessor.get(IAiReviewService);
	await service.whenReady();
	return service.summary();
});
CommandsRegistry.registerCommand('_aiReview.snapshot', (accessor, uri: UriComponents) => accessor.get(IAiReviewService).snapshot(URI.revive(uri)));
CommandsRegistry.registerCommand('_aiReview.restore', (accessor, uri: UriComponents, snapshot: IAiReviewSnapshot) => accessor.get(IAiReviewService).restore(URI.revive(uri), snapshot));
CommandsRegistry.registerCommand('_aiReview.reveal', (accessor, uri: UriComponents, preserveFocus: boolean) => {
	const service = accessor.get(IAiReviewService);
	const file = service.pendingFiles.get().find(file => isEqual(file.resource, URI.revive(uri))) ?? service.getFile(URI.revive(uri));
	// Nobody asked to leave the structure view, which shows the change as well, or the place where the user types: the next keys would be lost.
	const stays = preserveFocus && (accessor.get(IEditorService).activeEditorPane instanceof ProjectViewPane || isUserTyping(accessor));
	return file && !stays ? openFile(accessor, file, preserveFocus) : undefined;
});

/** Registered by the extension; called with the files that wait for review when they change. */
const extensionListenerCommand = '_aiAssist.onDidChangeReview';

// --- commands for the user

function isInChat(accessor: ServicesAccessor): boolean {
	return accessor.get(IContextKeyService).contextMatchesRules(ctxInAiChat);
}

/** The structure view and the algorithm view show the changes themselves, in code editors of their own. */
function activeProjectView(accessor: ServicesAccessor): Pick<ProjectViewPane<IDisposable>, 'changeEditor'> | undefined {
	const pane = accessor.get(IEditorService).activeEditorPane;
	return pane instanceof ProjectViewPane && isProjectView(pane.getId()) ? pane : undefined;
}

function isUserTyping(accessor: ServicesAccessor): boolean {
	const editor = accessor.get(ICodeEditorService).getFocusedCodeEditor();
	return !!editor?.hasTextFocus() && !!AiReviewController.get(editor)?.isUserTyping;
}

function activeCodeEditor(accessor: ServicesAccessor): ICodeEditor | undefined {
	const view = activeProjectView(accessor);
	return view
		? accessor.get(ICodeEditorService).getFocusedCodeEditor() ?? (isInChat(accessor) ? view.changeEditor : undefined)
		: getCodeEditor(accessor.get(IEditorService).activeTextEditorControl) ?? undefined;
}

/** The file on the disk in the active editor. */
function activeResource(accessor: ServicesAccessor): URI | undefined {
	const uri = activeCodeEditor(accessor)?.getModel()?.uri;
	return uri ? resourceOf(uri) : getNotebookEditorFromEditorPane(accessor.get(IEditorService).activeEditorPane)?.textModel?.uri;
}

/** Opens `file` at its first or last change. */
async function openFile(accessor: ServicesAccessor, file: IAiReviewFile, preserveFocus = false, at: 'first' | 'last' = 'first'): Promise<void> {
	const keepsFocus = !preserveFocus && isInChat(accessor);
	const pane = await accessor.get(IEditorService).openEditor({ resource: file.uri, options: { pinned: true, preserveFocus: preserveFocus || keepsFocus } });
	const hunks = file.hunks.get();
	const hunk = at === 'first' ? hunks[0] : hunks[hunks.length - 1];
	const notebook = getNotebookEditorFromEditorPane(pane);
	if (notebook) {
		await openCell(notebook, file, hunk, preserveFocus);
		return;
	}
	const editor = getCodeEditor(pane?.getControl());
	if (!editor || !hunk) {
		return;
	}
	if (preserveFocus) {
		editor.revealLineInCenterIfOutsideViewport(hunk.modified.startLineNumber);
	} else {
		AiReviewController.get(editor)?.reveal(hunk, keepsFocus);
	}
}

async function openCell(notebook: INotebookEditor, file: IAiReviewFile, hunk: DetailedLineRangeMapping | undefined, preserveFocus: boolean): Promise<void> {
	const cell = notebook.hasModel() ? notebook.getCellByHandle(CellUri.parse(file.uri)?.handle ?? -1) : undefined;
	if (!cell) {
		return;
	}
	const line = hunk?.modified.startLineNumber ?? 1;
	if (preserveFocus) {
		await notebook.revealInCenterIfOutsideViewport(cell);
		return;
	}
	await notebook.focusNotebookCell(cell, 'editor', { focusEditorLine: Math.min(line, cell.textBuffer.getLineCount()) });
	const editor = notebook.codeEditors.find(([other]) => other === cell)?.[1];
	if (editor && hunk) {
		AiReviewController.get(editor)?.reveal(hunk);
	}
}

/** The file with waiting changes after or before the one in the active editor, going around at the end. */
function neighbour(accessor: ServicesAccessor, direction: 'next' | 'previous'): IAiReviewFile | undefined {
	const files = accessor.get(IAiReviewService).pendingFiles.get();
	const uri = activeCodeEditor(accessor)?.getModel()?.uri;
	const index = files.findIndex(file => isEqual(file.uri, uri));
	if (index < 0) {
		return nextInNotebook(accessor, files, direction) ?? (direction === 'next' ? files[0] : files[files.length - 1]);
	}
	const target = files[(index + (direction === 'next' ? 1 : files.length - 1)) % files.length];
	return target === files[index] ? undefined : target;
}

/** With the focus on a cell without changes: the nearest one with changes in the same notebook, else the file next to it. */
function nextInNotebook(accessor: ServicesAccessor, files: readonly IAiReviewFile[], direction: 'next' | 'previous'): IAiReviewFile | undefined {
	const notebook = getNotebookEditorFromEditorPane(accessor.get(IEditorService).activeEditorPane);
	if (!notebook?.hasModel()) {
		return undefined;
	}
	const own = files.filter(file => isEqual(file.resource, notebook.textModel.uri));
	const indexOf = (file: IAiReviewFile) => notebook.textModel.cells.findIndex(cell => isEqual(cell.uri, file.uri));
	const active = notebook.getFocus().start;
	const found = direction === 'next' ? own.find(file => indexOf(file) >= active) : own.findLast(file => indexOf(file) <= active);
	if (found || !own.length) {
		return found;
	}
	const edge = files.indexOf(direction === 'next' ? own[own.length - 1] : own[0]);
	return files[(edge + (direction === 'next' ? 1 : files.length - 1)) % files.length];
}

/** The first pending part of the file on the disk after or before the active one. */
function neighbourFile(accessor: ServicesAccessor, direction: 'next' | 'previous'): IAiReviewFile | undefined {
	const service = accessor.get(IAiReviewService);
	const resources = service.pendingResources.get();
	const active = activeResource(accessor);
	const index = resources.findIndex(uri => isEqual(uri, active));
	const target = index < 0 ? resources[direction === 'next' ? 0 : resources.length - 1] : resources[(index + (direction === 'next' ? 1 : resources.length - 1)) % resources.length];
	return target && !isEqual(target, active) ? service.pendingFiles.get().find(file => isEqual(file.resource, target)) : undefined;
}

const allChangesUri = URI.from({ scheme: 'ai-review-all', path: '/changes' });
const category = localize2('aiReview', "AI Review");
const inPendingFile = ContextKeyExpr.and(EditorContextKeys.editorTextFocus, ctxAiReviewFilePending);
/** In the chat the keys are about the editor beside it. */
const inChatWithPending = ContextKeyExpr.and(ctxInAiChat, ctxAiReviewPending);
const hasPendingFile = ContextKeyExpr.or(ctxAiReviewFilePending, inChatWithPending);
const whenFileKey = ContextKeyExpr.or(inPendingFile, inChatWithPending);
const whenChangeKey = ContextKeyExpr.or(ContextKeyExpr.and(EditorContextKeys.editorTextFocus, ctxAiReviewPending), inChatWithPending);

/** Alt and a letter types a character on macOS, so Ctrl comes with it there. */
function altKey(key: KeyCode, shift = false): number {
	return KeyMod.Alt | (isMacintosh ? KeyMod.WinCtrl : 0) | (shift ? KeyMod.Shift : 0) | key;
}

function register(options: Pick<IAction2Options, 'id' | 'precondition' | 'keybinding'> & { readonly title: ICommandActionTitle }, run: (accessor: ServicesAccessor, uri?: UriComponents) => unknown): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({ ...options, category, f1: true });
		}
		override async run(accessor: ServicesAccessor, uri?: UriComponents): Promise<void> {
			await run(accessor, uri);
		}
	});
}

/** Decides about the change at the cursor. With the cursor elsewhere it goes to the next change first, so that nothing is decided unseen. */
function decideCurrent(accessor: ServicesAccessor, decision: 'accept' | 'reject'): Promise<void> | void {
	const editor = activeCodeEditor(accessor);
	const controller = editor && AiReviewController.get(editor);
	const hunk = controller?.currentHunk();
	const keepsFocus = isInChat(accessor);
	if (controller && hunk) {
		return controller.decide(decision, hunk, keepsFocus);
	}
	if (keepsFocus && activeProjectView(accessor) || !controller?.go('next', true, keepsFocus) && keepsFocus) {
		return goToChange(accessor, 'next');
	}
}

/** Decides about `given` or the file in the active editor. From the chat that can be a file without changes: then it goes to the next one with some. */
function decideFile(accessor: ServicesAccessor, given: UriComponents | undefined, decision: 'accept' | 'reject'): Promise<void> | void {
	const service = accessor.get(IAiReviewService);
	const uri = given ? URI.revive(given) : activeResource(accessor);
	if (!given && isInChat(accessor) && !service.pendingResources.get().some(pending => isEqual(pending, uri))) {
		return goToChange(accessor, 'next');
	}
	return uri && (decision === 'accept' ? service.acceptFile(uri) : service.rejectFile(uri));
}

function goToChange(accessor: ServicesAccessor, direction: 'next' | 'previous'): Promise<void> | void {
	if (activeProjectView(accessor)) {
		return accessor.get(ICommandService).executeCommand(direction === 'next' ? CoreViewCommandId.NextChange : CoreViewCommandId.PreviousChange);
	}
	const editor = activeCodeEditor(accessor);
	const controller = editor && AiReviewController.get(editor);
	const other = neighbour(accessor, direction);
	if (controller?.go(direction, !other, isInChat(accessor))) {
		return;
	}
	if (other) {
		return openFile(accessor, other, false, direction === 'next' ? 'first' : 'last');
	}
}

register({
	id: AiReviewCommandId.AcceptHunk,
	title: localize2('acceptChange', "Accept Change"),
	precondition: hasPendingFile,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenFileKey, primary: altKey(KeyCode.KeyY) },
}, accessor => decideCurrent(accessor, 'accept'));

register({
	id: AiReviewCommandId.RejectHunk,
	title: localize2('rejectChange', "Reject Change"),
	precondition: hasPendingFile,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenFileKey, primary: altKey(KeyCode.KeyN) },
}, accessor => decideCurrent(accessor, 'reject'));

register({
	id: AiReviewCommandId.NextHunk,
	title: localize2('goToNextChange', "Go to Next Change"),
	precondition: ctxAiReviewPending,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenChangeKey, primary: altKey(KeyCode.KeyJ) },
}, accessor => goToChange(accessor, 'next'));

register({
	id: AiReviewCommandId.PreviousHunk,
	title: localize2('goToPreviousChange', "Go to Previous Change"),
	precondition: ctxAiReviewPending,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenChangeKey, primary: altKey(KeyCode.KeyK) },
}, accessor => goToChange(accessor, 'previous'));

register({
	id: AiReviewCommandId.AcceptFile,
	title: localize2('acceptChangesInFile', "Accept All Changes in File"),
	precondition: hasPendingFile,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenFileKey, primary: altKey(KeyCode.KeyY, true) },
}, (accessor, given) => decideFile(accessor, given, 'accept'));

register({
	id: AiReviewCommandId.RejectFile,
	title: localize2('rejectChangesInFile', "Reject All Changes in File"),
	precondition: hasPendingFile,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenFileKey, primary: altKey(KeyCode.KeyN, true) },
}, (accessor, given) => decideFile(accessor, given, 'reject'));

register({
	id: AiReviewCommandId.NextFile,
	title: localize2('goToNextFile', "Go to Next Changed File"),
	precondition: ctxAiReviewPending,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenChangeKey, primary: altKey(KeyCode.KeyJ, true) },
}, accessor => {
	const file = neighbourFile(accessor, 'next');
	return file && openFile(accessor, file);
});

register({
	id: AiReviewCommandId.PreviousFile,
	title: localize2('goToPreviousFile', "Go to Previous Changed File"),
	precondition: ctxAiReviewPending,
	keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: whenChangeKey, primary: altKey(KeyCode.KeyK, true) },
}, accessor => {
	const file = neighbourFile(accessor, 'previous');
	return file && openFile(accessor, file);
});

register({
	id: AiReviewCommandId.AcceptAll,
	title: localize2('acceptAll', "Accept All Changes in All Files"),
	precondition: ctxAiReviewPending,
}, accessor => accessor.get(IAiReviewService).acceptAll());

register({
	id: AiReviewCommandId.RejectAll,
	title: localize2('rejectAll', "Reject All Changes in All Files"),
	precondition: ctxAiReviewPending,
}, accessor => accessor.get(IAiReviewService).rejectAll());

register({
	id: AiReviewCommandId.ToggleDiff,
	title: localize2('openFileDiff', "Open Changes of File Side by Side"),
	precondition: ctxAiReviewFilePending,
}, async accessor => {
	const uri = activeCodeEditor(accessor)?.getModel()?.uri;
	const file = uri && accessor.get(IAiReviewService).getFile(uri);
	if (file) {
		await accessor.get(IEditorService).openEditor({
			original: { resource: file.original.uri },
			modified: { resource: file.uri },
			label: localize('fileDiffTitle', "{0} (AI Changes)", basename(file.uri)),
			options: { pinned: true },
		});
	}
});

register({
	id: AiReviewCommandId.ReviewAll,
	title: localize2('reviewAll', "Review All Changes Side by Side"),
	precondition: ctxAiReviewPending,
}, async accessor => {
	await accessor.get(IEditorService).openEditor({
		multiDiffSource: allChangesUri,
		resources: accessor.get(IAiReviewService).pendingFiles.get().map(file => ({
			original: { resource: file.original.uri },
			modified: { resource: file.uri },
		})),
		label: localize('allChangesTitle', "AI Changes"),
		options: { pinned: true },
	});
});

// --- outside the editor

/** Tells the rest of the window, and the extension, what waits for review. */
class AiReviewStatus extends Disposable implements IDecorationsProvider {

	static readonly ID = 'workbench.contrib.aiReviewStatus';

	readonly label = localize('decorations', "AI Changes");
	private readonly _onDidChange = this._register(new Emitter<readonly URI[]>());
	readonly onDidChange = this._onDidChange.event;
	private _decorated: readonly URI[] = [];

	private readonly _statusEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());

	constructor(
		@IAiReviewService private readonly _reviewService: IAiReviewService,
		@IStatusbarService statusbarService: IStatusbarService,
		@IDecorationsService decorationsService: IDecorationsService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ICommandService commandService: ICommandService,
		@ILogService logService: ILogService,
		@IEditorService editorService: IEditorService,
	) {
		super();
		const pending = ctxAiReviewPending.bindTo(contextKeyService);
		this._register(decorationsService.registerDecorationsProvider(this));

		this._register(autorun(reader => {
			const files = this._reviewService.pendingFiles.read(reader);
			pending.set(files.length > 0);

			const before = this._decorated;
			this._decorated = this._reviewService.pendingResources.read(reader);
			this._onDidChange.fire([...before, ...this._decorated]);

			if (!files.length) {
				this._statusEntry.clear();
				return;
			}
			const text = this._decorated.length === 1 ? localize('statusOne', "Review 1 File") : localize('status', "Review {0} Files", this._decorated.length);
			const entry = {
				name: localize('statusName', "AI Changes"),
				text: `$(sparkle) ${text}`,
				ariaLabel: text,
				tooltip: localize('statusTip', "Go to the AI changes that wait to be accepted or rejected"),
				command: AiReviewCommandId.NextHunk,
			};
			if (this._statusEntry.value) {
				this._statusEntry.value.update(entry);
			} else {
				this._statusEntry.value = statusbarService.addEntry(entry, 'status.aiReview', StatusbarAlignment.RIGHT, 100);
			}
		}));

		// A side by side view has nothing to show once its changes are decided.
		this._register(autorun(reader => {
			const pendingOriginals = new Set(this._reviewService.pendingFiles.read(reader).map(file => file.original.uri.toString()));
			const decided = editorService.getEditors(EditorsOrder.SEQUENTIAL).filter(({ editor }) => {
				if (isDiffEditorInput(editor)) {
					const original = editor.original.resource;
					return original?.scheme === aiReviewOriginalScheme && !pendingOriginals.has(original.toString());
				}
				return !pendingOriginals.size && isEqual(editor.resource, allChangesUri);
			});
			if (decided.length) {
				editorService.closeEditors(decided, { preserveFocus: true });
			}
		}));

		this._register(autorun(reader => {
			const summary = this._reviewService.summary(reader);
			if (CommandsRegistry.getCommand(extensionListenerCommand)) {
				commandService.executeCommand(extensionListenerCommand, summary).catch(error => logService.warn('[aiReview]', error));
			}
		}));
	}

	provideDecorations(uri: URI): IDecorationData | undefined {
		return this._decorated.some(decorated => isEqual(decorated, uri))
			? { letter: 'AI', tooltip: localize('decorationTip', "AI changes wait for review"), weight: 5 }
			: undefined;
	}
}

registerWorkbenchContribution2(AiReviewStatus.ID, AiReviewStatus, WorkbenchPhase.AfterRestored);
