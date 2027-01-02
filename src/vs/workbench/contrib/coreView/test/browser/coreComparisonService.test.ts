/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { IReference } from '../../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { TextModelResolverService } from '../../../../services/textmodelResolver/common/textModelResolverService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestContextService } from '../../../../test/common/workbenchTestServices.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { checkRulesCommand, CoreComparisonService, IFoundBlock, rulesInProject } from '../../browser/coreComparisonService.js';
import { CoreProject } from '../../common/coreProject.js';
import { ICoreProjectService } from '../../common/coreView.js';

suite('CoreComparisonService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const root = URI.from({ scheme: 'test-remote', path: '/project' });
	const at = (path: string) => URI.joinPath(root, path);
	const code = ['import a', '', 'def one():', '    return 1', '', 'def two():', '    return 2', ''].join('\n');

	/** `answer` is what the assistant finds for a rule. It reports that `times` times. */
	async function setup(rules: string, answer: (rule: string) => IFoundBlock[] | undefined | Promise<IFoundBlock[]>, times = 1) {
		const fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider(root.scheme, store.add(new InMemoryFileSystemProvider())));
		const write = (path: string, text: string) => fileService.writeFile(at(path), VSBuffer.fromString(text));
		await write('a.py', code);
		await write('.nazar/rules.md', rules);
		const instantiationService = workbenchInstantiationService({ fileService: () => fileService }, store);
		instantiationService.stub(IWorkspaceContextService, new TestContextService(new Workspace('test', [{ uri: root, name: 'project', index: 0, toResource: at } as never])));
		instantiationService.stub(ITextModelService, store.add(instantiationService.createInstance(TextModelResolverService)));
		const project = observableValue('project', new CoreProject(undefined, 'project', new Set()));
		instantiationService.stub(ICoreProjectService, { current: project, load: async () => { } } as Partial<ICoreProjectService> as ICoreProjectService);
		const requests: { readonly rule: string; readonly isPartial: boolean; readonly blocks: readonly { readonly title: string; readonly isChanged: boolean }[]; readonly excluded: readonly unknown[] }[] = [];
		store.add(CommandsRegistry.registerCommand(checkRulesCommand, () => { }));
		instantiationService.stub(ICommandService, {
			executeCommand: async (_id: string, rules: (typeof requests[number] & { readonly id: string })[]) => {
				let missing = 0;
				for (const rule of rules) {
					requests.push(rule);
					const found = await answer(rule.rule);
					if (found) {
						for (let time = 0; time < times; time++) {
							await service.take(rule.id, found);
						}
					} else {
						missing++;
					}
				}
				return { missing };
			}
		} as never);
		const service: CoreComparisonService = store.add(instantiationService.createInstance(CoreComparisonService));
		await service.whenReady();
		let reference: IReference<IResolvedTextEditorModel> | undefined;
		return {
			service, write, requests, fileService, project,
			shown: async () => {
				await settled();
				return service.rules.get().map(({ text, isChecked, blocks }) => `${text}${isChecked ? '' : ' (new)'}: ${blocks.map(({ title, state, places }) => `${title} ${state} ${places.map(({ startLine, endLine, isLost }) => isLost ? 'lost' : `${startLine}-${endLine}`).join(' ')}`).join(', ')}`);
			},
			remove: (path: string) => fileService.del(at(path)),
			saved: async () => JSON.parse((await fileService.readFile(at('.nazar/view/comparison.json'))).value.toString()).rules,
			open: async (): Promise<ITextModel> => {
				reference = await instantiationService.get(ITextModelService).createModelReference(at('a.py'));
				return reference.object.textEditorModel;
			},
			close: async () => {
				await instantiationService.get(ITextFileService).revert(at('a.py'));
				reference?.dispose();
				await settled();
			},
		};
	}

	const settled = () => timeout(5);
	const found = (title: string, startLine: number, endLine: number, verdict = 'kept'): IFoundBlock => ({ title, verdict, reason: '', places: [{ uri: at('a.py'), startLine, endLine }] });
	const edit = (model: ITextModel, range: Range, text: string) => model.pushEditOperations(null, [{ range, text }], () => null);
	const idOf = (service: CoreComparisonService, text: string) => service.rules.get().find(rule => rule.text === text)!.id;

	test('shows what the assistant finds, and follows the code', async () => {
		const { service, shown, open, close } = await setup('- One\n- Two\n- Talk\n- Later', rule => rule === 'One' ? [found('is one', 3, 4)] : rule === 'Two' ? [found('is two', 6, 7, 'broken'), found('import', 1, 1)] : rule === 'Talk' ? [] : undefined);
		assert.deepStrictEqual(await shown(), ['One (new): ', 'Two (new): ', 'Talk (new): ', 'Later (new): ']);
		await service.check();
		assert.deepStrictEqual(await shown(), ['One: is one kept 3-4', 'Two: is two broken 6-7, import kept 1-1', 'Talk: ', 'Later (new): ']);
		const model = await open();
		edit(model, new Range(1, 1, 1, 1), '# new\n');
		assert.deepStrictEqual(await shown(), ['One: is one kept 4-5', 'Two: is two broken 7-8, import kept 2-2', 'Talk: ', 'Later (new): ']);
		edit(model, new Range(5, 12, 5, 13), '3');
		assert.deepStrictEqual((await shown())[0], 'One: is one check 4-5');
		edit(model, new Range(5, 12, 5, 13), '1');
		assert.deepStrictEqual((await shown())[0], 'One: is one kept 4-5');
		edit(model, new Range(7, 1, 9, 1), '');
		assert.deepStrictEqual((await shown())[1], 'Two: is two check lost, import kept 2-2');
		await close();
	});

	test('a changed rule needs a check, and rules that are gone are forgotten with the next check of all', async () => {
		const { service, write, shown, saved } = await setup('- Keep the number at 1\n- Two', rule => [found(rule, 3, 4)]);
		await service.check();
		await write('.nazar/rules.md', '- Keep the number at 2');
		await service.refresh();
		assert.deepStrictEqual([await shown(), (await saved()).length], [['Keep the number at 2: Keep the number at 1 check 3-4'], 2]);
		await service.check();
		assert.deepStrictEqual([await shown(), (await saved()).map(({ rule }: { rule: string }) => rule)], [['Keep the number at 2: Keep the number at 2 kept 3-4'], ['Keep the number at 2']]);
	});

	test('the rules of the chosen project hold next to those of the opened folder', async () => {
		const { service, write, project, fileService, shown } = await setup('- One', rule => [{ ...found(rule, 1, 2), places: [{ uri: at('inner/b.py'), startLine: 1, endLine: 2 }] }]);
		await write('inner/b.py', code);
		await write('inner/.nazar/rules.md', '- Inner');
		const states = [await shown()];
		project.set(new CoreProject(at('inner').toString(), 'inner', new Set()), undefined);
		await service.whenReady();
		states.push(await shown());
		await service.check();
		states.push(await shown());
		const linked = await service.link(idOf(service, 'Inner'), at('a.py'), 1, 1);
		const saved = JSON.parse((await fileService.readFile(at('inner/.nazar/view/comparison.json'))).value.toString()).rules.length;
		project.set(new CoreProject(undefined, 'project', new Set()), undefined);
		await service.whenReady();
		states.push(await shown());
		assert.deepStrictEqual({ states, linked, saved }, {
			states: [['One (new): '], ['Inner (new): ', 'One (new): '], ['Inner: Inner kept 1-2', 'One: One kept 1-2'], ['One: One kept 1-2']],
			linked: false,
			saved: 1,
		});
	});

	test('code can be linked by hand and taken out', async () => {
		const { service, shown, requests, saved } = await setup('- One', () => [found('is one', 3, 4), found('import', 1, 1)]);
		assert.strictEqual(await service.link(idOf(service, 'One'), at('a.py'), 6, 7), true);
		assert.deepStrictEqual(await shown(), ['One (new):  check 6-7']);
		await service.check();
		assert.deepStrictEqual(await shown(), ['One:  check 6-7, is one kept 3-4, import kept 1-1']);
		await service.unlink([service.rules.get()[0].blocks[2].places[0].id]);
		await service.check();
		assert.deepStrictEqual([await shown(), requests[1].excluded.length, (await saved())[0].excluded.length], [['One:  check 6-7, is one kept 3-4'], 1, 1]);
		await service.link(idOf(service, 'One'), at('a.py'), 1, 2);
		await service.check();
		assert.deepStrictEqual([await shown(), service.rules.get()[0].blocks.map(({ isOutdated }) => isOutdated)], [['One:  check 6-7, is one kept 3-4, import kept 1-2'], [false, false, false]]);
		assert.strictEqual(await service.link(idOf(service, 'One'), URI.from({ scheme: root.scheme, path: '/elsewhere.py' }), 1, 1), false);
	});

	test('linked code that belongs to two blocks can be taken out of each', async () => {
		const { service, shown } = await setup('- One', () => [found('first', 3, 4), found('second', 3, 4)]);
		await service.link(idOf(service, 'One'), at('a.py'), 3, 4);
		await service.check();
		const ids = service.rules.get()[0].blocks.flatMap(({ places }) => places.map(({ id }) => id));
		assert.deepStrictEqual([await shown(), new Set(ids).size], [['One: first kept 3-4, second kept 3-4'], 2]);
	});

	test('code that changes during a check of other blocks stays', async () => {
		let change = () => { };
		const { service, shown, open, close, requests } = await setup('- One', () => {
			change();
			return requests.length === 1 ? [found('a', 3, 4), found('b', 6, 7)] : [found('a', 3, 4)];
		});
		await service.check();
		const model = await open();
		edit(model, new Range(4, 12, 4, 13), '3');
		await settled();
		change = () => edit(model, new Range(7, 12, 7, 13), '9');
		await service.checkChanged();
		assert.deepStrictEqual([await shown(), requests[1].isPartial], [['One: a kept 3-4, b check 6-7'], true]);
		await close();
	});

	test('a second answer takes the place of the first', async () => {
		const { service, shown, open, close, requests } = await setup('- One', () => requests.length === 1 ? [found('a', 3, 4), found('b', 6, 7)] : [found('new', 3, 4)], 2);
		await service.check();
		edit(await open(), new Range(4, 12, 4, 13), '3');
		await settled();
		await service.checkChanged();
		assert.deepStrictEqual(await shown(), ['One: b kept 6-7, new kept 3-4']);
		await close();
	});

	test('what got no answer is not asked again by itself', async () => {
		const { service, write, requests } = await setup('- One\n- Two', rule => rule === 'One' ? [found('is one', 3, 4)] : undefined);
		await service.check();
		await service.checkChanged();
		await write('.nazar/rules.md', '- One\n- Two, and more');
		await service.refresh();
		await service.checkChanged();
		assert.deepStrictEqual(requests.map(({ rule }) => rule), ['One', 'Two', 'Two, and more']);
	});

	test('all lines that are linked by hand belong to the rule, also when the assistant found some of them', async () => {
		const { service, shown } = await setup('- One', () => [found('is one', 4, 4)]);
		await service.check();
		await service.link(idOf(service, 'One'), at('a.py'), 3, 4);
		assert.deepStrictEqual(await shown(), ['One: is one kept 4-4,  check 3-4']);
		await service.check();
		assert.deepStrictEqual(await shown(), ['One: is one kept 3-4']);
	});

	test('a line that was taken out does not hide the code around it', async () => {
		const { service, shown, requests } = await setup('- One', () => requests.length > 1 ? [found('all', 1, 7, 'broken')] : [found('import', 1, 1)]);
		await service.check();
		await service.unlink([service.rules.get()[0].blocks[0].places[0].id]);
		await service.check();
		assert.deepStrictEqual(await shown(), ['One: all broken 1-7']);
	});

	test('the start of a comment without an end hides nothing', async () => {
		const { shown } = await setup('- Never leave `<!--` in a page\n- Two', () => []);
		assert.deepStrictEqual(await shown(), ['Never leave `<!--` in a page (new): ', 'Two (new): ']);
	});

	test('the code of a deleted file is not there any more', async () => {
		const { service, shown, open, close, remove } = await setup('- One', () => [found('is one', 3, 4)]);
		await service.check();
		await open();
		const before = await shown();
		await remove('a.py');
		await timeout(250);
		assert.deepStrictEqual([before, await shown()], [['One: is one kept 3-4'], ['One: is one check lost']]);
		await close();
	});

	test('answers that are not saved yet stay when the file changes or cannot be written', async () => {
		let meanwhile = async () => { };
		const { service, write, shown, saved, fileService } = await setup('- One\n- Two', async rule => {
			if (rule === 'Two') {
				await meanwhile();
			}
			return [found(rule, 3, 4)];
		});
		meanwhile = async () => {
			await write('.nazar/view/comparison.json', '{ "version": 1, "rules": [] }');
			await service.refresh();
		};
		await service.check();
		assert.deepStrictEqual([await shown(), (await saved()).length], [['One: One kept 3-4', 'Two: Two kept 3-4'], 2]);

		const writeFile = fileService.writeFile.bind(fileService);
		let linked: Promise<boolean> | undefined;
		meanwhile = async () => {
			fileService.writeFile = async () => {
				await timeout(20);
				fileService.writeFile = writeFile;
				throw new Error('No connection');
			};
			linked = service.link(idOf(service, 'One'), at('a.py'), 6, 7);
			await timeout(10);
		};
		await service.check();
		assert.deepStrictEqual([await linked, await shown(), (await saved()).length], [false, ['One: One kept 3-4', 'Two: Two kept 3-4'], 2]);
	});

	test('a check of one project keeps what was found in the others', async () => {
		let answer = [found('in a', 3, 4), { ...found('in b', 3, 4), places: [{ uri: at('b/b.py'), startLine: 3, endLine: 4 }] }];
		const { service, write, shown, requests, project } = await setup('- One', () => answer);
		await write('b/b.py', code);
		await service.check();
		const both = await shown();
		const repositories = new Set([root.toString(), at('b').toString()]);
		project.set(new CoreProject(at('b').toString(), 'b', repositories), undefined);
		answer = [{ ...found('new in b', 6, 7), places: [{ uri: at('b/b.py'), startLine: 6, endLine: 7 }] }];
		await service.check();
		const inProject = rulesInProject(service.rules.get(), project.get()).flatMap(({ blocks }) => blocks.map(({ title }) => title));
		assert.deepStrictEqual({ both, after: await shown(), inProject, asked: requests.map(({ blocks }) => blocks.map(({ title }) => title)) }, {
			both: ['One: in a kept 3-4, in b kept 3-4'],
			after: ['One: in a kept 3-4, new in b kept 6-7'],
			inProject: ['new in b'],
			asked: [[], ['in b']],
		});
	});

	test('a damaged file is not overwritten', async () => {
		const { service, write, saved, requests } = await setup('- One', () => [found('is one', 3, 4)]);
		await write('.nazar/view/comparison.json', '<<<<<<<');
		await service.refresh();
		assert.strictEqual(await service.link(idOf(service, 'One'), at('a.py'), 6, 7), false);
		await service.check();
		assert.deepStrictEqual(requests, []);
		await assert.rejects(saved);
	});
});
