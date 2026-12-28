/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { FileSystemProviderErrorCode, createFileSystemProviderError, IStat } from '../../../../../platform/files/common/files.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { TextModelResolverService } from '../../../../services/textmodelResolver/common/textModelResolverService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { INotebookEditorModelResolverService } from '../../../notebook/common/notebookEditorModelResolverService.js';
import { INotebookService } from '../../../notebook/common/notebookService.js';
import { AiReviewService } from '../../browser/aiReviewService.js';

/** Files behind a connection that can be down. */
class RemoteFiles extends InMemoryFileSystemProvider {
	isDown = false;
	onWrite: (() => void) | undefined;

	private _check(): void {
		if (this.isDown) {
			throw createFileSystemProviderError('connection lost', FileSystemProviderErrorCode.Unavailable);
		}
	}

	override async stat(resource: URI): Promise<IStat> {
		this._check();
		return super.stat(resource);
	}

	override async readFile(resource: URI): Promise<Uint8Array> {
		this._check();
		return super.readFile(resource);
	}

	override readFileStream(resource: URI): ReturnType<InMemoryFileSystemProvider['readFileStream']> {
		this._check();
		return super.readFileStream(resource);
	}

	override async writeFile(...args: Parameters<InMemoryFileSystemProvider['writeFile']>): Promise<void> {
		this.onWrite?.();
		return super.writeFile(...args);
	}
}

suite('AiReviewService', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const uri = URI.from({ scheme: 'test-remote', path: '/file.txt' });
	const text = ['one', 'two', 'three', 'four', 'five', ''].join('\n');

	function setup(settings: object = {}) {
		const files = store.add(new RemoteFiles());
		const fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider(uri.scheme, files));
		const instantiationService = workbenchInstantiationService({
			fileService: () => fileService,
			configurationService: () => new TestConfigurationService({ files: { participants: { timeout: 60000 }, ...settings } }),
		}, store);
		instantiationService.stub(ITextModelService, store.add(instantiationService.createInstance(TextModelResolverService)));
		instantiationService.stub(INotebookService, new class extends mock<INotebookService>() {
			override getNotebookTextModel() { return undefined; }
		});
		instantiationService.stub(INotebookEditorModelResolverService, new class extends mock<INotebookEditorModelResolverService>() {
			override readonly onDidSaveNotebook = Event.None;
			override isDirty() { return false; }
		});
		const storage = instantiationService.get(IStorageService);

		/** Runs `task` in a window of its own. */
		async function inWindow<T>(task: (service: AiReviewService) => Promise<T>): Promise<T> {
			const window = new DisposableStore();
			try {
				const service = window.add(instantiationService.createInstance(AiReviewService));
				await service.whenReady();
				const result = await task(service);
				await storage.flush();
				return result;
			} finally {
				window.dispose();
				// The models of the files go a moment later.
				await timeout(1);
			}
		}
		return {
			files, storage, inWindow,
			write: (content: string | Uint8Array) => fileService.writeFile(uri, typeof content === 'string' ? VSBuffer.fromString(content) : VSBuffer.wrap(content)),
			read: async () => (await fileService.readFile(uri)).value,
		};
	}

	function edit(service: AiReviewService, line: number, oldText: string, newText: string) {
		return service.applyEdit(uri, { range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: oldText.length + 1 }, oldText, newText, by: 'AI' });
	}

	test('a file opened with a wrong encoding is not changed', async () => {
		const { write, read, inWindow } = setup();
		const bytes = new Uint8Array([...VSBuffer.fromString('plain ').buffer, 0xbe, 0xc8, 0xb3, 0xe7]);
		await write(bytes);
		const refused = await inWindow(service => edit(service, 1, 'plain', 'PLAIN'));
		const kept = [...(await read()).buffer];
		// A replacement character that is in the file itself is no sign of that.
		await write('plain \ufffd');
		const applied = await inWindow(service => edit(service, 1, 'plain', 'PLAIN'));
		assert.deepStrictEqual({ refused: refused.ok, kept, applied: applied.ok, text: (await read()).toString() }, { refused: false, kept: [...bytes], applied: true, text: 'PLAIN \ufffd' });
	});

	test('a new file gets the encoding of the settings', async () => {
		const { read, inWindow } = setup({ encoding: 'euckr' });
		await inWindow(service => service.createFile(uri, '\uc548\ub155', 'AI'));
		assert.deepStrictEqual([...(await read()).buffer], [0xbe, 0xc8, 0xb3, 0xe7]);
	});

	test('a file that cannot be reached does not count as one that is not there', async () => {
		const { write, read, files, inWindow } = setup();
		await write(text);
		const outcome = await inWindow(async service => {
			files.isDown = true;
			const snapshot = await service.snapshot(uri).catch(() => undefined);
			files.isDown = false;
			if (snapshot) {
				await service.restore(uri, snapshot);
			}
			return snapshot;
		});
		assert.deepStrictEqual({ outcome, text: (await read()).toString() }, { outcome: undefined, text });
	});

	test('what changed in the file between two sessions is not taken for a change of the AI', async () => {
		const { write, read, inWindow } = setup();
		await write(text);
		await inWindow(service => edit(service, 2, 'two', 'TWO'));
		await write((await read()).toString().replace('one', 'zero\none').replace('five', 'five, pulled'));
		await inWindow(async service => {
			assert.strictEqual(service.getFile(uri)?.hunks.get().length, 1);
			await service.rejectFile(uri);
		});
		assert.strictEqual((await read()).toString(), text.replace('one', 'zero\none').replace('five', 'five, pulled'));
	});

	test('a change is stored for review before the file is saved', async () => {
		const { write, files, storage, inWindow } = setup();
		await write(text);
		const stored: number[] = [];
		await inWindow(async service => {
			files.onWrite = () => stored.push(storage.getObject<object[]>('aiReview.pending', StorageScope.WORKSPACE, []).length);
			await edit(service, 2, 'two', 'TWO');
			files.onWrite = undefined;
		});
		assert.deepStrictEqual(stored, [1]);
	});

	test('changes that could not be opened at the start still wait when the AI changes the file again', async () => {
		const { write, files, storage, inWindow } = setup();
		await write(text);
		await inWindow(service => edit(service, 2, 'two', 'TWO'));
		files.isDown = true;
		const count = await inWindow(async service => {
			files.isDown = false;
			await edit(service, 4, 'four', 'FOUR');
			return service.getFile(uri)?.hunks.get().length;
		});
		assert.deepStrictEqual({ count, stored: storage.getObject<object[]>('aiReview.pending', StorageScope.WORKSPACE, []).length }, { count: 2, stored: 1 });
	});
});
