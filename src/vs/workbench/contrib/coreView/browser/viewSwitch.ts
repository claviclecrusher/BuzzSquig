/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import './media/coreView.css';
import { $, addDisposableListener, append, EventType } from '../../../../base/browser/dom.js';
import { BaseActionViewItem, IBaseActionViewItemOptions } from '../../../../base/browser/ui/actionbar/actionViewItems.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { IAction } from '../../../../base/common/actions.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, IObservable, observableValue } from '../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { getCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { localize, localize2 } from '../../../../nls.js';
import { IActionViewItemService } from '../../../../platform/actions/browser/actionViewItemService.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { WorkspaceFolderCountContext } from '../../../common/contextkeys.js';
import { EditorsOrder } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IAiReviewService } from '../../aiReview/common/aiReview.js';
import { CoreViewCommandId, ctxCoreMarksShown, ctxCoreViewActive, ICoreAcceptedService, ICoreMarksService } from '../common/coreView.js';
import { AiViewInput, aiViewIcon, AlgorithmViewInput, algorithmViewIcon, ComparisonViewInput, comparisonViewIcon, CoreViewInput, coreViewIcon, ICoreViewOptions } from './coreViewInput.js';

export type View = 'editor' | 'classes' | 'algorithms' | 'ai' | 'comparison';

const viewInputs = { classes: CoreViewInput, algorithms: AlgorithmViewInput, ai: AiViewInput, comparison: ComparisonViewInput };
/** The order in which one key goes through them. */
export const viewOrder: readonly View[] = ['editor', 'classes', 'algorithms', 'ai', 'comparison'];

function viewOf(editor: EditorInput | null | undefined): View {
	return viewOrder.find(view => view !== 'editor' && editor instanceof viewInputs[view]) ?? 'editor';
}

function isView(editor: EditorInput | null | undefined): boolean {
	return viewOf(editor) !== 'editor';
}

/** The view that the main window shows. */
export function shownView({ mainPart }: IEditorGroupsService): View {
	return viewOf(mainPart.activeGroup.activeEditor);
}

/** The code the user was at before they left the editor view. */
let origin: ICoreViewOptions['from'];
/** The editor they were in. A file with unsaved changes opens by itself behind a view, and is then more recent. */
let left: EditorInput | undefined;

export async function showView(accessor: ServicesAccessor, view: View): Promise<void> {
	const group = accessor.get(IEditorGroupsService).mainPart.activeGroup;
	if (view === 'editor') {
		const editors = group.getEditors(EditorsOrder.MOST_RECENTLY_ACTIVE).filter(editor => !isView(editor));
		const before = editors.find(editor => editor === left) ?? editors[0];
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
		// What is shown of a deleted file is not the file.
		origin = uri && { uri: accessor.get(IAiReviewService).getFile(uri)?.uri ?? uri, line: editor?.getPosition()?.lineNumber ?? 1 };
		left = group.activeEditor ?? undefined;
	}
	const options: ICoreViewOptions = { pinned: true, ...(origin ? { from: origin } : {}) };
	await group.openEditor(viewInputs[view].instance, options);
}

const switchId = 'coreView.switch';

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: switchId,
			title: localize2('views', "Views"),
			f1: false,
			menu: { id: MenuId.TitleBarViews, when: WorkspaceFolderCountContext.notEqualsTo(0) },
		});
	}
	override run(): void { }
});

/** The buttons of the views in the title bar. */
class ViewSwitchItem extends BaseActionViewItem {

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions,
		private readonly _shown: IObservable<View>,
		@ICommandService private readonly _commandService: ICommandService,
		@IHoverService private readonly _hoverService: IHoverService,
	) {
		super(undefined, action, options);
	}

	override render(container: HTMLElement): void {
		this.element = container;
		const views = append(container, $('.core-view-switch', { role: 'group', 'aria-label': this.action.label }));
		const add = (view: View, command: CoreViewCommandId, icon: ThemeIcon, label: string, tip: string) => {
			const button = append(views, $<HTMLButtonElement>('button', { type: 'button', 'aria-label': tip }));
			append(button, renderIcon(icon));
			append(button, $('span')).textContent = label;
			this._register(this._hoverService.setupDelayedHover(button, { content: tip }));
			this._register(addDisposableListener(button, EventType.CLICK, () => {
				if (this._shown.get() !== view) {
					this._commandService.executeCommand(command);
				}
			}));
			this._register(autorun(reader => button.setAttribute('aria-pressed', String(this._shown.read(reader) === view))));
		};
		add('editor', CoreViewCommandId.ShowEditor, Codicon.files, localize('editorView', "Editor"), localize('toEditorView', "Go to the editor view: the files and their code"));
		add('classes', CoreViewCommandId.ShowClasses, coreViewIcon, localize('structure', "Structure"), localize('toStructureView', "Go to the structure view: folders, files, classes and their calls"));
		add('algorithms', CoreViewCommandId.ShowAlgorithms, algorithmViewIcon, localize('algorithm', "Algorithm"), localize('toAlgorithmView', "Go to the algorithm view: only the important code and the AI changes"));
		add('ai', CoreViewCommandId.ShowAi, aiViewIcon, localize('ai', "AI"), localize('toAiView', "Go to the AI view: what the AI decided, and why"));
		add('comparison', CoreViewCommandId.ShowComparison, comparisonViewIcon, localize('comparison', "Comparison"), localize('toComparisonView', "Go to the comparison view: the rules of the project next to their code"));
	}
}

