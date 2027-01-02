/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Emitter } from '../../../../../base/common/event.js';
import { IReference } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { EditSources, TextModelEditSource } from '../../../../../editor/common/textModelEditSource.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { createFileSystemProviderError, FileChangeType, FileSystemProviderErrorCode, FileType, IFileChange, IStat } from '../../../../../platform/files/common/files.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { TextModelResolverService } from '../../../../services/textmodelResolver/common/textModelResolverService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestContextService } from '../../../../test/common/workbenchTestServices.js';
import { CoreMarksService } from '../../browser/coreMarksService.js';

/** Files behind a connection that can be down. Changes are told only by `changes`. */
class RemoteFiles extends InMemoryFileSystemProvider {
	isDown = false;
	readonly changes = new Emitter<readonly IFileChange[]>();
	override readonly onDidChangeFile = this.changes.event;

	/** The path of a symbolic link. */
	link: string | undefined;

	override async stat(resource: URI): Promise<IStat> {
		const stat = await super.stat(resource);
		return resource.path === this.link ? { ...stat, type: stat.type | FileType.SymbolicLink } : stat;
	}

	override async readFile(resource: URI): Promise<Uint8Array> {
		if (this.isDown) {
			throw createFileSystemProviderError('connection lost', FileSystemProviderErrorCode.Unavailable);
		}
		return super.readFile(resource);
	}

	override readFileStream(resource: URI): ReturnType<InMemoryFileSystemProvider['readFileStream']> {
		if (this.isDown) {
			throw createFileSystemProviderError('connection lost', FileSystemProviderErrorCode.Unavailable);
		}
		return super.readFileStream(resource);
	}
}

