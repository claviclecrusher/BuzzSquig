/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { deepStrictEqual } from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { applyRunLocation } from '../../browser/terminalRunLocation.js';

suite('Terminal run location', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('only plain new terminals start at the chosen place', () => {
		const node = { name: 'node01', executable: 'ssh', args: ['-t', 'node01'] };
		const changed = [
			{},
			{ cwd: '/project', name: 'Training' },
			{ executable: '/bin/zsh' },
			{ type: 'Task' as const },
			{ isFeatureTerminal: true },
		].map(config => {
			const { name, executable, args } = applyRunLocation(config, node);
			return { name, executable, args };
		});
		const plain = { name: undefined, executable: undefined, args: undefined };
		deepStrictEqual({ changed, without: applyRunLocation({ name: 'a' }, undefined) }, {
			changed: [
				{ name: 'node01', executable: 'ssh', args: ['-t', 'node01'] },
				{ name: 'Training', executable: 'ssh', args: ['-t', 'node01'] },
				{ ...plain, executable: '/bin/zsh' },
				plain,
				plain,
			],
			without: { name: 'a' },
		});
	});
});