/** Whether the side bar was there when the user left the editor view. Only while another view is shown. */
const sideBarKey = 'coreView.editorViewHasSideBar';

/**
 * Makes the window that of a view. The files with their tabs, the activity bar and the side bar belong to the editor view.
 * The other views take the place of all of them, and of all editor groups.
 */
export class CoreViewSwitch extends Disposable {

	static readonly ID = 'workbench.contrib.coreViewSwitch';

	private readonly _shown = observableValue<View>(this, 'editor');
	private readonly _withoutTabs = this._register(new MutableDisposable());
	private _isMaximized = false;

	constructor(
		@IEditorService editorService: IEditorService,
		@IEditorGroupsService private readonly _groups: IEditorGroupsService,
		@IWorkbenchLayoutService private readonly _layoutService: IWorkbenchLayoutService,
		@IStorageService private readonly _storageService: IStorageService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IContextKeyService contextKeyService: IContextKeyService,
		// Listens to the decisions from the start.
		@ICoreAcceptedService _acceptedService: ICoreAcceptedService,
		@ICoreMarksService marksService: ICoreMarksService,
	) {
		super();
		this._register(actionViewItemService.register(MenuId.TitleBarViews, switchId, (action, options) => instantiationService.createInstance(ViewSwitchItem, action, options, this._shown)));
		const marksShown = ctxCoreMarksShown.bindTo(contextKeyService);
		this._register(autorun(reader => marksShown.set(marksService.isShown.read(reader))));

		const active = ctxCoreViewActive.bindTo(contextKeyService);
		const update = () => {
			active.set(isView(editorService.activeEditor));
			this._update();
		};
		// Before that the editors of the last time are not there yet.
		_groups.mainPart.whenReady.then(() => {
			if (this._store.isDisposed) {
				return;
			}
			update();
			this._register(Event.any<unknown>(editorService.onDidActiveEditorChange, editorService.onDidVisibleEditorsChange, _layoutService.onDidChangeZenMode)(update));
			this._register(_layoutService.onDidChangePartVisibility(({ partId, visible }) => {
				// Whoever asks for the files, the search or git gets the view where they are.
				if (partId === Parts.SIDEBAR_PART && visible && shownView(_groups) !== 'editor' && !_layoutService.isZenModeActive()) {
					instantiationService.invokeFunction(showView, 'editor');
				}
			}));
		});
	}

	private _update(): void {
		const { mainPart } = this._groups;
		const shown = shownView(this._groups);
		const isActive = shown !== 'editor';
		this._shown.set(shown, undefined);

		// A view that was left is no tab between the files.
		for (const group of mainPart.groups) {
			const left = group.editors.filter(editor => isView(editor) && !(group === mainPart.activeGroup && editor === group.activeEditor));
			if (left.length) {
				group.closeEditors(left, { preserveFocus: true });
			}
		}
		if (!isActive) {
			this._withoutTabs.clear();
		} else if (!this._withoutTabs.value) {
			this._withoutTabs.value = mainPart.enforcePartOptions({ showTabs: 'none', editorActionsLocation: 'hidden' });
		}
		this._maximize(isActive);
		// Zen mode hides both itself, and brings back what it hid.
		if (!this._layoutService.isZenModeActive()) {
			this._layoutService.setActivityBarSuppressed(isActive);
			this._hideSideBar(isActive);
		}
	}

	private _hideSideBar(isActive: boolean): void {
		const hadSideBar = this._storageService.getBoolean(sideBarKey, StorageScope.WORKSPACE);
		const isVisible = this._layoutService.isVisible(Parts.SIDEBAR_PART);
		if (isActive) {
			if (hadSideBar === undefined || isVisible) {
				this._storageService.store(sideBarKey, isVisible, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
			if (isVisible) {
				this._layoutService.setPartHidden(true, Parts.SIDEBAR_PART);
			}
		} else if (hadSideBar !== undefined) {
			this._storageService.remove(sideBarKey, StorageScope.WORKSPACE);
			if (hadSideBar && !isVisible) {
				this._layoutService.setPartHidden(false, Parts.SIDEBAR_PART);
			}
		}
	}

	private _maximize(isActive: boolean): void {
		const { mainPart } = this._groups;
		if (isActive && !this._isMaximized && mainPart.count > 1 && !mainPart.hasMaximizedGroup()) {
			this._isMaximized = true;
			mainPart.toggleMaximizeGroup(mainPart.activeGroup);
		} else if (!isActive && this._isMaximized) {
			this._isMaximized = false;
			if (mainPart.hasMaximizedGroup()) {
				mainPart.toggleMaximizeGroup();
			}
		}
	}
}
