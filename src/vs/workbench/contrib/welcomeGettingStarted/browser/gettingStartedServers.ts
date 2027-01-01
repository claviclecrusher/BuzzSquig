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
import { equals as structuralEquals } from '../../../../base/common/objects.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';

/** A host of the SSH configuration, as the built-in extension for SSH reports it. */
interface IServer {
	readonly name: string;
	/** Where it leads to, such as `user@192.168.0.10`. */
	readonly address: string;
	/** The nodes of its Slurm cluster, as they were at the last connection. */
	readonly nodes?: readonly INode[];
}

interface INode {
	readonly name: string;
	/** Who logs in there. Missing for the server itself. */
	readonly user?: string;
	readonly gpus: number;
	readonly cpus: number;
	/** Whether the server is this node itself. */
	readonly isHost: boolean;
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
	/** The nodes of the server whose button was clicked last, below all tiles. */
	private readonly nodes = $('.nodes', { id: 'welcomePage.slurmNodes' });
	private shownNodes: string | undefined;
	private readonly nodesButtons = new Map<string, HTMLElement>();
	private readonly tiles = this._register(new DisposableStore());
	private servers: readonly IServer[] = [];
	private lastRefresh = 0;

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IHoverService private readonly hoverService: IHoverService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();
		append(this.element, $('h2', {}, localize('servers', "Servers")), this.list, this.nodes);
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
		if (refresh !== this.lastRefresh || this._store.isDisposed || equals(servers, this.servers, structuralEquals)) {
			return;
		}
		this.storageService.store(GettingStartedServers.STORAGE_KEY, servers, StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.render(servers);
		this._onDidChange.fire();
	}

	private render(servers: readonly IServer[]): void {
		this.servers = servers;
		this.tiles.clear();
		this.nodesButtons.clear();
		reset(this.list, ...servers.map(server => $('li', {}, ...this.renderServer(server))));
		const cluster = servers.find(({ name, nodes }) => name === this.shownNodes && nodes);
		reset(this.nodes, ...cluster ? [
			$('h3', {}, localize('nodesOf', "Slurm nodes of {0}", cluster.name)),
			$('ul', {}, ...cluster.nodes!.map(node => $('li', {}, this.renderNode(cluster.name, node))))
		] : []);
		this.element.classList.toggle('hidden', !servers.length);
	}

	private renderServer({ name, address, nodes }: IServer): HTMLElement[] {
		const tile = this.renderTile(Codicon.remote, name, address, '_openremotessh.connect', name);
		if (!nodes) {
			return [tile];
		}
		tile.classList.add('has-nodes');
		const isShown = this.shownNodes === name;
		const button = $('button.server-nodes', { 'aria-label': localize('showNodes', "Slurm nodes of {0}", name), 'aria-expanded': String(isShown), 'aria-controls': 'welcomePage.slurmNodes' }, localize('slurmNodes', "Slurm nodes"));
		this.tiles.add(addDisposableListener(button, 'click', () => {
			this.shownNodes = isShown ? undefined : name;
			this.render(this.servers);
			// The button is a new one now
			this.nodesButtons.get(name)?.focus();
			this._onDidChange.fire();
		}));
		this.nodesButtons.set(name, button);
		return [tile, button];
	}

	private renderNode(server: string, { name, user, gpus, cpus, isHost }: INode): HTMLElement {
		const size = gpus ? localize('gpus', "GPU {0}", gpus) : localize('cpus', "CPU {0}", cpus);
		const description = isHost ? localize('thisServer', "{0}, this server", size) : user ? localize('nodeAccount', "account: {0}, {1}", user, size) : size;
		return this.renderTile(Codicon.server, name, description, '_openremotessh.connectToNode', server, name);
	}

	/** A tile that runs `command` with `args` and whether to use a new window. */
	private renderTile(icon: ThemeIcon, name: string, address: string, command: string, ...args: string[]): HTMLElement {
		const tile = $('button.server', { 'aria-label': localize('connectToServer', "Connect to {0}, {1}", name, address) },
			renderIcon(icon),
			$('span.server-name', {}, name),
			$('span.server-address', {}, address));
		this.tiles.add(this.hoverService.setupDelayedHover(tile, {
			content: isMacintosh
				? localize('serverHoverMac', "Connect to {0} ({1}). Hold Cmd to use a new window.", name, address)
				: localize('serverHover', "Connect to {0} ({1}). Hold Ctrl to use a new window.", name, address)
		}));
		this.tiles.add(addDisposableListener(tile, 'click', event => {
			this.commandService.executeCommand(command, ...args, event.ctrlKey || event.metaKey);
		}));
		return tile;
	}
}
