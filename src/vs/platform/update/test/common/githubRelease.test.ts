/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { getUpdateFromRelease, IGitHubRelease } from '../../common/githubRelease.js';

suite('getUpdateFromRelease', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const newCommit = 'b'.repeat(40);
	const current = { commit: 'a'.repeat(40), date: '2026-12-29T07:30:29+09:00' };
	const release: IGitHubRelease = {
		tag_name: `build-${newCommit}`,
		created_at: '2026-12-29T00:30:00Z',
		assets: [
			{ name: 'buzzsquig-server-linux-x64.tar.gz', browser_download_url: 'https://example.com/server', digest: `sha256:${'1'.repeat(64)}` },
			{ name: 'BuzzSquigUserSetup-x64-1.151.1.exe', browser_download_url: 'https://example.com/setup', digest: `sha256:${'2'.repeat(64)}` },
		]
	};

	test('offers the installer of a newer release', () => {
		assert.deepStrictEqual(getUpdateFromRelease(release, current, 'x64'), {
			version: newCommit,
			productVersion: '1.151.1',
			timestamp: Date.parse('2026-12-29T00:30:00Z'),
			url: 'https://example.com/setup',
			sha256hash: '2'.repeat(64)
		});
	});

	test('offers nothing for the same, an older or an unknown build', () => {
		assert.deepStrictEqual([
			getUpdateFromRelease(release, { ...current, commit: newCommit }, 'x64'),
			getUpdateFromRelease({ ...release, created_at: '2026-12-28T22:30:29Z' }, current, 'x64'), // the same time in another time zone
			getUpdateFromRelease({ ...release, created_at: '2026-12-28T20:00:00Z' }, current, 'x64'),
			getUpdateFromRelease(release, { commit: current.commit }, 'x64'),
			getUpdateFromRelease({ ...release, tag_name: 'v1.0.0' }, current, 'x64'),
		], [undefined, undefined, undefined, undefined, undefined]);
	});

	test('offers nothing without an installer that can be checked', () => {
		assert.deepStrictEqual([
			getUpdateFromRelease(release, current, 'arm64'),
			getUpdateFromRelease({ ...release, assets: release.assets.slice(0, 1) }, current, 'x64'),
			getUpdateFromRelease({ ...release, assets: [{ ...release.assets[1], digest: null }] }, current, 'x64'),
		], [undefined, undefined, undefined]);
	});
});
