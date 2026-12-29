/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IUpdate, IUpdateService, State, StateType } from '../../../../platform/update/common/update.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { INativeWorkbenchEnvironmentService } from '../../../services/environment/electron-browser/environmentService.js';
import { IHostService } from '../../../services/host/browser/host.js';

const PROMPT_SHOWN_KEY = 'update/promptShown';

/**
 * Asks at the bottom of the window whether to update, when a newer version was found. "Later" lasts until the
 * next start: the update stays available in the title bar and the menu, and other windows do not ask again.
 */
export class UpdatePromptContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.updatePrompt';

	private readonly prompt = this._register(new MutableDisposable());

	constructor(
		@IUpdateService private readonly updateService: IUpdateService,
		@INotificationService private readonly notificationService: INotificationService,
		@IStorageService private readonly storageService: IStorageService,
		@IHostService private readonly hostService: IHostService,
		@IProductService private readonly productService: IProductService,
		@INativeWorkbenchEnvironmentService private readonly environmentService: INativeWorkbenchEnvironmentService,
	) {
		super();

		this._register(updateService.onStateChange(state => this.onStateChange(state)));
		// The check may have ended before this window was ready
		this.onStateChange(updateService.state);
	}

	private async onStateChange(state: State): Promise<void> {
		if (state.type !== StateType.AvailableForDownload) {
			this.prompt.clear();
			return;
		}

		if (!await this.hostService.hadLastFocus() || this._store.isDisposed || this.updateService.state !== state) {
			return;
		}

		// The process id of the application tells one start from the next
		const shown = `${this.environmentService.mainPid}/${state.update.version}`;
		if (this.storageService.get(PROMPT_SHOWN_KEY, StorageScope.APPLICATION) === shown) {
			return;
		}
		this.storageService.store(PROMPT_SHOWN_KEY, shown, StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.show(state.update);
	}

	private show(update: IUpdate): void {
		const handle = this.notificationService.prompt(
			Severity.Info,
			localize('updatePrompt.message', "A new version of {0} is available: {1}, build {2} of {3}. {0} restarts when the update is installed.",
				this.productService.nameShort, update.productVersion, update.version.substring(0, 8), new Date(update.timestamp!).toLocaleDateString()),
			[
				{ label: localize('updatePrompt.update', "Update"), run: () => this.updateService.downloadUpdate(true) },
				{ label: localize('updatePrompt.later', "Later"), run: () => { } }
			],
			{ sticky: true }
		);
		this.prompt.value = toDisposable(() => handle.close());
	}
}

registerWorkbenchContribution2(UpdatePromptContribution.ID, UpdatePromptContribution, WorkbenchPhase.AfterRestored);
