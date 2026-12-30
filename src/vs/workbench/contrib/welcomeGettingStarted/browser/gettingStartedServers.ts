/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, reset } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { equals } from '../../../../base/common/arrays.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';

/** A host of the SSH configuration, as the built-in extension for SSH reports it. */
interface IServer {
	readonly name: string;
	/** Where it leads to, such as `user@192.168.0.10`. */
	readonly address: string;
}

/**
 * The servers of the SSH configuration, each a tile that connects with one click. Hidden while there are none.
 * Shows the servers of the last time until the extension, which starts after the window, has read the configuration.
 */
export class GettingStartedServers extends Disposable {
	private static readonly STORAGE_KEY = 'workbench.welcomePage.servers';

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	readonly element = $('.servers.hidden');
	private readonly list = $('ul');
	private readonly tiles = this._register(new DisposableStore());
	private servers: readonly IServer[] = [];
	private lastRefresh = 0;

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IHoverService private readonly hoverService: IHoverService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();
		append(this.element, $('h2', {}, localize('servers', "Servers")), this.list);
		this.render(this.storageService.getObject<readonly IServer[]>(GettingStartedServers.STORAGE_KEY, StorageScope.APPLICATION, []));
	}

	/** Reads the SSH configuration again. */
	async refresh(): Promise<void> {
		const refresh = ++this.lastRefresh;
		let servers: readonly IServer[];
		try {
			servers = await this.commandService.executeCommand<readonly IServer[]>('_openremotessh.getServers') ?? [];
		} catch {
			// The extension is missing or disabled, or the configuration cannot be read.
			servers = [];
		}
		if (refresh !== this.lastRefresh || this._store.isDisposed || equals(servers, this.servers, (a, b) => a.name === b.name && a.address === b.address)) {
			return;
		}
		this.storageService.store(GettingStartedServers.STORAGE_KEY, servers, StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.render(servers);
		this._onDidChange.fire();
	}

	private render(servers: readonly IServer[]): void {
		this.servers = servers;
		this.tiles.clear();
		reset(this.list, ...servers.map(server => $('li', {}, this.renderServer(server))));
		this.element.classList.toggle('hidden', !servers.length);
	}

	private renderServer({ name, address }: IServer): HTMLElement {
		const tile = $('button.server', { 'aria-label': localize('connectToServer', "Connect to {0}, {1}", name, address) },
			renderIcon(Codicon.remote),
			$('span.server-name', {}, name),
			$('span.server-address', {}, address));
		this.tiles.add(this.hoverService.setupDelayedHover(tile, {
			content: isMacintosh
				? localize('serverHoverMac', "Connect to {0} ({1}). Hold Cmd to use a new window.", name, address)
				: localize('serverHover', "Connect to {0} ({1}). Hold Ctrl to use a new window.", name, address)
		}));
		this.tiles.add(addDisposableListener(tile, 'click', event => {
			this.commandService.executeCommand('_openremotessh.connect', name, event.ctrlKey || event.metaKey);
		}));
		return tile;
	}
}
