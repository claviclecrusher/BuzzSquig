/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ILabelService } from '../../../../../platform/label/common/label.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { TestContextService, TestStorageService } from '../../../../test/common/workbenchTestServices.js';
import { IAiReviewFile, IAiReviewService } from '../../../aiReview/common/aiReview.js';
import { CoreProjectService, projectsCommand } from '../../browser/coreProjectService.js';

suite('CoreProjectService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const root = URI.file('/work');
	const at = (path: string) => URI.joinPath(root, path);

	/** `pick` gets what the lists offer, one after the other, and says which to take. */
	function setup(repositories: string[], pick: (labels: string[]) => string | undefined = () => undefined) {
		const storage = store.add(new TestStorageService());
		store.add(CommandsRegistry.registerCommand(projectsCommand, () => { }));
		const found = { repositories: repositories.map(at), folders: ['', 'nanotron', 'nanotron/src', 'notes'].map(at) };
		const activeEditorChange = store.add(new Emitter<void>());
		const editor = { activeEditor: undefined as unknown, onDidActiveEditorChange: activeEditorChange.event };
		const pending = ['nanotron/a.py', 'nanotron/b.py', 'nanogpt/a.py'].map(path => ({ uri: at(path), hunks: observableValue('hunks', [{}]) }) as unknown as IAiReviewFile);
		return {
			openFile: (path: string) => {
				editor.activeEditor = { resource: at(path) };
				activeEditorChange.fire();
			},
			/** As in a window that is opened anew. */
			start: () => {
				const window = store.add(new DisposableStore());
				return window.add(new CoreProjectService(
					new TestContextService(new Workspace('test', [{ uri: root, name: 'work', index: 0, toResource: at } as never])),
					storage,
					{ executeCommand: async () => found, onDidExecuteCommand: Event.None } as unknown as ICommandService,
					{
						pick: async (items: Promise<{ label?: string; description?: string }[]>) => {
							const shown = (await items).filter(({ label }) => label);
							const picked = pick(shown.map(({ label, description }) => description ? `${label}: ${description}` : label!));
							return shown.find(({ label }) => label === picked);
						}
					} as unknown as IQuickInputService,
					{ getUriLabel: (uri: URI) => uri.path.slice(root.path.length + 1) } as ILabelService,
					editor as unknown as IEditorService,
					{ pendingFiles: observableValue('files', pending) } as unknown as IAiReviewService,
					new NullLogService(),
				));
			},
		};
	}

	test('starts with the repository of the open file, and keeps it', async () => {
		const { start, openFile } = setup(['nanotron', 'nanogpt']);
		const service = start();
		const names = [service.current.get().name];
		await service.load();
		names.push(service.current.get().name);
		openFile('notes/a.py');
		names.push(service.current.get().name);
		openFile('nanotron/src/a.py');
		names.push(service.current.get().name);
		openFile('nanogpt/a.py');
		names.push(service.current.get().name);
		await timeout(0);
		names.push(start().current.get().name);
		assert.deepStrictEqual(names, ['work', 'work', 'work', 'nanotron', 'nanotron', 'nanotron']);
	});

	test('a repository that is the opened folder hides those inside of it', async () => {
		const { start } = setup(['', 'nanotron'], () => 'work (Everything)');
		const service = start();
		await service.load();
		const shown = () => [service.current.get().name, service.contains(at('a.py')), service.contains(at('nanotron/a.py'))];
		const before = shown();
		await service.choose();
		assert.deepStrictEqual([before, shown()], [['work', true, false], ['work (Everything)', true, true]]);
	});

	test('the user chooses a repository, everything or any folder', async () => {
		const offered: string[][] = [];
		const answers = ['nanogpt', 'work', 'Choose Another Folder…', 'nanotron/src', undefined];
		const { start } = setup(['nanotron', 'nanogpt'], labels => {
			offered.push(labels);
			return answers.shift();
		});
		const service = start();
		const chosen: (string | undefined)[] = [];
		for (let time = 0; time < 4; time++) {
			await service.choose();
			chosen.push(service.current.get().uri);
		}
		assert.deepStrictEqual({ offered, chosen }, {
			offered: [
				['nanogpt: 1 AI change', 'nanotron: 2 AI changes', 'work: Everything that is open · 3 AI changes · current', 'Choose Another Folder…'],
				['nanogpt: 1 AI change · current', 'nanotron: 2 AI changes', 'work: Everything that is open · 3 AI changes', 'Choose Another Folder…'],
				['nanogpt: 1 AI change', 'nanotron: 2 AI changes', 'work: Everything that is open · 3 AI changes · current', 'Choose Another Folder…'],
				['nanotron', 'nanotron/src', 'notes'],
				['nanogpt: 1 AI change', 'nanotron: 2 AI changes', 'src: nanotron/src · current', 'work: Everything that is open · 3 AI changes', 'Choose Another Folder…'],
			],
			chosen: [at('nanogpt').toString(), undefined, at('nanotron/src').toString(), at('nanotron/src').toString()],
		});
	});
});
