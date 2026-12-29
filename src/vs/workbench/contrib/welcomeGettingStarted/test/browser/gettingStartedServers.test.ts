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
import { GettingStartedServers } from '../../browser/gettingStartedServers.js';

suite('Getting started servers', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('shows a tile for each server, which connects', async () => {
		let configured: { name: string; address: string }[] | undefined = [{ name: 'lab', address: 'song@10.0.0.5' }, { name: 'gpu', address: 'gpu' }];
		const connected: unknown[][] = [];
		const servers = store.add(new GettingStartedServers(new class extends mock<ICommandService>() {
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
		}, NullHoverService));
		const shown = () => servers.element.classList.contains('hidden') ? undefined : Array.from(servers.element.getElementsByTagName('button'), tile => tile.textContent);

		const before = shown();
		await servers.refresh();
		const listed = shown();
		const tiles = servers.element.getElementsByTagName('button');
		tiles[0].click();
		tiles[1].dispatchEvent(new mainWindow.MouseEvent('click', { ctrlKey: true }));
		configured = undefined;
		await servers.refresh();

		assert.deepStrictEqual({ before, listed, connected, withoutExtension: shown() }, {
			before: undefined,
			listed: ['labsong@10.0.0.5', 'gpugpu'],
			connected: [['lab', false], ['gpu', true]],
			withoutExtension: undefined,
		});
	});
});
