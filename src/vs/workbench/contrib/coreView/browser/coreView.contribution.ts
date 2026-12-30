/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { raceTimeout } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { autorun, waitForState } from '../../../../base/common/observable.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { isEqual } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { getCodeEditor, ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ScrollType } from '../../../../editor/common/editorCommon.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, IAction2Options, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { observableConfigValue } from '../../../../platform/observable/common/platformObservableUtils.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { ResourceContextKey } from '../../../common/contextkeys.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorExtensions, EditorsOrder, IEditorFactoryRegistry, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AiReviewCommandId, ctxAiReviewPending, ctxInAiChat } from '../../aiReview/common/aiReview.js';
import { ILines, neighbourMark } from '../common/coreMarks.js';
import { autoCheckSetting, CoreViewCommandId, ctxCoreMarksShown, ctxCoreViewActive, ctxOnCoreMark, ICoreAcceptedService, ICoreComparisonService, ICoreMarksService, ICoreSymbolMapService, ISymbolMapProgress, SymbolMapState } from '../common/coreView.js';
import { ISymbolFile } from '../common/symbolMap.js';
import { AiViewPane } from './aiViewPane.js';
import { AlgorithmViewPane } from './algorithmViewPane.js';
import { ComparisonViewPane } from './comparisonViewPane.js';
import { CoreAcceptedService } from './coreAcceptedService.js';
import { CoreComparisonService, IFoundBlock } from './coreComparisonService.js';
import { CoreMarkController, orderedMarks, selectedLines } from './coreMarkController.js';
import { CoreMarksService } from './coreMarksService.js';
import { CoreSymbolMapService } from './coreSymbolMapService.js';
import { AiViewInput, aiViewIcon, AlgorithmViewInput, algorithmViewIcon, ComparisonViewInput, comparisonViewIcon, CoreViewInput, coreViewIcon, ICoreViewOptions } from './coreViewInput.js';
import { CoreViewPane } from './coreViewPane.js';

registerSingleton(ICoreSymbolMapService, CoreSymbolMapService, InstantiationType.Delayed);
registerSingleton(ICoreMarksService, CoreMarksService, InstantiationType.Delayed);
registerSingleton(ICoreAcceptedService, CoreAcceptedService, InstantiationType.Delayed);
registerSingleton(ICoreComparisonService, CoreComparisonService, InstantiationType.Delayed);

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(CoreViewPane, CoreViewPane.ID, localize2('coreView', "Structure View").value),
	[new SyncDescriptor(CoreViewInput)],
);
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(AlgorithmViewPane, AlgorithmViewPane.ID, localize2('algorithmView', "Algorithm View").value),
	[new SyncDescriptor(AlgorithmViewInput)],
);
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(AiViewPane, AiViewPane.ID, localize2('aiView', "AI View").value),
	[new SyncDescriptor(AiViewInput)],
);
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(ComparisonViewPane, ComparisonViewPane.ID, localize2('comparisonView', "Comparison View").value),
	[new SyncDescriptor(ComparisonViewInput)],
);

class CoreViewSerializer implements IEditorSerializer {
	canSerialize(): boolean {
		return true;
	}
	serialize(): string {
		return '';
	}
	deserialize(_instantiationService: IInstantiationService): EditorInput {
		return CoreViewInput.instance;
	}
}
class AlgorithmViewSerializer extends CoreViewSerializer {
	override deserialize(): EditorInput {
		return AlgorithmViewInput.instance;
	}
}
class AiViewSerializer extends CoreViewSerializer {
	override deserialize(): EditorInput {
		return AiViewInput.instance;
	}
}
class ComparisonViewSerializer extends CoreViewSerializer {
	override deserialize(): EditorInput {
		return ComparisonViewInput.instance;
	}
}
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(AiViewInput.ID, AiViewSerializer);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(ComparisonViewInput.ID, ComparisonViewSerializer);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(CoreViewInput.ID, CoreViewSerializer);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(AlgorithmViewInput.ID, AlgorithmViewSerializer);

