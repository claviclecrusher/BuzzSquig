/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { getCodeEditor, ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { observableCodeEditor } from '../../../../editor/browser/observableCodeEditor.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { IEditorContribution } from '../../../../editor/common/editorCommon.js';
import { localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorExtensions, EditorsOrder, IEditorFactoryRegistry, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ctxAiReviewPending } from '../../aiReview/common/aiReview.js';
import { CoreViewCommandId, ctxCoreViewActive, ctxOnCoreMark, ICoreAcceptedService, ICoreMarksService, ICoreSymbolMapService } from '../common/coreView.js';
import { ISymbolFile } from '../common/symbolMap.js';
import { CoreAcceptedService } from './coreAcceptedService.js';
import { CoreMarksService } from './coreMarksService.js';
import { CoreSymbolMapService } from './coreSymbolMapService.js';
import { CoreViewInput, coreViewIcon, ICoreViewOptions } from './coreViewInput.js';
import { CoreViewPane } from './coreViewPane.js';

registerSingleton(ICoreSymbolMapService, CoreSymbolMapService, InstantiationType.Delayed);
registerSingleton(ICoreMarksService, CoreMarksService, InstantiationType.Delayed);
registerSingleton(ICoreAcceptedService, CoreAcceptedService, InstantiationType.Delayed);

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(CoreViewPane, CoreViewPane.ID, localize2('coreView', "Class View").value),
	[new SyncDescriptor(CoreViewInput)],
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
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(CoreViewInput.ID, CoreViewSerializer);

// --- for the AI Assist extension

CommandsRegistry.registerCommand('_coreView.symbolMapChanged', (accessor, files: ISymbolFile[]) => (accessor.get(ICoreSymbolMapService) as CoreSymbolMapService).update(files));
CommandsRegistry.registerCommand('_coreView.addMark', (accessor, uri: UriComponents, startLine: number, endLine: number, note?: string) => accessor.get(ICoreMarksService).add(URI.revive(uri), startLine, endLine, note));

// --- switching between the views

function isCoreView(group: IEditorGroup): boolean {
	return group.activeEditor instanceof CoreViewInput;
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: CoreViewCommandId.Toggle,
			title: { ...localize2('toggle', "Switch Between Editor View and Class View"), mnemonicTitle: localize2('toggleMenu', "Editor / &&Class View").value },
			icon: coreViewIcon,
			toggled: ctxCoreViewActive,
			f1: true,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: KeyMod.Alt | KeyCode.KeyQ,
				mac: { primary: KeyMod.WinCtrl | KeyMod.Alt | KeyCode.KeyQ },
			},
			menu: [
				{ id: MenuId.EditorTitle, group: 'navigation', order: -10, when: ctxCoreViewActive.negate() },
				{ id: MenuId.MenubarViewMenu, group: '2_appearance', order: 0 },
			],
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const groups = accessor.get(IEditorGroupsService);
		const editorService = accessor.get(IEditorService);
		const group = groups.activeGroup;
		if (isCoreView(group)) {
			const before = group.getEditors(EditorsOrder.MOST_RECENTLY_ACTIVE).find(editor => !(editor instanceof CoreViewInput));
			if (before) {
				await group.openEditor(before);
			} else {
				await group.closeEditor(CoreViewInput.instance);
			}
			return;
		}
		const editor = getCodeEditor(editorService.activeTextEditorControl);
		const uri = editor?.getModel()?.uri;
		const options: ICoreViewOptions = { pinned: true, ...(uri ? { from: { uri, line: editor?.getPosition()?.lineNumber ?? 1 } } : {}) };
		await group.openEditor(CoreViewInput.instance, options);
	}
});

/** The class view takes the place of all editors: with several groups its own is maximized as long as it is shown. */
class CoreViewSwitch extends Disposable {

	static readonly ID = 'workbench.contrib.coreViewSwitch';

	private _isMaximized = false;

	constructor(
		@IEditorService editorService: IEditorService,
		@IEditorGroupsService private readonly _groups: IEditorGroupsService,
		@IContextKeyService contextKeyService: IContextKeyService,
		// Listens to the decisions from the start.
		@ICoreAcceptedService _acceptedService: ICoreAcceptedService,
	) {
		super();
		const active = ctxCoreViewActive.bindTo(contextKeyService);
		const update = () => {
			const isActive = editorService.activeEditor instanceof CoreViewInput;
			active.set(isActive);
			this._maximize(isActive);
		};
		this._register(editorService.onDidActiveEditorChange(update));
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
			if (pane instanceof CoreViewPane) {
				pane.goToChange(direction);
			}
		}
	});
}
registerGoToChange(CoreViewCommandId.NextChange, localize2('nextChange', "Go to Next AI Change in the Class View"), KeyCode.KeyJ, 'next');
registerGoToChange(CoreViewCommandId.PreviousChange, localize2('previousChange', "Go to Previous AI Change in the Class View"), KeyCode.KeyK, 'previous');

// --- marking code in the editor

function codeEditor(accessor: ServicesAccessor): ICodeEditor | undefined {
	return accessor.get(ICodeEditorService).getFocusedCodeEditor() ?? getCodeEditor(accessor.get(IEditorService).activeTextEditorControl) ?? undefined;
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
		const selection = editor?.getSelection();
		if (uri && selection) {
			// A selection that ends at the start of a line does not mean that line.
			const end = selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber ? selection.endLineNumber - 1 : selection.endLineNumber;
			await accessor.get(ICoreMarksService).add(uri, selection.startLineNumber, end);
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
			await marks.remove(marks.marks.get().filter(mark => isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= selection.endLineNumber && selection.startLineNumber <= mark.endLine).map(mark => mark.id));
		}
	}
});

/** Knows whether the cursor is in marked code. Asking for the marks also makes them visible in the editors. */
class CoreMarkController extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.coreMark';

	constructor(
		editor: ICodeEditor,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ICoreMarksService marksService: ICoreMarksService,
	) {
		super();
		const onMark = ctxOnCoreMark.bindTo(contextKeyService);
		const observable = observableCodeEditor(editor);
		this._register(autorun(reader => {
			const uri = observable.model.read(reader)?.uri;
			const selection = observable.cursorSelection.read(reader);
			onMark.set(!!uri && !!selection && marksService.marks.read(reader).some(mark =>
				isEqual(mark.uri, uri) && !mark.isLost && mark.startLine <= selection.endLineNumber && selection.startLineNumber <= mark.endLine));
		}));
	}
}
registerEditorContribution(CoreMarkController.ID, CoreMarkController, EditorContributionInstantiation.AfterFirstRender);
