/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { GettingStartedServerInfo } from '../../browser/gettingStartedServerInfo.js';

suite('Getting started server info', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	async function shown(remoteAuthority: string | undefined, info: unknown): Promise<(string | null)[] | undefined> {
		const { element } = store.add(new GettingStartedServerInfo(new class extends mock<ICommandService>() {
			override async executeCommand<R>(): Promise<R | undefined> {
				return info as R;
			}
		}, new class extends mock<IWorkbenchEnvironmentService>() {
			override readonly remoteAuthority = remoteAuthority;
		}));
		await timeout(0);
		return element.classList.contains('hidden') ? undefined : Array.from(element.getElementsByTagName('p'), line => line.textContent);
	}

	test('shows the server of a window over SSH', async () => {
		const info = { name: 'nims', address: 'kim@10.10.10.1', os: 'Ubuntu 22.04.5 LTS', cpus: 64, memory: 252, gpus: [{ model: 'RTX A6000', count: 2 }, { model: 'Tesla T4', count: 1 }] };
		assert.deepStrictEqual({
			ssh: await shown('ssh-remote+nims', info),
			onlyTheAddress: await shown('ssh-remote+nims', { name: 'nims', address: 'kim@10.10.10.1', gpus: [] }),
			notRead: await shown('ssh-remote+nims', undefined),
			otherRemote: await shown('wsl+ubuntu', info),
			local: await shown(undefined, info),
		}, {
			ssh: ['nimskim@10.10.10.1', 'Ubuntu 22.04.5 LTS, CPU 64, Memory 252 GB, GPU RTX A6000 x2, GPU Tesla T4'],
			onlyTheAddress: ['nimskim@10.10.10.1'],
			notRead: undefined,
			otherRemote: undefined,
			local: undefined,
		});
	});
});
