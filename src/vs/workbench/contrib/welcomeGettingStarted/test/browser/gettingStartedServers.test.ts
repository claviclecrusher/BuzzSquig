/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { NullHoverService } from '../../../../../platform/hover/test/browser/nullHoverService.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import { GettingStartedServers } from '../../browser/gettingStartedServers.js';

suite('Getting started servers', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('shows a tile for each server, which connects, and shows them at once the next time', async () => {
		let configured: { name: string; address: string }[] | undefined = [{ name: 'lab', address: 'song@10.0.0.5' }, { name: 'gpu', address: 'gpu' }];
		const connected: unknown[][] = [];
		const commandService = new class extends mock<ICommandService>() {
			override async executeCommand<R>(id: string, ...args: unknown[]): Promise<R | undefined> {
				if (id === '_openremotessh.connect') {
					connected.push(args);
					return undefined;
				}
				if (!configured) {
					throw new Error('command not found');
				}
				return configured as R;
			}
		};
		const storageService = store.add(new InMemoryStorageService());
		const create = () => store.add(new GettingStartedServers(commandService, NullHoverService, storageService));
		const servers = create();
		const shown = ({ element } = servers) => element.classList.contains('hidden') ? undefined : Array.from(element.getElementsByTagName('button'), tile => tile.textContent);

		const before = shown();
		await servers.refresh();
		const listed = shown();
		const tiles = servers.element.getElementsByTagName('button');
		tiles[0].click();
		tiles[1].dispatchEvent(new mainWindow.MouseEvent('click', { ctrlKey: true }));
		const atNextStart = shown(create());
		configured = undefined;
		await servers.refresh();

		assert.deepStrictEqual({ before, listed, connected, atNextStart, withoutExtension: shown(), withoutExtensionAtNextStart: shown(create()) }, {
			before: undefined,
			listed: ['labsong@10.0.0.5', 'gpugpu'],
			connected: [['lab', false], ['gpu', true]],
			atNextStart: ['labsong@10.0.0.5', 'gpugpu'],
			withoutExtension: undefined,
			withoutExtensionAtNextStart: undefined,
		});
	});

	test('the nodes of a Slurm cluster open below the tiles, and connect', async () => {
		const connected: unknown[][] = [];
		const nodes = [{ name: 'login', gpus: 1, cpus: 8, isHost: true }, { name: 'ws', user: 'kim', gpus: 0, cpus: 16, isHost: false }];
		const servers = store.add(new GettingStartedServers(new class extends mock<ICommandService>() {
			override async executeCommand<R>(id: string, ...args: unknown[]): Promise<R | undefined> {
				if (id === '_openremotessh.getServers') {
					return [{ name: 'plain', address: 'plain' }, { name: 'cluster', address: 'kim@10.0.0.1', nodes }] as R;
				}
				connected.push([id, ...args]);
				return undefined;
			}
		}, NullHoverService, store.add(new InMemoryStorageService())));
		await servers.refresh();
		const buttons = () => Array.from(servers.element.getElementsByTagName('button'));
		const texts = () => buttons().map(button => button.textContent);

		const closed = texts();
		buttons()[2].click();
		const open = texts();
		buttons()[4].click();
		buttons()[2].click();

		assert.deepStrictEqual({ closed, open, connected, closedAgain: texts() }, {
			closed: ['plainplain', 'clusterkim@10.0.0.1', 'Slurm nodes'],
			open: ['plainplain', 'clusterkim@10.0.0.1', 'Slurm nodes', 'loginGPU 1, this server', 'wsaccount: kim, CPU 16'],
			connected: [['_openremotessh.connectToNode', 'cluster', 'ws', false]],
			closedAgain: ['plainplain', 'clusterkim@10.0.0.1', 'Slurm nodes'],
		});
	});
});
