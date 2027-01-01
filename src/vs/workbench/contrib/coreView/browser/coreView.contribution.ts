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
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AiReviewCommandId, ctxAiReviewPending, ctxInAiChat } from '../../aiReview/common/aiReview.js';
import { ILines, neighbourMark } from '../common/coreMarks.js';
import { autoCheckSetting, CoreViewCommandId, ctxCoreMarksShown, ctxCoreViewActive, ctxOnCoreMark, ICoreAcceptedService, ICoreComparisonService, ICoreMarksService, ICoreProjectService, ICoreSymbolMapService, ISymbolMapProgress, SymbolMapState } from '../common/coreView.js';
import { ISymbolFile } from '../common/symbolMap.js';
import { AiViewPane } from './aiViewPane.js';
import { AlgorithmViewPane } from './algorithmViewPane.js';
import { ComparisonViewPane } from './comparisonViewPane.js';
import { CoreAcceptedService } from './coreAcceptedService.js';
import { CoreComparisonService, IFoundBlock } from './coreComparisonService.js';
import { CoreMarkController, orderedMarks, selectedLines } from './coreMarkController.js';
import { CoreMarksService } from './coreMarksService.js';
import { CoreProjectService, ICurrentProject } from './coreProjectService.js';
import { CoreSymbolMapService } from './coreSymbolMapService.js';
import { AiViewInput, AlgorithmViewInput, ComparisonViewInput, CoreViewInput } from './coreViewInput.js';
import { CoreViewPane } from './coreViewPane.js';
import { CoreViewSwitch, showView, shownView, View, viewOrder } from './viewSwitch.js';

registerSingleton(ICoreSymbolMapService, CoreSymbolMapService, InstantiationType.Delayed);
registerSingleton(ICoreMarksService, CoreMarksService, InstantiationType.Delayed);
registerSingleton(ICoreProjectService, CoreProjectService, InstantiationType.Delayed);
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

CommandsRegistry.registerCommand('_coreView.repositoriesChanged', (accessor, repositories: readonly UriComponents[]) => (accessor.get(ICoreProjectService) as CoreProjectService).setRepositories(repositories));
CommandsRegistry.registerCommand('_coreView.project', async (accessor): Promise<ICurrentProject> => {
	const projects = accessor.get(ICoreProjectService) as CoreProjectService;
	await projects.load();
	return projects.forAssistant();
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: CoreViewCommandId.ChooseProject, title: localize2('chooseProject', "Choose the Project for the Views and AI Assist"), f1: true });
	}
	override run(accessor: ServicesAccessor): Promise<void> {
		return accessor.get(ICoreProjectService).choose();
	}
});

// --- switching between the views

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
		const shown = shownView(accessor.get(IEditorGroupsService));
		return showView(accessor, viewOrder[(viewOrder.indexOf(shown) + 1) % viewOrder.length]);
	}
});

function registerShowView(id: CoreViewCommandId, title: ReturnType<typeof localize2>, view: View, menu?: IAction2Options['menu']): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({ id, title, f1: true, menu });
		}
		override run(accessor: ServicesAccessor): Promise<void> {
			return showView(accessor, view);
		}
	});
}
const inChatMenu = { id: MenuId.ViewTitle, group: '1_aiView', when: ContextKeyExpr.equals('view', 'aiAssist.chat') };
registerShowView(CoreViewCommandId.ShowEditor, localize2('showEditor', "Go to Editor View"), 'editor');
registerShowView(CoreViewCommandId.ShowClasses, localize2('showClasses', "Go to Structure View"), 'classes');
registerShowView(CoreViewCommandId.ShowAlgorithms, localize2('showAlgorithms', "Go to Algorithm View"), 'algorithms');
registerShowView(CoreViewCommandId.ShowAi, localize2('showAi', "Go to AI View"), 'ai', inChatMenu);
registerShowView(CoreViewCommandId.ShowComparison, localize2('showComparison', "Go to Comparison View"), 'comparison', { ...inChatMenu, order: 1 });

// Early, so that a window that was closed in one of the views starts as it was.
registerWorkbenchContribution2(CoreViewSwitch.ID, CoreViewSwitch, WorkbenchPhase.BlockRestore);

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
