/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { Emitter } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { TestContextService, TestStorageService } from '../../../../test/common/workbenchTestServices.js';
import { IAiReviewAccepted, IAiReviewService } from '../../../aiReview/common/aiReview.js';
import { CoreAcceptedService } from '../../browser/coreAcceptedService.js';

suite('CoreAcceptedService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const root = URI.from({ scheme: 'test', path: '/project' });
	const at = (path: string) => URI.joinPath(root, path);
	const change = (added: string) => ({ added: [added], removed: [] });

	async function setup() {
		const fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider(root.scheme, store.add(new InMemoryFileSystemProvider())));
		const accepted = store.add(new Emitter<IAiReviewAccepted>());
		const storage = store.add(new TestStorageService());
		const workspace = new TestContextService(new Workspace('test', [{ uri: root, name: 'project', index: 0, toResource: at } as never]));
		const read = async (path: string) => (await fileService.readFile(at(path))).value.toString();
		return {
			storage, read,
			start: () => store.add(new CoreAcceptedService({ onDidAccept: accepted.event } as Partial<IAiReviewService> as IAiReviewService, fileService, workspace, storage, new NullLogService())),
			accept: async (path: string, ...lines: string[]) => {
				accepted.fire({ uri: at(path), changes: lines.map(change) });
				await timeout(5);
			},
		};
	}

	test('keeps the changes in the project', async () => {
		const { start, accept, read } = await setup();
		const first = start();
		await accept('src/a.py', 'x = 1', 'y = 2');
		first.prune(at('src/a.py'), ({ added }) => added[0] === 'y = 2');
		await timeout(5);
		first.dispose();
		assert.deepStrictEqual(JSON.parse(await read('.nazar/view/structure.json')), { version: 1, accepted: [{ path: 'src/a.py', ...change('y = 2') }] });
		assert.ok((await read('.nazar/view/.gitignore')).includes('/structure.json'));
		const second = start();
		await timeout(5);
		assert.deepStrictEqual(second.get(at('src/a.py')).map(({ added }) => added), [['y = 2']]);
	});

	test('takes over what the application had stored', async () => {
		const { start, accept, read, storage } = await setup();
		storage.store('coreView.acceptedChanges', JSON.stringify([{ uri: at('a.py').toString(), ...change('old') }]), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const service = start();
		await accept('b.py', 'new');
		assert.strictEqual(service.get(at('a.py')).length, 1);
		assert.deepStrictEqual(JSON.parse(await read('.nazar/view/structure.json')).accepted.map((entry: { path: string }) => entry.path), ['a.py', 'b.py']);
	});
});