// --- for the AI Assist extension

CommandsRegistry.registerCommand('_coreView.symbolMapProgress', (accessor, progress: ISymbolMapProgress) => (accessor.get(ICoreSymbolMapService) as CoreSymbolMapService).setProgress(progress));
CommandsRegistry.registerCommand('_coreView.symbolMapChanged', (accessor, files: ISymbolFile[]) => (accessor.get(ICoreSymbolMapService) as CoreSymbolMapService).update(files));
CommandsRegistry.registerCommand('_coreView.addMark', (accessor, uri: UriComponents, startLine: number, endLine: number, note?: string) => accessor.get(ICoreMarksService).add(URI.revive(uri), startLine, endLine, note));
CommandsRegistry.registerCommand('_coreView.ruleChecked', (accessor, id: string, blocks: readonly IFoundBlock[]) => (accessor.get(ICoreComparisonService) as CoreComparisonService).take(id, blocks));

// --- switching between the views

type View = 'editor' | 'classes' | 'algorithms' | 'ai' | 'comparison';

const viewInputs = { classes: CoreViewInput, algorithms: AlgorithmViewInput, ai: AiViewInput, comparison: ComparisonViewInput };
/** The order in which one key goes through them. */
const viewOrder: readonly View[] = ['editor', 'classes', 'algorithms', 'ai', 'comparison'];

function viewOf(editor: EditorInput | null | undefined): View {
	return viewOrder.find(view => view !== 'editor' && editor instanceof viewInputs[view]) ?? 'editor';
}

function isView(editor: EditorInput | null | undefined): boolean {
	return viewOf(editor) !== 'editor';
}

/** The code the user was at before they left the editor view. */
let origin: ICoreViewOptions['from'];

async function showView(accessor: ServicesAccessor, view: View): Promise<void> {
	const group = accessor.get(IEditorGroupsService).activeGroup;
	if (view === 'editor') {
		const before = group.getEditors(EditorsOrder.MOST_RECENTLY_ACTIVE).find(editor => !isView(editor));
		if (before) {
			await group.openEditor(before);
		} else {
			await group.closeEditors(group.editors.filter(isView));
		}
		return;
	}
	if (!isView(group.activeEditor)) {
		const editor = getCodeEditor(accessor.get(IEditorService).activeTextEditorControl);
		const uri = editor?.getModel()?.uri;
		origin = uri && { uri, line: editor?.getPosition()?.lineNumber ?? 1 };
	}
	const options: ICoreViewOptions = { pinned: true, ...(origin ? { from: origin } : {}) };
	await group.openEditor(viewInputs[view].instance, options);
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: CoreViewCommandId.Toggle,
			title: { ...localize2('toggle', "Switch Between Editor View, Structure View, Algorithm View, AI View and Comparison View"), mnemonicTitle: localize2('toggleMenu', "Editor / &&Structure / Algorithm / AI / Comparison View").value },
			f1: true,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: KeyMod.Alt | KeyCode.KeyQ,
				mac: { primary: KeyMod.WinCtrl | KeyMod.Alt | KeyCode.KeyQ },
			},
			menu: { id: MenuId.MenubarViewMenu, group: '2_appearance', order: 0 },
		});
	}
	override run(accessor: ServicesAccessor): Promise<void> {
		const { activeEditor } = accessor.get(IEditorGroupsService).activeGroup;
		return showView(accessor, viewOrder[(viewOrder.indexOf(viewOf(activeEditor)) + 1) % viewOrder.length]);
	}
});

