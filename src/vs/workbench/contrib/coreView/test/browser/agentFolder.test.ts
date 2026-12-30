/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { moveFromAgentFolder, moveMarks } from '../../browser/agentFolder.js';

suite('moveFromAgentFolder', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const root = URI.from({ scheme: 'test', path: '/project' });

	/** The files after the move, given those before it. */
	async function moved(files: Record<string, string>, move = moveFromAgentFolder): Promise<Record<string, string>> {
		const fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider('test', store.add(new InMemoryFileSystemProvider())));
		await fileService.createFolder(root);
		for (const [name, text] of Object.entries(files)) {
			await fileService.writeFile(joinPath(root, name), VSBuffer.fromString(text));
		}
		await move(root, fileService);
		const found: Record<string, string> = {};
		const collect = async (folder: URI): Promise<void> => {
			const { children } = await fileService.resolve(folder);
			for (const child of children ?? []) {
				if (child.isDirectory) {
					found[`${child.resource.path.slice(root.path.length + 1)}/`] = '';
					await collect(child.resource);
				} else {
					found[child.resource.path.slice(root.path.length + 1)] = (await fileService.readFile(child.resource)).value.toString();
				}
			}
		};
		await collect(root);
		return found;
	}

	const own = {
		'core.json': '{"version":1,"marks":[]}',
		'tmp/.gitignore': '*\n',
		'tmp/plan.md': 'a plan',
		'symbols/_overview.md': '<!-- Written by AI Assist from the source code. -->',
		'.gitignore': '# Written by AI Assist. More',
	};
	const within = (folder: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [`${folder}/${name}`, text]));

	test('moves everything and removes the folder', async () => {
		assert.deepStrictEqual(await moved(within('.agent', own)), { '.nazar/': '', '.nazar/tmp/': '', '.nazar/symbols/': '', ...within('.nazar', own) });
	});

	test('leaves what other tools wrote', async () => {
		const others = { 'rules/style.md': 'x', 'tmp/a.txt': 'y', 'core.json': '{"other":1}', '.gitignore': 'z' };
		assert.deepStrictEqual(await moved(within('.agent', others)), { '.agent/': '', '.agent/rules/': '', '.agent/tmp/': '', ...within('.agent', others) });
	});

	test('does not replace what is there', async () => {
		const marks = { 'core.json': '{"version":1,"marks":[1]}' };
		assert.deepStrictEqual(await moved({ ...within('.agent', own), ...within('.nazar', marks) }), {
			'.agent/': '', '.agent/core.json': own['core.json'],
			'.nazar/': '', '.nazar/tmp/': '', '.nazar/symbols/': '', ...within('.nazar', { ...own, ...marks }),
		});
	});

	test('does nothing without the folder', async () => {
		assert.deepStrictEqual(await moved({ 'a.py': 'a' }), { 'a.py': 'a' });
	});

	test('moves the marks to the files of the views', async () => {
		const marks = '{"version":1,"marks":[]}';
		assert.deepStrictEqual(await moved({ '.nazar/core.json': marks }, moveMarks), { '.nazar/': '', '.nazar/view/': '', '.nazar/view/algorithm.json': marks });
		const both = { '.nazar/core.json': marks, '.nazar/view/algorithm.json': '{"version":1,"marks":[1]}' };
		assert.deepStrictEqual(await moved(both, moveMarks), { '.nazar/': '', '.nazar/view/': '', ...both });
		const damaged = { '.nazar/core.json': '{' };
		assert.deepStrictEqual(await moved(damaged, moveMarks), { '.nazar/': '', ...damaged });
	});
});
