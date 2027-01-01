/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from '../../../../../base/common/path.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../../../platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { writeWhole } from '../../common/writeWhole.js';

suite('writeWhole', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let folder: string;
	let fileService: FileService;

	setup(() => {
		folder = fs.mkdtempSync(join(tmpdir(), 'write-whole-'));
		fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider('file', store.add(new DiskFileSystemProvider(new NullLogService()))));
	});

	teardown(() => fs.rmSync(folder, { recursive: true, force: true }));

	test('keeps the old text when it fails', async () => {
		const file = join(folder, 'view', 'marks.json');
		await writeWhole(URI.file(file), 'old', fileService);
		// In the way of the new text, like a full disk
		fs.mkdirSync(`${file}.vsctmp`);
		await assert.rejects(writeWhole(URI.file(file), 'new', fileService));
		assert.strictEqual(fs.readFileSync(file, 'utf8'), 'old');
	});

	(process.platform === 'win32' ? test.skip : test)('does not write through a link that came with the project', async () => {
		const file = join(folder, 'marks.json');
		const other = join(folder, 'other');
		fs.writeFileSync(other, 'mine');
		fs.symlinkSync(other, `${file}.vsctmp`);
		await writeWhole(URI.file(file), 'new', fileService);
		assert.deepStrictEqual([file, other].map(name => fs.readFileSync(name, 'utf8')), ['new', 'mine']);
	});
});