function registerShowView(id: CoreViewCommandId, title: ReturnType<typeof localize2>, view: View, icon?: ThemeIcon, order = 0, menus: Extract<IAction2Options['menu'], readonly object[]> = []): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id,
				title,
				icon,
				f1: true,
				menu: icon ? [{ id: MenuId.EditorTitle, group: 'navigation', order, when: ctxCoreViewActive.negate() }, ...menus] : [],
			});
		}
		override run(accessor: ServicesAccessor): Promise<void> {
			return showView(accessor, view);
		}
	});
}
registerShowView(CoreViewCommandId.ShowEditor, localize2('showEditor', "Go to Editor View"), 'editor');
registerShowView(CoreViewCommandId.ShowClasses, localize2('showClasses', "Go to Structure View"), 'classes', coreViewIcon, -10);
registerShowView(CoreViewCommandId.ShowAlgorithms, localize2('showAlgorithms', "Go to Algorithm View"), 'algorithms', algorithmViewIcon, -9);
registerShowView(CoreViewCommandId.ShowAi, localize2('showAi', "Go to AI View"), 'ai', aiViewIcon, -8.5, [{ id: MenuId.ViewTitle, group: '1_aiView', when: ContextKeyExpr.equals('view', 'aiAssist.chat') }]);
registerShowView(CoreViewCommandId.ShowComparison, localize2('showComparison', "Go to Comparison View"), 'comparison', comparisonViewIcon, -8.2, [{ id: MenuId.ViewTitle, group: '1_aiView', order: 1, when: ContextKeyExpr.equals('view', 'aiAssist.chat') }]);

/** The views of the whole project take the place of all editors: with several groups their own is maximized as long as they are shown. */
class CoreViewSwitch extends Disposable {

	static readonly ID = 'workbench.contrib.coreViewSwitch';

	private _isMaximized = false;

	constructor(
		@IEditorService editorService: IEditorService,
		@IEditorGroupsService private readonly _groups: IEditorGroupsService,
		@IContextKeyService contextKeyService: IContextKeyService,
		// Listens to the decisions from the start.
		@ICoreAcceptedService _acceptedService: ICoreAcceptedService,
		@ICoreMarksService marksService: ICoreMarksService,
	) {
		super();
		const active = ctxCoreViewActive.bindTo(contextKeyService);
		const update = () => {
			const isActive = isView(editorService.activeEditor);
			active.set(isActive);
			this._maximize(isActive);
		};
		this._register(editorService.onDidActiveEditorChange(update));
		const marksShown = ctxCoreMarksShown.bindTo(contextKeyService);
		this._register(autorun(reader => marksShown.set(marksService.isShown.read(reader))));
		update();
	}

	private _maximize(isActive: boolean): void {
		const { mainPart } = this._groups;
		if (isActive && !this._isMaximized && mainPart.count > 1 && !mainPart.hasMaximizedGroup() && mainPart.groups.includes(this._groups.activeGroup)) {
			this._isMaximized = true;
			mainPart.toggleMaximizeGroup(this._groups.activeGroup);
		} else if (!isActive && this._isMaximized) {
			this._isMaximized = false;
			if (mainPart.hasMaximizedGroup()) {
				mainPart.toggleMaximizeGroup();
			}
		}
	}
}
registerWorkbenchContribution2(CoreViewSwitch.ID, CoreViewSwitch, WorkbenchPhase.AfterRestored);

/** Checks the rules by itself while the user wants that. */
class RuleAutoCheck extends Disposable {

	static readonly ID = 'workbench.contrib.ruleAutoCheck';

	constructor(
		@IConfigurationService configurationService: IConfigurationService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const isOn = observableConfigValue(autoCheckSetting, false, configurationService);
		this._register(autorun(reader => {
			if (isOn.read(reader)) {
				reader.store.add(instantiationService.invokeFunction(accessor => accessor.get(ICoreComparisonService).checkChanges()));
			}
		}));
	}
}
registerWorkbenchContribution2(RuleAutoCheck.ID, RuleAutoCheck, WorkbenchPhase.Eventually);

