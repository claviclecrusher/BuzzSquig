/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Event } from '../../../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { derived, waitForState } from '../../../../../base/common/observable.js';
import { isEqual } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IRange } from '../../../../../editor/common/core/range.js';
import { ITextBuffer } from '../../../../../editor/common/model.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { FileSystemProviderErrorCode, createFileSystemProviderError, IFileService, IStat } from '../../../../../platform/files/common/files.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { IUndoRedoService } from '../../../../../platform/undoRedo/common/undoRedo.js';
import { ILifecycleService, ShutdownReason } from '../../../../services/lifecycle/common/lifecycle.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { TextModelResolverService } from '../../../../services/textmodelResolver/common/textModelResolverService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestLifecycleService } from '../../../../test/common/workbenchTestServices.js';
import { NotebookTextModel } from '../../../notebook/common/model/notebookTextModel.js';
import { CellEditType, CellKind, CellUri, ICellDto2, IResolvedNotebookEditorModel } from '../../../notebook/common/notebookCommon.js';
import { INotebookExecutionStateService } from '../../../notebook/common/notebookExecutionStateService.js';
import { INotebookLoggingService } from '../../../notebook/common/notebookLoggingService.js';
import { INotebookEditorModelResolverService } from '../../../notebook/common/notebookEditorModelResolverService.js';
import { INotebookService } from '../../../notebook/common/notebookService.js';
import { AiReviewService } from '../../browser/aiReviewService.js';

/** Files behind a connection that can be down. */
class RemoteFiles extends InMemoryFileSystemProvider {
	isDown = false;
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
}

