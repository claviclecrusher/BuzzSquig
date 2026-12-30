/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, Dimension, DisposableResizeObserver, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable, DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IEditorGroupView } from '../../../browser/parts/editor/editor.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IAgentsModeService } from '../../../services/agentsMode/common/agentsMode.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { ILifecycleService, LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { GettingStartedPage } from './gettingStarted.js';
import { GettingStartedEditorOptions, GettingStartedInput } from './gettingStartedInput.js';

/**
 * The start page as the content of an editor group without editors. It is no editor itself, so a
 * walkthrough opens as an editor.
 */
class StartPage extends GettingStartedPage {

	protected override openWalkthrough(categoryId: string): void {
		const options: GettingStartedEditorOptions = { selectedCategory: categoryId, pinned: true };
		this.group.openEditor(new GettingStartedInput(options), options).catch(onUnexpectedError);
	}
}

/**
 * Shows the start page in the editor area of the main window as long as no editor is open there. An
 * empty group next to other groups keeps its watermark.
 */
export class StartPageContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.startPage';

	private readonly page = this._register(new MutableDisposable<IDisposable>());
	private pageGroup: IEditorGroupView | undefined;

	/** Waits for the current change to end, such as an editor that is replaced by another one. */
	private readonly showScheduler = this._register(new RunOnceScheduler(() => this.show(), 0));

	constructor(
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
		@IEditorService editorService: IEditorService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IAgentsModeService private readonly agentsModeService: IAgentsModeService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@ILifecycleService lifecycleService: ILifecycleService,
	) {
		super();

		if (environmentService.skipWelcome) {
			return;
		}

		// As soon as the editors of the last time are back. Contributions of that phase are created one by one
		// when the window is idle, which would leave the editor area empty for about a second.
		lifecycleService.when(LifecyclePhase.Restored).then(() => {
			if (!this._store.isDisposed) {
				this.start(editorService);
			}
		});
	}

	private start(editorService: IEditorService): void {
		const { editorGroupsService, agentsModeService } = this;
		this._register(editorGroupsService.mainPart.onDidAddGroup(() => this.update()));
		this._register(editorGroupsService.mainPart.onDidRemoveGroup(() => this.update()));
		this._register(editorService.onDidEditorsChange(() => this.update()));
		this._register(agentsModeService.onDidChange(() => this.update()));
		this.update();
	}

	private getEmptyGroup(): IEditorGroupView | undefined {
		const groups = this.editorGroupsService.mainPart.groups;
		return groups.length === 1 && groups[0].isEmpty && !this.agentsModeService.isActive ? groups[0] as IEditorGroupView : undefined;
	}

	private update(): void {
		const group = this.getEmptyGroup();
		if (group && group === this.pageGroup) {
			return;
		}
		this.page.clear();
		this.pageGroup = undefined;
		if (group) {
			this.showScheduler.schedule();
		} else {
			this.showScheduler.cancel();
		}
	}

	private show(): void {
		const group = this.getEmptyGroup();
		if (group) {
			this.pageGroup = group;
			this.page.value = this.createPage(group);
		}
	}

	protected createPage(group: IEditorGroupView): IDisposable {
		const store = new DisposableStore();
		const container = $('.start-page');
		group.element.appendChild(container);
		group.element.classList.add('has-start-page');
		store.add(toDisposable(() => {
			container.remove();
			group.element.classList.remove('has-start-page');
		}));

		// A double click on the empty area opens a new file, one on a button of the page does not
		store.add(addDisposableListener(container, EventType.DBLCLICK, e => {
			if (isHTMLElement(e.target) && e.target.closest('button, a, [role="button"], [x-dispatch]')) {
				e.stopPropagation();
			}
		}));

		const page = store.add(this.instantiationService.createInstance(StartPage, group));
		page.create(container);
		page.setVisible(true);
		const layout = () => page.layout(new Dimension(container.clientWidth, container.clientHeight));
		const resizeObserver = store.add(new DisposableResizeObserver('StartPage', layout, getWindow(container)));
		store.add(resizeObserver.observe(container));
		page.setInput(store.add(new GettingStartedInput({})), undefined, {}, CancellationToken.None).then(() => {
			if (!store.isDisposed) {
				layout();
			}
		}, onUnexpectedError);

		return store;
	}
}