function registerGoToChange(id: CoreViewCommandId, title: ReturnType<typeof localize2>, key: KeyCode, direction: 'next' | 'previous'): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id,
				title,
				precondition: ContextKeyExpr.and(ctxCoreViewActive, ctxAiReviewPending),
				keybinding: { weight: KeybindingWeight.WorkbenchContrib + 1, when: ctxCoreViewActive, primary: KeyMod.Alt | (isMacintosh ? KeyMod.WinCtrl : 0) | key },
			});
		}
		override run(accessor: ServicesAccessor): void {
			const pane = accessor.get(IEditorService).activeEditorPane;
			if (pane instanceof CoreViewPane || pane instanceof AlgorithmViewPane) {
				pane.goToChange(direction, accessor.get(IContextKeyService).contextMatchesRules(ctxInAiChat));
			} else {
				// The AI view shows no code, and the comparison view only that of the rules: the change is shown in the editor.
				accessor.get(ICommandService).executeCommand(direction === 'next' ? AiReviewCommandId.NextHunk : AiReviewCommandId.PreviousHunk);
			}
		}
	});
}
registerGoToChange(CoreViewCommandId.NextChange, localize2('nextChange', "Go to Next AI Change in the Structure or Algorithm View"), KeyCode.KeyJ, 'next');
registerGoToChange(CoreViewCommandId.PreviousChange, localize2('previousChange', "Go to Previous AI Change in the Structure or Algorithm View"), KeyCode.KeyK, 'previous');

// --- marking code in the editor

function codeEditor(accessor: ServicesAccessor): ICodeEditor | undefined {
	return accessor.get(ICodeEditorService).getFocusedCodeEditor() ?? getCodeEditor(accessor.get(IEditorService).activeTextEditorControl) ?? undefined;
}

/** The lines of the selection. Without one the function around the cursor is meant. */
async function meantLines(editor: ICodeEditor, symbolMap: ICoreSymbolMapService): Promise<ILines | undefined> {
	const uri = editor.getModel()?.uri;
	const line = editor.getPosition()?.lineNumber;
	const lines = selectedLines(editor);
	if (lines || !uri || !line) {
		return lines;
	}
	symbolMap.load();
	await raceTimeout(waitForState(symbolMap.state, state => state !== SymbolMapState.Loading && state !== SymbolMapState.Idle), 5000);
	return isEqual(editor.getModel()?.uri, uri) ? CoreMarkController.get(editor)?.functionAtCursor() ?? { startLine: line, endLine: line } : undefined;
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: CoreViewCommandId.Mark,
			title: localize2('mark', "Mark as Important Code"),
			icon: Codicon.starEmpty,
			f1: true,
			menu: { id: MenuId.EditorContext, group: '1_coreView', order: 1, when: ctxOnCoreMark.negate() },
		});
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const editor = codeEditor(accessor);
		const uri = editor?.getModel()?.uri;
		if (!editor || !uri) {
			return;
		}
		const marks = accessor.get(ICoreMarksService);
		const lines = await meantLines(editor, accessor.get(ICoreSymbolMapService));
		if (lines) {
			await marks.add(uri, lines.startLine, lines.endLine);
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: CoreViewCommandId.Unmark,
			title: localize2('unmark', "No Longer Important Code"),
			icon: Codicon.starFull,
			precondition: ctxOnCoreMark,
			menu: { id: MenuId.EditorContext, group: '1_coreView', order: 1, when: ctxOnCoreMark },
		});
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const editor = codeEditor(accessor);
		const uri = editor?.getModel()?.uri;
		const selection = editor?.getSelection();
		if (uri && selection) {
			const marks = accessor.get(ICoreMarksService);
			const lines = selectedLines(editor!);
			if (lines) {
				await marks.exclude(uri, lines.startLine, lines.endLine);
			} else {
				await marks.remove(marks.marks.get().filter(mark => isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= selection.endLineNumber && selection.startLineNumber <= mark.endLine).map(mark => mark.id));
			}
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: CoreViewCommandId.LinkToRule,
			title: localize2('linkToRule', "Link to a Rule…"),
			f1: true,
			menu: { id: MenuId.EditorContext, group: '1_coreView', order: 2, when: ResourceContextKey.IsFileSystemResource },
		});
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const editor = codeEditor(accessor);
		const uri = editor?.getModel()?.uri;
		const comparison = accessor.get(ICoreComparisonService);
		const quickInputService = accessor.get(IQuickInputService);
		const notificationService = accessor.get(INotificationService);
		const lines = editor && uri && await meantLines(editor, accessor.get(ICoreSymbolMapService));
		if (!uri || !lines) {
			return;
		}
		await comparison.refresh();
		const rules = comparison.rules.get();
		if (!rules.length) {
			notificationService.info(localize('noRules', "The project has no rules yet. Write them into .nazar/rules.md with Edit Rules in the comparison view."));
			return;
		}
		const picked = await quickInputService.pick(rules.map(rule => ({ label: rule.text.replace(/\s+/g, ' '), description: rule.section, id: rule.id })), {
			placeHolder: localize('pickRule', "The rule that lines {0} to {1} belong to", lines.startLine, lines.endLine),
			matchOnDescription: true,
		});
		if (picked) {
			await comparison.link(picked.id, uri, lines.startLine, lines.endLine);
		}
	}
});

