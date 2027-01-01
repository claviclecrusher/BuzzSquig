/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { conflictsOf, IMergeBreak, IMergeConflict, IMergeSession, keepDecisions, resultsOf } from '../../common/gitMerge.js';

suite('Git merge', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const session: IMergeSession = {
		id: 's', root: '/r', kind: 'remote', branch: 'main', upstream: 'origin/main', ahead: 1, behind: 1, hasUncommitted: false, merged: [],
		files: [
			{ path: 'a.py', hasMine: true, hasRemote: true, parts: [{ text: '1\n2\n3\n' }, { mine: 'm\nm\n', remote: 'r\n' }, { text: 'call()\n' }, { mine: 'm\n', remote: '' }] },
			{ path: 'gone.py', hasMine: false, hasRemote: true },
		],
	};
	const decide = (conflicts: readonly IMergeConflict[]) => conflicts.map((conflict): IMergeConflict => ({ ...conflict, decision: conflict.part ? { choice: 'edited', content: { text: 'x' } } : { choice: 'remote', content: { side: 'remote' } } }));
	const fix = (path: string, find: string, choice: 'proposal' | 'keep'): IMergeBreak => ({ id: path, path, line: 1, find, replace: 'new()', problem: '', reason: '', decision: { choice, text: 'new()' } });

	test('places of conflicts', () => {
		assert.deepStrictEqual(conflictsOf(session).map(({ id, part }) => [id, part?.line, part?.before, part?.after]), [['0.1', 4, '2\n3\n', 'call()\n'], ['0.3', 7, 'call()\n', ''], ['1', undefined, undefined, undefined]]);
	});

	test('results', () => {
		const conflicts = decide(conflictsOf(session));
		assert.deepStrictEqual(resultsOf(session, conflicts, [], new Map()), [{ path: 'a.py', text: '1\n2\n3\nx\ncall()\nx\n' }, { path: 'gone.py', side: 'remote' }]);
		assert.deepStrictEqual(resultsOf(session, conflicts, [fix('a.py', 'call()', 'proposal'), fix('b.py', 'old()', 'proposal'), fix('c.py', 'old()', 'keep')], new Map([['b.py', '# b\nold()\n']])), [
			{ path: 'a.py', text: '1\n2\n3\nx\nnew()\nx\n' }, { path: 'gone.py', side: 'remote' }, { path: 'b.py', text: '# b\nnew()\n' },
		]);
		assert.throws(() => resultsOf(session, conflictsOf(session), [], new Map()), /a\.py/);
		assert.throws(() => resultsOf(session, conflicts, [fix('b.py', 'old()', 'proposal')], new Map([['b.py', 'old() old()']])), /b\.py/);
	});

	test('decisions stay for conflicts that are the same', () => {
		const changed: IMergeSession = { ...session, files: [{ path: 'new.py', hasMine: true, hasRemote: false }, { ...session.files[0], parts: [{ text: '2\n3\n' }, ...session.files[0].parts!.slice(1, 3), { mine: 'other\n', remote: '' }] }, session.files[1]] };
		assert.deepStrictEqual(keepDecisions(conflictsOf(changed), decide(conflictsOf(session))).map(({ id, decision }) => [id, !!decision]), [['0', false], ['1.1', true], ['1.3', false], ['2', false]]);
	});
});
