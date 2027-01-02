/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { derived, waitForState } from '../../../../../base/common/observable.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { IEditorWorkerService } from '../../../../../editor/common/services/editorWorker.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { TestEditorWorkerService } from '../../../../../editor/test/common/services/testEditorWorkerService.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { FileSystemProviderErrorCode, createFileSystemProviderError, IFileService, IStat } from '../../../../../platform/files/common/files.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { ILifecycleService, ShutdownReason } from '../../../../services/lifecycle/common/lifecycle.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { IWorkingCopyFileService } from '../../../../services/workingCopy/common/workingCopyFileService.js';
import { TextModelResolverService } from '../../../../services/textmodelResolver/common/textModelResolverService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestLifecycleService } from '../../../../test/common/workbenchTestServices.js';
import { AiReviewService } from '../../browser/aiReviewService.js';

/** Files behind a connection that can be down. */
class RemoteFiles extends InMemoryFileSystemProvider {
	isDown = false;
	isReadonly = false;
	onWrite: (() => void) | undefined;
	/** What a write waits for. */
	beforeWrite: Promise<void> | undefined;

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
		await this.beforeWrite;
		return super.writeFile(...args);
	}

	override async delete(...args: Parameters<InMemoryFileSystemProvider['delete']>): Promise<void> {
		if (this.isReadonly) {
			throw createFileSystemProviderError('permission denied', FileSystemProviderErrorCode.NoPermissions);
		}
		return super.delete(...args);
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
			files, storage, inWindow, instantiationService,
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

	test('all changes of some files are accepted or rejected', async () => {
		const { inWindow, instantiationService } = setup();
		const fileService = instantiationService.get(IFileService);
		const files = ['/a/x.txt', '/b/x.txt', '/c/x.txt'].map(path => uri.with({ path }));
		await Promise.all(files.map(file => fileService.writeFile(file, VSBuffer.fromString(text))));
		await inWindow(async service => {
			const waiting = () => service.pendingFiles.get().map(file => file.uri.path).sort();
			for (const file of files) {
				await service.applyEdit(file, { range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 4 }, oldText: 'two', newText: 'TWO', by: 'AI' });
			}
			await service.acceptAll(file => file.path.startsWith('/a/'));
			const accepted = waiting();
			await service.rejectAll(file => file.path.startsWith('/b/'));
			const contents = await Promise.all(files.map(async file => (await fileService.readFile(file)).value.toString().split('\n')[1]));
			assert.deepStrictEqual({ accepted, rejected: waiting(), contents }, { accepted: ['/b/x.txt', '/c/x.txt'], rejected: ['/c/x.txt'], contents: ['TWO', 'two', 'TWO'] });
			await service.acceptAll();
		});
	});

	test('changes go with a file that replaces another one', async () => {
		const { inWindow, instantiationService } = setup();
		const fileService = instantiationService.get(IFileService);
		const workingCopies = instantiationService.get(IWorkingCopyFileService);
		const [from, to] = ['/from.txt', '/to.txt'].map(path => uri.with({ path }));
		await inWindow(async service => {
			const results = [];
			for (const isAccepted of [false, true]) {
				await Promise.all([from, to].map(file => fileService.writeFile(file, VSBuffer.fromString(text))));
				const change = (file: URI, line: number, oldText: string, newText: string) => service.applyEdit(file, { range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: oldText.length + 1 }, oldText, newText, by: 'AI' });
				await change(from, 2, 'two', 'second');
				await change(to, 4, 'four', 'FOUR');
				// An open editor keeps the file loaded.
				const open = await instantiationService.get(ITextModelService).createModelReference(to);
				if (isAccepted) {
					await service.acceptFile(to);
				}
				await workingCopies.move([{ file: { source: from, target: to }, overwrite: true }], CancellationToken.None);
				await service.getFile(to)?.settled();
				results.push({ waiting: service.summary().map(({ uri, hunks }) => [uri.path, hunks]), original: service.getFile(to)?.original.getValue() === text, text: (await fileService.readFile(to)).value.toString() });
				await service.rejectAll();
				open.dispose();
			}
			const expected = { waiting: [['/to.txt', 1]], original: true, text: text.replace('two', 'second') };
			assert.deepStrictEqual(results, [expected, expected]);
		});
	});

	test('a file of the user that replaces a new one of the AI does not wait', async () => {
		const { inWindow, instantiationService } = setup();
		const fileService = instantiationService.get(IFileService);
		const [from, to] = ['/from.txt', '/to.txt'].map(path => uri.with({ path }));
		await inWindow(async service => {
			await fileService.writeFile(from, VSBuffer.fromString(text));
			await service.createFile(to, 'new', 'AI');
			const before = service.summary().length;
			await instantiationService.get(IWorkingCopyFileService).move([{ file: { source: from, target: to }, overwrite: true }], CancellationToken.None);
			await service.getFile(to)?.settled();
			const after = service.summary().length;
			await service.rejectAll();
			assert.deepStrictEqual({ before, after, text: (await fileService.readFile(to)).value.toString() }, { before: 1, after: 0, text });
		});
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

	test('the reasons of changes, and which were closed, come back in the next session and with a snapshot', async () => {
		const { write, read, inWindow } = setup();
		await write(text);
		const reasons = (service: AiReviewService) => {
			const file = service.getFile(uri);
			return file?.hunks.get().map(hunk => file.reasonsOf(hunk).join(' + ') || 'none');
		};
		const change = (service: AiReviewService, line: number, oldText: string, newText: string, reason: string) =>
			service.applyEdit(uri, { range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: oldText.length + 1 }, oldText, newText, by: 'AI', reason });
		const outcome: object = {};
		await inWindow(async service => {
			await change(service, 2, 'two', 'TWO', 'second');
			await change(service, 4, 'four', 'FOUR', 'fourth');
			const file = service.getFile(uri)!;
			file.dismissReasons(file.hunks.get()[0]);
		});
		await inWindow(async service => {
			const restarted = reasons(service);
			const snapshot = await service.snapshot(uri);
			await service.acceptFile(uri);
			await service.restore(uri, snapshot);
			await service.getFile(uri)!.settled();
			Object.assign(outcome, { restarted, back: reasons(service) });
		});
		// The lines are other ones now.
		await write((await read()).toString().replace('one', 'zero\none'));
		await inWindow(async service => {
			Object.assign(outcome, { changed: reasons(service) });
			await service.rejectAll();
			await service.createFile(URI.joinPath(uri, '../new.txt'), 'a\nb\n', 'AI', 'missing');
			const file = service.getFile(URI.joinPath(uri, '../new.txt'))!;
			Object.assign(outcome, { created: file.hunks.get().map(hunk => file.reasonsOf(hunk).join(' + ')) });
			await service.rejectAll();
		});
		assert.deepStrictEqual(outcome, { restarted: ['none', 'fourth'], back: ['none', 'fourth'], changed: ['none', 'fourth'], created: ['missing'] });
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

	test('a rejected change is gone before the file is saved', async () => {
		const { write, files, inWindow, instantiationService } = setup();
		await write(text);
		const textFileService = instantiationService.get(ITextFileService);
		await inWindow(async service => {
			await edit(service, 2, 'two', 'TWO');
			await edit(service, 4, 'four', 'FOUR');
			const file = service.getFile(uri)!;
			const state = () => ({ line: file.modified.getLineContent(2), waiting: file.hunks.get().length, isDirty: textFileService.isDirty(uri) });
			const connection = new DeferredPromise<void>();
			files.beforeWrite = connection.p;
			const states: ReturnType<typeof state>[] = [];
			const rejected = await service.rejectHunk(file, file.hunks.get()[0], () => {
				states.push(state());
				connection.complete();
			});
			states.push(state());
			assert.deepStrictEqual({ rejected, states }, { rejected: true, states: [{ line: 'two', waiting: 1, isDirty: true }, { line: 'two', waiting: 1, isDirty: false }] });
		});
	});

	test('undo and redo of a rejection are saved, unless the user has unsaved changes', async () => {
		const { write, read, inWindow, instantiationService } = setup();
		await write(text);
		const textFileService = instantiationService.get(ITextFileService);
		await inWindow(async service => {
			await edit(service, 2, 'two', 'TWO');
			await edit(service, 4, 'four', 'FOUR');
			const file = service.getFile(uri)!;
			// As an editor does.
			const reference = await instantiationService.get(ITextModelService).createModelReference(uri);
			const states: string[] = [];
			const note = async (what: string) => {
				await timeout(20);
				states.push(`${what}: ${(await read()).toString().split('\n').slice(0, 4).join(' ')}${textFileService.isDirty(uri) ? ', unsaved' : ''}`);
			};
			const reject = async () => {
				await file.settled();
				await service.rejectHunk(file, file.hunks.get()[0]);
			};
			await reject();
			await reject();
			await note('rejected');
			await file.modified.undo();
			await note('undone');
			await file.modified.redo();
			await note('redone');
			await file.modified.undo();
			await file.modified.undo();
			await note('both undone at once');
			await reject();
			file.modified.pushEditOperations(null, [{ range: new Range(1, 1, 1, 4), text: 'mine' }], () => null);
			await reject();
			await file.modified.undo();
			await note('undone with an unsaved change');
			await textFileService.revert(uri);
			reference.dispose();
			assert.deepStrictEqual(states, [
				'rejected: one two three four',
				'undone: one two three FOUR',
				'redone: one two three four',
				'both undone at once: one TWO three FOUR',
				'undone with an unsaved change: one two three FOUR, unsaved',
			]);
		});
	});

	test('closing the window waits for a file that is being saved', async () => {
		const { write, files, inWindow, instantiationService } = setup();
		await write(text);
		const lifecycleService = instantiationService.get(ILifecycleService) as TestLifecycleService;
		const textFileService = instantiationService.get(ITextFileService);
		const vetos: (boolean | Promise<boolean>)[] = [];
		const close = () => lifecycleService.fireBeforeShutdown({ reason: ShutdownReason.CLOSE, veto: (value, id) => id === 'veto.aiReview' && vetos.push(value), finalVeto: () => { } });
		await inWindow(async service => {
			const wasDirty: boolean[] = [];
			const writing = new Promise<void>(resolve => files.onWrite = () => {
				wasDirty.push(textFileService.isDirty(uri));
				close();
				resolve();
			});
			const edited = edit(service, 2, 'two', 'TWO');
			await writing;
			files.onWrite = undefined;
			const veto = await vetos[0];
			wasDirty.push(textFileService.isDirty(uri));
			await edited;
			close();
			assert.deepStrictEqual({ wasDirty, veto, vetos: vetos.length }, { wasDirty: [true, false], veto: false, vetos: 1 });
		});
	});

	/** Waits until as many changes wait as `isExpected` says, for what happens after another program changed files. */
	function whenWaiting(service: AiReviewService, isExpected: (count: number) => boolean): Promise<number> {
		return waitForState(derived(reader => service.pendingFiles.read(reader).reduce((sum, file) => sum + file.hunks.read(reader).length, 0)), isExpected);
	}

	test('changes wait again when git brings them back', async () => {
		const { write, read, inWindow } = setup();
		await write(text);
		const waiting = (service: AiReviewService) => service.getFile(uri)?.hunks.get().length ?? 0;
		const outcome: Record<string, number> = {};
		let changed = '';
		await inWindow(async service => {
			await edit(service, 2, 'two', 'two and more');
			changed = (await read()).toString();
			await write(text);
			await whenWaiting(service, count => !count);
			outcome.stashed = waiting(service);
			await write(changed);
			await whenWaiting(service, count => count > 0);
			outcome.back = waiting(service);
			await write(text);
			await whenWaiting(service, count => !count);
		});
		await inWindow(async service => {
			outcome.stillStashed = waiting(service);
			await write(changed);
			await whenWaiting(service, count => count > 0);
			outcome.backInNextSession = waiting(service);
		});
		await write(text);
		await inWindow(async service => {
			outcome.stashedBetweenSessions = waiting(service);
			await service.whenReady();
		});
		await write(changed);
		await inWindow(async service => {
			await whenWaiting(service, count => count > 0);
			outcome.backBetweenSessions = waiting(service);
			await service.acceptFile(uri);
			await write(text);
			await timeout(50);
			await write(changed);
			await timeout(50);
			outcome.accepted = waiting(service);
		});
		assert.deepStrictEqual(outcome, { stashed: 0, back: 1, stillStashed: 0, backInNextSession: 1, stashedBetweenSessions: 0, backBetweenSessions: 1, accepted: 0 });
	});

	test('a change that git took away and the AI made again does not wait again after it was accepted', async () => {
		const { write, inWindow, instantiationService } = setup();
		await write(text);
		await inWindow(async service => {
			await edit(service, 2, 'two', 'two and more');
			await write(text);
			await whenWaiting(service, count => !count);
			const reference = await instantiationService.get(ITextModelService).createModelReference(uri);
			const { textEditorModel } = reference.object;
			// With unsaved changes of the user the file is not saved after the edit.
			textEditorModel.applyEdits([{ range: new Range(5, 1, 5, 1), text: 'my ' }]);
			await edit(service, 2, 'two', 'two and more');
			const waiting = [await whenWaiting(service, count => count > 0)];
			await service.acceptFile(uri);
			await instantiationService.get(ITextFileService).save(uri);
			await timeout(50);
			waiting.push(service.getFile(uri)?.hunks.get().length ?? 0);
			reference.dispose();
			assert.deepStrictEqual({ waiting, text: textEditorModel.getValue() }, { waiting: [1, 0], text: 'one\ntwo and more\nthree\nfour\nmy five\n' });
		});
	});

	test('changes go with a file that another program moves, alone or with its folder', async () => {
		const { instantiationService, inWindow } = setup();
		const fileService = instantiationService.get(IFileService);
		const at = (path: string) => uri.with({ path });
		await fileService.writeFile(at('/a/b/file.txt'), VSBuffer.fromString(text));
		await fileService.writeFile(at('/a/b/other.txt'), VSBuffer.fromString(text));
		const states: string[] = [];
		await inWindow(async service => {
			const waiting = () => service.pendingFiles.get().map(file => `${file.uri.path} ${file.hunks.get().length}`);
			await service.applyEdit(at('/a/b/file.txt'), { range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 4 }, oldText: 'two', newText: 'TWO', by: 'AI' });
			for (const [from, to] of [['/a/b/file.txt', '/a/b/renamed.txt'], ['/a', '/c']]) {
				await fileService.move(at(from), at(to));
				await waitForState(service.pendingFiles, files => files.some(file => file.uri.path.startsWith(to)));
				states.push(...waiting());
			}
			await fileService.writeFile(at('/elsewhere.txt'), VSBuffer.fromString(text));
			await fileService.del(at('/c/b/renamed.txt'));
			await whenWaiting(service, count => !count);
			states.push(`gone: ${waiting()}`);
			await fileService.writeFile(at('/c/b/renamed.txt'), VSBuffer.fromString(text.replace('two', 'TWO')));
			await whenWaiting(service, count => count > 0);
			states.push(...waiting());
		});
		assert.deepStrictEqual(states, ['/a/b/renamed.txt 1', '/c/b/renamed.txt 1', 'gone: ', '/c/b/renamed.txt 1']);
	});

	test('changes of a file that is not shown go with its folder', async () => {
		const { instantiationService, inWindow } = setup();
		// As in the app, the changes are known only a moment after the file was opened.
		instantiationService.stub(IEditorWorkerService, new class extends TestEditorWorkerService {
			override async computeDiff() {
				await timeout(5);
				return null;
			}
		});
		const at = (path: string) => uri.with({ path });
		await instantiationService.get(IFileService).writeFile(at('/a/b/file.txt'), VSBuffer.fromString(text));
		await inWindow(async service => {
			await service.applyEdit(at('/a/b/file.txt'), { range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 4 }, oldText: 'two', newText: 'TWO', by: 'AI' });
			await instantiationService.get(IWorkingCopyFileService).move([{ file: { source: at('/a'), target: at('/c') } }], CancellationToken.None);
			await timeout(50);
			assert.deepStrictEqual(service.pendingFiles.get().map(file => `${file.uri.path} ${file.hunks.get().length}`), ['/c/b/file.txt 1']);
		});
	});

	test('changes wait again in a file that is back after it was deleted, but not after it was rejected', async () => {
		const { instantiationService, inWindow, write } = setup();
		const fileService = instantiationService.get(IFileService);
		const counts: number[] = [];
		await inWindow(async service => {
			const waiting = () => service.pendingFiles.get().reduce((count, file) => count + file.hunks.get().length, 0);
			await write(text);
			await edit(service, 2, 'two', 'TWO');
			await instantiationService.get(IWorkingCopyFileService).delete([{ resource: uri }], CancellationToken.None);
			counts.push(waiting());
			await write(text.replace('two', 'TWO'));
			await waitForState(service.pendingFiles, files => files.length > 0);
			counts.push(waiting());
			await service.rejectFile(uri);

			const created = uri.with({ path: '/new.txt' });
			await service.createFile(created, 'new\n', 'AI');
			await service.rejectFile(created);
			await fileService.writeFile(created, VSBuffer.fromString('new\n'));
			await timeout(50);
			counts.push(waiting());
		});
		assert.deepStrictEqual(counts, [0, 1, 0]);
	});

	test('a folder that the AI made goes with the last of its files that is rejected', async () => {
		const { inWindow, instantiationService } = setup();
		const fileService = instantiationService.get(IFileService);
		const at = (path: string) => uri.with({ path: `/${path}` });
		const there = async () => (await Promise.all(['made', 'made/in', 'mine', 'run', 'late'].map(async path => await fileService.exists(at(path)) ? [path] : []))).flat().join(' ');
		const states: string[] = [];
		await fileService.createFolder(at('mine'));
		await inWindow(async service => {
			await service.createFile(at('made/in/a.py'), 'a\n', 'AI');
			await service.createFile(at('made/in/b.py'), 'b\n', 'AI');
			await service.createFile(at('mine/c.py'), 'c\n', 'AI');
		});
		await inWindow(async service => {
			await service.rejectFile(at('made/in/a.py'));
			states.push(await there());
			await service.rejectAll();
			states.push(await there());

			await service.createFile(at('made/in/a.py'), 'a\n', 'AI');
			await fileService.writeFile(at('made/notes.txt'), VSBuffer.fromString('mine\n'));
			await service.rejectAll();
			states.push(await there());

			await timeout(2);
			const since = Date.now();
			await timeout(2);
			await fileService.writeFile(at('run/d.py'), VSBuffer.fromString('d\n'));
			await fileService.writeFile(at('mine/e.py'), VSBuffer.fromString('e\n'));
			for (const path of ['run/d.py', 'mine/e.py']) {
				await service.adoptChange(at(path), { text: undefined, original: undefined, isNew: false, by: '' }, 'AI', 'ran it', since);
			}
			await service.rejectAll();
			states.push(await there());

			await service.createFile(at('late/f.py'), 'f\n', 'AI');
			await service.acceptAll();
			await fileService.del(at('late/f.py'));
			states.push(await there());
		});
		assert.deepStrictEqual(states, ['made made/in mine', 'mine', 'made mine', 'made mine', 'made mine late']);
	});

	test('a created file that cannot be deleted goes on waiting, and the user is told', async () => {
		const { files, instantiationService, inWindow } = setup();
		const errors: string[] = [];
		instantiationService.stub(INotificationService, new class extends TestNotificationService {
			override error(error: string | Error) {
				errors.push(String(error));
				return super.error(error);
			}
		});
		await inWindow(async service => {
			await service.createFile(uri, text, 'AI');
			files.isReadonly = true;
			await service.rejectAll();
			files.isReadonly = false;
			const waiting = service.pendingFiles.get().length;
			await service.rejectAll();
			assert.deepStrictEqual({ errors, waiting, left: service.pendingFiles.get().length }, { errors: ['Could not reject file.txt, because it could not be deleted: permission denied'], waiting: 1, left: 0 });
		});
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

	test('a created file that the user changed is deleted only after a question', async () => {
		const { files, inWindow, instantiationService } = setup();
		const questions: boolean[] = [];
		let answer = false;
		instantiationService.stub(IDialogService, new class extends mock<IDialogService>() {
			override async confirm() {
				questions.push(answer);
				return { confirmed: answer };
			}
		});
		const exists = () => files.stat(uri).then(() => true, () => false);
		const outcome: object[] = [];
		await inWindow(async service => {
			await service.createFile(uri, text, 'AI');
			await edit(service, 2, 'two', 'TWO');
			await service.rejectFile(uri);
			outcome.push({ questions: questions.length, exists: await exists() });

			await service.createFile(uri, text, 'AI');
			const { modified } = service.getFile(uri)!;
			modified.pushEditOperations(null, [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: 'mine ' }], () => null);
			await edit(service, 2, 'two', 'TWO');
			await service.rejectAll();
			outcome.push({ questions: questions.length, exists: await exists() });
		});
		// Also after a restart.
		await inWindow(async service => {
			const file = service.getFile(uri)!;
			outcome.push({ rejected: await service.rejectHunk(file, file.hunks.get()[0]), questions: questions.length, exists: await exists() });
			answer = true;
			await service.rejectFile(uri);
			outcome.push({ questions: questions.length, exists: await exists() });
		});
		assert.deepStrictEqual(outcome, [
			{ questions: 0, exists: false },
			{ questions: 1, exists: true },
			{ rejected: false, questions: 2, exists: true },
			{ questions: 3, exists: false },
		]);
	});

	test('what the user wrote inside of the changes is rejected only after a question', async () => {
		const { inWindow, instantiationService } = setup();
		const fileService = instantiationService.get(IFileService);
		await fileService.writeFile(uri, VSBuffer.fromString(text));
		let questions = 0;
		let answer = false;
		instantiationService.stub(IDialogService, new class extends mock<IDialogService>() {
			override async confirm() {
				questions++;
				return { confirmed: answer };
			}
		});
		const outcome: object[] = [];
		const write = (service: AiReviewService, line: number, own: string) => {
			service.getFile(uri)!.modified.pushEditOperations(null, [{ range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 }, text: own }], () => null);
			return instantiationService.get(ITextFileService).save(uri);
		};
		const note = (service: AiReviewService) => outcome.push({ questions, waiting: service.getFile(uri)?.hunks.get().length ?? 0 });
		await inWindow(async service => {
			// Text outside of the changes stays, so there is nothing to ask.
			await edit(service, 2, 'two', 'TWO');
			await write(service, 1, 'outside ');
			await service.rejectFile(uri);
			note(service);

			await edit(service, 2, 'two', 'TWO');
			await write(service, 2, 'mine ');
			await edit(service, 4, 'four', 'FOUR');
			await service.rejectFile(uri);
			note(service);
		});
		// Also after a restart.
		await inWindow(async service => {
			await service.rejectAll();
			note(service);
			answer = true;
			await service.rejectAll();
			note(service);
		});
		assert.deepStrictEqual(outcome, [
			{ questions: 0, waiting: 0 },
			{ questions: 1, waiting: 2 },
			{ questions: 2, waiting: 2 },
			{ questions: 3, waiting: 0 },
		]);
	});

	test('what a command changed, created and deleted waits for review', async () => {
		const { inWindow, instantiationService, files } = setup();
		const fileService = instantiationService.get(IFileService);
		const [changed, pending, created, deleted, empty, back] = ['changed', 'pending', 'created', 'deleted', 'empty', 'back'].map(name => uri.with({ path: `/${name}.txt` }));
		const write = (file: URI, content: string) => fileService.writeFile(file, VSBuffer.fromString(content));
		const read = async (file: URI) => await fileService.exists(file) ? (await fileService.readFile(file)).value.toString() : undefined;
		const all = [changed, pending, created, deleted, empty, back];
		const summary = (service: AiReviewService) => service.summary().map(({ uri, isNew, isDeleted, hunks, linesAdded, linesRemoved }) => [uri.path, isNew ? 'new' : isDeleted ? 'deleted' : 'changed', hunks, `+${linesAdded}`, `-${linesRemoved}`].join(' ')).sort();
		// The line breaks that are not those of the system.
		const deletedText = text.replaceAll('\n', isWindows ? '\n' : '\r\n');
		await Promise.all([changed, pending, back].map(file => write(file, text)));
		await write(deleted, deletedText);
		await write(empty, '');

		const waiting = await inWindow(async service => {
			await service.applyEdit(pending, { range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 }, oldText: 'one', newText: 'ONE', by: 'AI', reason: 'loud' });
			const before = await Promise.all(all.map(file => service.snapshot(file)));
			await write(changed, text.replace('two', 'TWO'));
			await write(pending, text.replace('one', 'ONE').replace('five', 'FIVE'));
			await write(created, 'new\n');
			await Promise.all([deleted, empty, back].map(file => fileService.del(file)));
			for (const [index, file] of all.entries()) {
				await service.adoptChange(file, before[index], 'AI', 'ran it');
			}
			await write(back, text.replace('three', 'THREE'));
			await timeout(50);
			return { summary: summary(service), reasons: service.getFile(pending)!.getReasons().map(({ startLine, text }) => `${startLine} ${text}`) };
		});
		const next = await inWindow(async service => {
			const restored = summary(service);
			const snapshot = await service.snapshot(deleted);
			files.isReadonly = false;
			await service.rejectAll();
			const rejected = await Promise.all(all.map(read));
			await service.restore(deleted, snapshot);
			const again = summary(service);
			const isThere = await read(deleted);
			await service.acceptAll();
			return { restored, rejected, again, isThere, accepted: [summary(service), await read(deleted)] };
		});
		assert.deepStrictEqual({ waiting, next }, {
			waiting: {
				summary: ['/back.txt changed 1 +1 -1', '/changed.txt changed 1 +1 -1', '/created.txt new 1 +1 -0', '/deleted.txt deleted 1 +0 -5', '/empty.txt deleted 0 +0 -0', '/pending.txt changed 2 +2 -2'],
				reasons: ['1 loud', '5 ran it'],
			},
			next: {
				restored: waiting.summary,
				rejected: [text, text, undefined, deletedText, '', text],
				again: ['/deleted.txt deleted 1 +0 -5'],
				isThere: undefined,
				accepted: [[], undefined],
			},
		});
	});

	test('changes in a notebook from before the AI only read those are left in it', async () => {
		const { storage, inWindow } = setup();
		const notebook = URI.from({ scheme: uri.scheme, path: '/file.ipynb' });
		const cell = { index: 0, text: 'new', original: 'old', isNew: false, isRemoved: false, by: 'AI' };
		storage.store('aiReview.pending', JSON.stringify([{ uri: notebook.toJSON(), original: '', isNew: false, by: 'AI', cell }]), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const summary = await inWindow(async service => {
			await timeout(400);
			return service.summary();
		});
		assert.deepStrictEqual({ summary, stored: storage.get('aiReview.pending', StorageScope.WORKSPACE) }, { summary: [], stored: undefined });
	});
});