registerEditorContribution(CoreMarkController.ID, CoreMarkController, EditorContributionInstantiation.AfterFirstRender);

// --- going through the important code in the editor

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: CoreViewCommandId.ToggleMarks,
			title: localize2('toggleMarks', "Show Important Code"),
			icon: Codicon.starEmpty,
			toggled: { condition: ctxCoreMarksShown, icon: Codicon.starFull, title: localize('hideMarks', "Hide Important Code") },
			f1: true,
			menu: { id: MenuId.EditorTitle, group: 'navigation', order: -8, when: ContextKeyExpr.and(ctxCoreViewActive.negate(), ResourceContextKey.IsFileSystemResource) },
		});
	}
	override run(accessor: ServicesAccessor): void {
		const { isShown } = accessor.get(ICoreMarksService);
		// Adding without a selection needs to know the functions.
		accessor.get(ICoreSymbolMapService).load();
		isShown.set(!isShown.get(), undefined);
	}
});

function registerGoToMark(id: CoreViewCommandId, title: ReturnType<typeof localize2>, key: KeyCode, direction: 'next' | 'previous'): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id,
				title,
				f1: true,
				precondition: ctxCoreViewActive.negate(),
				keybinding: { weight: KeybindingWeight.WorkbenchContrib, when: ContextKeyExpr.and(EditorContextKeys.editorTextFocus, ctxCoreMarksShown), primary: KeyMod.Alt | (isMacintosh ? KeyMod.WinCtrl : 0) | key },
			});
		}
		override async run(accessor: ServicesAccessor): Promise<void> {
			const editorService = accessor.get(IEditorService);
			const marksService = accessor.get(ICoreMarksService);
			await marksService.whenReady();
			const editor = getCodeEditor(editorService.activeTextEditorControl);
			const uri = editor?.getModel()?.uri;
			const mark = neighbourMark(orderedMarks(marksService.marks.get()), uri?.toString(), editor?.getPosition()?.lineNumber ?? 0, direction);
			if (!mark) {
				return;
			}
			const pane = await editorService.openEditor({ resource: mark.uri });
			const target = getCodeEditor(pane?.getControl());
			// Opening the file is what tells where the code is now.
			const placed = marksService.marks.get().find(({ id }) => id === mark.id);
			if (target && placed && !placed.isLost) {
				target.setPosition({ lineNumber: placed.startLine, column: 1 });
				target.revealRangeInCenterIfOutsideViewport(new Range(placed.startLine, 1, placed.endLine, 1), ScrollType.Smooth);
				target.focus();
			}
		}
	});
}
registerGoToMark(CoreViewCommandId.NextMark, localize2('nextMark', "Go to Next Important Code"), KeyCode.Period, 'next');
registerGoToMark(CoreViewCommandId.PreviousMark, localize2('previousMark', "Go to Previous Important Code"), KeyCode.Comma, 'previous');