suite('AiReviewService', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const uri = URI.from({ scheme: 'test-remote', path: '/file.txt' });
	const notebookUri = URI.from({ scheme: 'test-remote', path: '/file.ipynb' });
	const toCell = (source: string): ICellDto2 => ({ source, cellKind: CellKind.Code, language: 'python', mime: undefined, outputs: [] });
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
		let notebook: NotebookTextModel | undefined;
		instantiationService.stub(INotebookLoggingService, new class extends mock<INotebookLoggingService>() {
			override trace() { }
		});
		instantiationService.stub(INotebookExecutionStateService, new class extends mock<INotebookExecutionStateService>() { });
		instantiationService.stub(INotebookService, new class extends mock<INotebookService>() {
			override getNotebookTextModel() { return notebook; }
		});
		instantiationService.stub(INotebookEditorModelResolverService, new class extends mock<INotebookEditorModelResolverService>() {
			override readonly onDidSaveNotebook = Event.None;
			override isDirty() { return false; }
			override async resolve() {
				const model = new class extends mock<IResolvedNotebookEditorModel>() {
					override readonly notebook = notebook!;
					override async load() { return this; }
				};
				return { object: model, dispose() { } };
			}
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
		/** Opens a notebook with these cells. */
		function openNotebook(cells: readonly string[]): NotebookTextModel {
			const modelService = instantiationService.get(IModelService);
			notebook = store.add(instantiationService.createInstance(NotebookTextModel, 'jupyter-notebook', notebookUri, cells.map(toCell), {}, { transientCellMetadata: {}, transientDocumentMetadata: {}, cellContentMetadata: {}, transientOutputs: false }));
			store.add(instantiationService.get(ITextModelService).registerTextModelContentProvider(CellUri.scheme, {
				async provideTextContent(resource) {
					const cell = notebook!.cells.find(cell => isEqual(cell.uri, resource));
					return modelService.getModel(resource) ?? (cell ? modelService.createModel({
						create: () => ({ textBuffer: cell.textBuffer as ITextBuffer, disposable: Disposable.None }),
						getFirstLineText: () => '',
					}, null, resource) : null);
				}
			}));
			return notebook;
		}

		return {
			files, storage, inWindow, openNotebook, instantiationService,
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

	test('the reasons of changes, and which were closed, come back in the next session and with a snapshot', async () => {
		const { write, read, inWindow } = setup();
		await write(text);
		const reasons = (service: AiReviewService) => {
			const file = service.getFile(uri);
			return file?.hunks.get().map(hunk => file.reasonOf(hunk) ?? 'none');
		};
		const change = (service: AiReviewService, line: number, oldText: string, newText: string, reason: string) =>
			service.applyEdit(uri, { range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: oldText.length + 1 }, oldText, newText, by: 'AI', reason });
		const outcome: object = {};
		await inWindow(async service => {
			await change(service, 2, 'two', 'TWO', 'second');
			await change(service, 4, 'four', 'FOUR', 'fourth');
			const file = service.getFile(uri)!;
			file.dismissReason(file.hunks.get()[0]);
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
			Object.assign(outcome, { created: file.hunks.get().map(hunk => file.reasonOf(hunk)) });
			await service.rejectAll();
		});
		assert.deepStrictEqual(outcome, { restarted: ['none', 'fourth'], back: ['none', 'fourth'], changed: ['none', 'none'], created: ['missing'] });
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

	suite('cells', () => {

		/** Runs `task` with a notebook in which the AI changed `b1` and `b3` of the second cell. */
		async function withChangedCell(task: (context: {
			service: AiReviewService;
			/** Puts other cells in the place of some, as the editor or another program does. */
			replace(index: number, count: number, cells: readonly string[]): Promise<void>;
			/** Changes the text of a cell as the user does. */
			type(index: number, range: IRange, text: string): Promise<void>;
			/** Undoes the last change of a cell, or that of the notebook as a whole. */
			undoIn(index?: number): Promise<void>;
			/** The cells, those with waiting changes as `original -> text`. */
			state(): string[];
		}) => Promise<void>, eol = '\n'): Promise<void> {
			const { inWindow, openNotebook, instantiationService } = setup();
			const notebook = openNotebook(['a', ['b1', 'b2', 'b3', 'b4'].join(eol), 'c']);
			const references = store.add(new DisposableStore());
			await inWindow(async service => {
				const settled = async () => {
					// What moves to another cell does so after the event.
					for (let i = 0; i < 5; i++) {
						await timeout(0);
						await service.snapshot(uri).catch(() => undefined);
					}
				};
				const change = (line: number, oldText: string, newText: string) =>
					service.applyEdit(notebook.cells[1].uri, { range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 3 }, oldText, newText, by: 'AI' });
				await change(1, 'b1', 'B1');
				await change(3, 'b3', 'B3');
				await task({
					service,
					async replace(index, count, cells) {
						notebook.applyEdits([{ editType: CellEditType.Replace, index, count, cells: cells.map(toCell) }], true, undefined, () => undefined, undefined, true);
						await settled();
					},
					async type(index, range, text) {
						const reference = await instantiationService.get(ITextModelService).createModelReference(notebook.cells[index].uri);
						const model = reference.object.textEditorModel;
						model.pushStackElement();
						model.pushEditOperations(null, [{ range, text }], () => null);
						model.pushStackElement();
						references.add(reference);
					},
					async undoIn(index) {
						await instantiationService.get(IUndoRedoService).undo(index === undefined ? notebookUri : notebook.cells[index].uri);
						await settled();
					},
					state: () => notebook.cells.map(cell => {
						const file = service.getFile(cell.uri);
						const text = cell.getValue();
						return (file?.pending.get() ? `${file.isNew.get() ? 'new' : file.original.getValue()} -> ${text}` : text).replace(/\r\n|\n/g, '|');
					}),
				});
				references.dispose();
			});
		}

		const whole = { startLineNumber: 1, startColumn: 1, endLineNumber: 4, endColumn: 3 };

		for (const eol of ['\n', '\r\n']) {
			test(`splitting a cell divides its changes, and undo joins them again (${JSON.stringify(eol)})`, () => withChangedCell(async ({ service, replace, type, undoIn, state }) => {
				await type(1, whole, `B1${eol}b2${eol}`);
				await replace(2, 0, [`B3${eol}b4`]);
				const split = state();
				await undoIn();
				await undoIn(1);
				const undone = state();
				await service.rejectFile(notebookUri);
				assert.deepStrictEqual({ split, undone, rejected: state() }, {
					split: ['a', 'b1|b2| -> B1|b2|', 'b3|b4 -> B3|b4', 'c'],
					undone: ['a', 'b1|b2|b3|b4 -> B1|b2|B3|b4', 'c'],
					rejected: ['a', 'b1|b2|b3|b4', 'c'],
				});
			}, eol));
		}

		test('splitting inside a change splits the original at the same place', () => withChangedCell(async ({ service, replace, type, state }) => {
			await type(1, whole, 'B');
			await replace(2, 0, ['1\nb2\nB3\nb4']);
			const split = state();
			await service.rejectFile(notebookUri);
			assert.deepStrictEqual({ split, rejected: state().join('') }, { split: ['a', 'b -> B', '1|b2|b3|b4 -> 1|b2|B3|b4', 'c'], rejected: 'ab1|b2|b3|b4c' });
		}));

		test('joining a cell with the one before it keeps its changes', () => withChangedCell(async ({ replace, type, undoIn, state }) => {
			await type(0, { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 2 }, '\nB1\nb2\nB3\nb4');
			await replace(1, 1, []);
			const joined = state();
			await undoIn();
			await undoIn(0);
			assert.deepStrictEqual({ joined, undone: state() }, {
				joined: ['a|b1|b2|b3|b4 -> a|B1|b2|B3|b4', 'c'],
				undone: ['a', 'b1|b2|b3|b4 -> B1|b2|B3|b4', 'c'],
			});
		}));

		test('joining selected cells keeps their changes', () => withChangedCell(async ({ replace, state }) => {
			await replace(0, 3, ['a\nB1\nb2\nB3\nb4\nc']);
			assert.deepStrictEqual(state(), ['a|b1|b2|b3|b4|c -> a|B1|b2|B3|b4|c']);
		}));

		test('changes stay in cells that another program changed, moved or took apart', () => withChangedCell(async ({ service, replace, state }) => {
			await replace(0, 3, ['a', 'B1\nb2, edited\nB3\nb4\nb5', 'c']);
			const changed = state();
			await replace(0, 3, ['B1\nb2, edited\nB3\nb4\nb5', 'c', 'a']);
			const moved = state();
			await replace(0, 1, ['B1\nb2, edited', 'B3\nb4\nb5']);
			const apart = state();
			await service.rejectFile(notebookUri);
			assert.deepStrictEqual({ changed, moved, apart, rejected: state() }, {
				changed: ['a', 'b1|b2, edited|b3|b4|b5 -> B1|b2, edited|B3|b4|b5', 'c'],
				moved: ['b1|b2, edited|b3|b4|b5 -> B1|b2, edited|B3|b4|b5', 'c', 'a'],
				apart: ['b1|b2, edited -> B1|b2, edited', 'b3|b4|b5 -> B3|b4|b5', 'c', 'a'],
				rejected: ['b1|b2, edited', 'b3|b4|b5', 'c', 'a'],
			});
		}));

		test('changes come back with a deleted cell', () => withChangedCell(async ({ replace, state, undoIn }) => {
			await replace(1, 1, []);
			const deleted = state();
			await undoIn();
			assert.deepStrictEqual({ deleted, undone: state() }, { deleted: ['a', 'c'], undone: ['a', 'b1|b2|b3|b4 -> B1|b2|B3|b4', 'c'] });
		}));
	});
});
