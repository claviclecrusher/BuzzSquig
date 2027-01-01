/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, reset } from '../../../../base/browser/dom.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { getRemoteName } from '../../../../platform/remote/common/remoteHosts.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';

/** The server of this window, as the built-in extension for SSH reports it. */
interface IServerInfo {
	readonly name: string;
	/** Such as `user@192.168.0.10`. */
	readonly address: string;
	readonly os?: string;
	readonly cpus?: number;
	/** In GB. */
	readonly memory?: number;
	readonly gpus: readonly { readonly model: string; readonly count: number }[];
}

/** The server this window is connected to over SSH, below the title. Hidden in other windows and until the server has answered. */
export class GettingStartedServerInfo extends Disposable {

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	readonly element = $('.server-info.hidden');

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
	) {
		super();
		if (getRemoteName(environmentService.remoteAuthority) === 'ssh-remote') {
			this.show();
		}
	}

	private async show(): Promise<void> {
		let info: IServerInfo | undefined;
		try {
			info = await this.commandService.executeCommand<IServerInfo>('_openremotessh.getServerInfo');
		} catch {
			// The extension is missing or disabled.
		}
		if (!info || this._store.isDisposed) {
			return;
		}
		const { name, address, os, cpus, memory, gpus } = info;
		const details = [
			...os ? [os] : [],
			...cpus ? [localize('serverCpus', "CPU {0}", cpus)] : [],
			...memory ? [localize('serverMemory', "Memory {0} GB", memory)] : [],
			...gpus.map(({ model, count }) => count > 1 ? localize('serverGpus', "GPU {0} x{1}", model, count) : localize('serverGpu', "GPU {0}", model)),
		];
		reset(this.element,
			$('p', {}, $('span.server-info-name', {}, name), $('span', {}, address)),
			...details.length ? [$('p', {}, details.join(', '))] : []);
		this.element.classList.remove('hidden');
		this._onDidChange.fire();
	}
}