suite('CoreMarksService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const root = URI.from({ scheme: 'test-remote', path: '/project' });
	const at = (path: string) => URI.joinPath(root, path);
	const code = ['import a', '', 'def one():', '    return 1', '', 'def two():', '    return 2', '', 'def three():', '    return 3', ''].join('\n');

	const markOf = (path: string, startLine: number, endLine: number, firstLine: string, lastLine: string) => ({ path, startLine, endLine, firstLine, lastLine });
	const two = markOf('a.py', 6, 7, 'def two():', 'return 2');
	const other = markOf('other.py', 1, 1, 'x = 1', 'x = 1');

	async function setup(marks?: readonly object[], isDown = false) {
		const files = store.add(new RemoteFiles());
		store.add(files.changes);
		const fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider(root.scheme, files));
		const write = (path: string, text: string) => fileService.writeFile(at(path), VSBuffer.fromString(text));
		const writeMarks = (marks: readonly object[]) => write('.nazar/view/algorithm.json', JSON.stringify({ version: 1, marks }));
		await write('a.py', code);
		if (marks) {
			await writeMarks(marks);
		}
		files.isDown = isDown;
		const instantiationService = workbenchInstantiationService({ fileService: () => fileService }, store);
		instantiationService.stub(IWorkspaceContextService, new TestContextService(new Workspace('test', [{ uri: root, name: 'project', index: 0, toResource: at } as never])));
		instantiationService.stub(ITextModelService, store.add(instantiationService.createInstance(TextModelResolverService)));
		const service = store.add(instantiationService.createInstance(CoreMarksService));
		await service.whenReady();
		const textFiles = instantiationService.get(ITextFileService);
		let reference: IReference<IResolvedTextEditorModel> | undefined;
		return {
			files, service, write, writeMarks,
			saved: async (): Promise<unknown[]> => JSON.parse((await fileService.readFile(at('.nazar/view/algorithm.json'))).value.toString()).marks,
			shown: () => service.marks.get().map(({ path, startLine, endLine, isLost }) => isLost ? `${path} lost` : `${path} ${startLine}-${endLine}`),
			open: async (): Promise<ITextModel> => {
				reference = await instantiationService.get(ITextModelService).createModelReference(at('a.py'));
				return reference.object.textEditorModel;
			},
			close: async () => {
				// An unsaved file stays loaded. This is how an editor drops what is not saved.
				await textFiles.revert(at('a.py'), { soft: true });
				reference?.dispose();
				// The model of the file goes a moment later.
				await timeout(1);
			},
			save: async () => {
				await textFiles.save(at('a.py'), { force: true });
				await timeout(5);
			},
			reload: async () => {
				await textFiles.files.get(at('a.py'))!.resolve({ forceReadFromFile: true });
			},
		};
	}

	const edit = (model: ITextModel, range: Range, text: string, source?: TextModelEditSource) => model.pushEditOperations(null, [{ range, text }], () => null, undefined, source);

	test('does not replace marks that could not be read', async () => {
		const { files, service, saved } = await setup([two, other], true);
		files.isDown = false;
		await service.add(at('a.py'), 9, 10);
		assert.deepStrictEqual(await saved(), [two, markOf('a.py', 9, 10, 'def three():', 'return 3'), other]);
	});

	test('does not write through a symbolic link of the project', async () => {
		const { files, service, saved, shown } = await setup([two]);
		files.link = '/project/.nazar/view';
		const isAdded = await service.add(at('a.py'), 9, 10);
		assert.deepStrictEqual({ isAdded, saved: await saved(), shown: shown() }, { isAdded: false, saved: [two], shown: ['a.py 6-7'] });
	});

	test('keeps marks that came from elsewhere without notice', async () => {
		const { service, saved, writeMarks } = await setup([two]);
		await writeMarks([two, other]);
		await service.add(at('a.py'), 9, 10);
		assert.deepStrictEqual(await saved(), [two, markOf('a.py', 9, 10, 'def three():', 'return 3'), other]);
	});

	test('a mark is lost with its code and comes back with it', async () => {
		const { open, save, saved, shown, close } = await setup([two]);
		const model = await open();
		edit(model, new Range(6, 1, 9, 1), '');
		await save();
		assert.deepStrictEqual([shown(), await saved()], [['a.py lost'], [two]]);
		await model.undo();
		await save();
		assert.deepStrictEqual([shown(), await saved()], [['a.py 6-7'], [two]]);
		await close();
	});

	test('a mark gets its lines back when their removal is undone', async () => {
		const { shown, open, close } = await setup([markOf('a.py', 6, 10, 'def two():', 'return 3')]);
		const model = await open();
		const states: string[][] = [];
		for (const removed of [new Range(9, 1, 11, 1), new Range(4, 1, 7, 1)]) {
			model.pushStackElement();
			edit(model, removed, '');
			states.push(shown());
			await model.undo();
			states.push(shown());
		}
		await close();
		assert.deepStrictEqual(states, [['a.py 6-9'], ['a.py 6-10'], ['a.py 4-7'], ['a.py 6-10']]);
	});

	test('a mark finds its code after another version of the file was loaded', async () => {
		const { open, write, reload, shown, close } = await setup([two]);
		await open();
		await write('a.py', code.replace('import a', 'import b\nimport c').replace('return 3', 'return 4'));
		await reload();
		assert.deepStrictEqual(shown(), ['a.py 7-8']);
		await close();
	});

	test('a mark keeps all its lines when those around and in it are changed in another version of the file', async () => {
		const { open, write, reload, shown, close } = await setup([markOf('a.py', 3, 7, 'def one():', 'return 2')]);
		await open();
		const states: string[][] = [];
		for (const text of [
			// From above it to its second line, and back.
			code.replace('import a', 'import b\nimport c').replace('return 1', 'return 5'),
			code,
			// Its first line is another one as well.
			code.replace('import a', 'import b').replace('def one', 'def first'),
			code,
			// From its last but one line to below it.
			code.replace('def two', 'def second').replace('return 3', 'return 4\n'),
			code,
			// Right above it.
			code.replace('import a\n', 'import a\nimport b\nimport c'),
		]) {
			await write('a.py', text);
			await reload();
			states.push(shown());
		}
		await close();
		assert.deepStrictEqual(states, [['a.py 4-8'], ['a.py 3-7'], ['a.py 3-7'], ['a.py 3-7'], ['a.py 3-7'], ['a.py 3-7'], ['a.py 4-8']]);
	});

	test('a mark finds its code after edits of its first line were not saved', async () => {
		const { open, close, shown } = await setup([two]);
		edit(await open(), new Range(6, 1, 6, 11), 'def second():');
		await close();
		await open();
		assert.deepStrictEqual(shown(), ['a.py 6-7']);
		await close();
	});

	test('a mark moves with its code to another place', async () => {
		const { open, shown, close } = await setup([two]);
		const model = await open();
		edit(model, new Range(6, 1, 9, 1), '');
		edit(model, new Range(1, 1, 1, 1), 'def two():\n    return 2\n\n');
		assert.deepStrictEqual(shown(), ['a.py 1-2']);
		await close();
	});

	test('marks follow a file that another program moves', async () => {
		const other = 'x = 1\n';
		const cases: Record<string, { readonly removed?: string; readonly added: Record<string, string>; readonly told?: string }> = {
			'to another folder': { added: { 'nets/a.py': code } },
			'to another name, next to a new file': { added: { 'new.py': other, 'b.py': code } },
			'with its folder': { removed: 'old/a.py', added: { 'new/a.py': code }, told: 'new' },
			'changed on the way': { added: { 'nets/a.py': `import b\n${code}` } },
			'deleted, with new code of the same name elsewhere': { added: { 'nets/a.py': other } },
			'written anew': { added: { 'a.py': code } },
		};
		const outcome = await Promise.all(Object.values(cases).map(async ({ removed = 'a.py', added, told }) => {
			const { files, write, shown, saved } = await setup([{ ...two, path: removed }]);
			await files.delete(at('a.py'), { recursive: false, useTrash: false, atomic: false });
			for (const [path, text] of Object.entries(added)) {
				await write(path, text);
			}
			files.changes.fire([{ type: FileChangeType.DELETED, resource: at(removed) }, ...(told ? [told] : Object.keys(added)).map(path => ({ type: FileChangeType.ADDED, resource: at(path) }))]);
			await timeout(1100);
			return [...shown(), ...(await saved() as { path: string }[]).map(({ path }) => path)].join(', ');
		}));
		assert.deepStrictEqual(Object.fromEntries(Object.keys(cases).map((name, index) => [name, outcome[index]])), {
			'to another folder': 'nets/a.py 6-7, nets/a.py',
			'to another name, next to a new file': 'b.py 6-7, b.py',
			'with its folder': 'new/a.py 6-7, new/a.py',
			'changed on the way': 'nets/a.py 6-7, nets/a.py',
			'deleted, with new code of the same name elsewhere': 'a.py 6-7, a.py',
			'written anew': 'a.py 6-7, a.py',
		});
	});

	test('marks can be removed after others changed them', async () => {
		const { service, saved, writeMarks } = await setup([two]);
		const { id } = service.marks.get()[0];
		await writeMarks([two, other]);
		await service.remove([id]);
		assert.deepStrictEqual(await saved(), [other]);
	});

	test('a mark follows code that is written anew', async () => {
		const { open, shown, close } = await setup([two]);
		const model = await open();
		edit(model, new Range(6, 1, 8, 1), 'def second():\n    x = 2\n    return x\n');
		assert.deepStrictEqual(shown(), ['a.py 6-8']);
		edit(model, new Range(6, 1, 8, model.getLineMaxColumn(8)), 'def third():\n    y = 1\n    y = 2\n    return y');
		assert.deepStrictEqual(shown(), ['a.py 6-9']);
		edit(model, new Range(6, 1, 9, model.getLineMaxColumn(9)), '');
		edit(model, new Range(6, 1, 6, 1), 'y = 1');
		assert.deepStrictEqual(shown(), ['a.py 6-6']);
		await close();
	});

	test('a mark grows with what the user types at its ends, and not with what others add there', async () => {
		const { open, shown, close } = await setup([two]);
		const model = await open();
		const states: string[] = [];
		const type = (range: Range, text: string) => edit(model, range, text, EditSources.cursor({ kind: 'type' }));
		const steps: [string, () => unknown][] = [
			['added below', () => edit(model, new Range(7, 13, 7, 13), '\n    print(2)')],
			['added above', () => edit(model, new Range(6, 1, 6, 1), '@cached\n')],
			['typed below', () => type(new Range(8, 13, 8, 13), '\n')],
			['typed there', () => type(new Range(9, 1, 9, 1), '    x = 1')],
			['typed above', () => type(new Range(7, 1, 7, 1), '# two\n')],
			['undone', async () => { await model.undo(); }],
			['undone again', async () => { await model.undo(); await model.undo(); }],
			['redone', async () => { await model.redo(); await model.redo(); await model.redo(); }],
			['the last line replaced', () => edit(model, new Range(10, 5, 10, 10), 'y = 1\n    return y')],
			['the last line kept in more', () => edit(model, new Range(11, 5, 11, 13), 'y += 1\n    return y\n    print(y)')],
			['taken back', async () => { await model.undo(); }],
		];
		for (const [name, step] of steps) {
			model.pushStackElement();
			await step();
			model.pushStackElement();
			states.push(`${name}: ${shown()}`);
		}
		await close();
		assert.deepStrictEqual(states, [
			'added below: a.py 6-7',
			'added above: a.py 7-8',
			'typed below: a.py 7-9',
			'typed there: a.py 7-9',
			'typed above: a.py 7-10',
			'undone: a.py 7-9',
			'undone again: a.py 7-8',
			'redone: a.py 7-10',
			'the last line replaced: a.py 7-11',
			'the last line kept in more: a.py 7-12',
			'taken back: a.py 7-11',
		]);
	});
});
