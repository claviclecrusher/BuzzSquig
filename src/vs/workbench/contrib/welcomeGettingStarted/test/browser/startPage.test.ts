/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { Emitter } from '../../../../../base/common/event.js';
import { DisposableStore, IDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IEditorGroupView } from '../../../../browser/parts/editor/editor.js';
import { IAgentsModeService } from '../../../../services/agentsMode/common/agentsMode.js';
import { EditorService } from '../../../../services/editor/browser/editorService.js';
import { GroupDirection, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { createEditorParts, registerTestEditor, TestFileEditorInput, workbenchInstantiationService, workbenchTeardown } from '../../../../test/browser/workbenchTestServices.js';
import { GettingStartedInputSerializer } from '../../browser/gettingStarted.js';
import { GettingStartedInput } from '../../browser/gettingStartedInput.js';
import { StartPageContribution } from '../../browser/startPage.js';

const TEST_EDITOR_ID = 'testEditorForStartPage';
const TEST_EDITOR_INPUT_ID = 'testEditorInputForStartPage';

suite('StartPageContribution', () => {

	const disposables = new DisposableStore();

	teardown(async () => {
		await workbenchTeardown(testInstantiationService);
		disposables.clear();
	});

	let testInstantiationService: ReturnType<typeof workbenchInstantiationService>;

	async function setup(skipWelcome: boolean) {
		const instantiationService = testInstantiationService = workbenchInstantiationService(undefined, disposables);
		disposables.add(registerTestEditor(TEST_EDITOR_ID, [new SyncDescriptor(TestFileEditorInput)], TEST_EDITOR_INPUT_ID));
		const parts = await createEditorParts(instantiationService, disposables);
		instantiationService.stub(IEditorGroupsService, parts);
		instantiationService.stub(IEditorService, disposables.add(instantiationService.createInstance(EditorService, undefined)));

		const onDidChangeMode = disposables.add(new Emitter<boolean>());
		const agentsMode = new class extends mock<IAgentsModeService>() {
			override isActive = false;
			override onDidChange = onDidChangeMode.event;
		};
		instantiationService.stub(IAgentsModeService, agentsMode);
		instantiationService.stub(IWorkbenchEnvironmentService, new class extends mock<IWorkbenchEnvironmentService>() {
			override skipWelcome = skipWelcome;
		});

		const shown = new Set<number>();
		let created = 0;
		disposables.add(instantiationService.createInstance(class extends StartPageContribution {
			protected override createPage(group: IEditorGroupView): IDisposable {
				created++;
				shown.add(group.id);
				return toDisposable(() => shown.delete(group.id));
			}
		}));

		return {
			group: parts.mainPart.groups[0],
			parts,
			setAgentsMode: (active: boolean) => {
				agentsMode.isActive = active;
				onDidChangeMode.fire(active);
			},
			isShown: async () => {
				await timeout(1);
				return [...shown].join() === String(parts.mainPart.groups[0].id);
			},
			created: () => created
		};
	}

	const createInput = (path: string) => disposables.add(new TestFileEditorInput(URI.file(path), TEST_EDITOR_INPUT_ID));

	test('is shown while the editor area has no editor', async () => {
		const { group, parts, setAgentsMode, isShown, created } = await setup(false);
		const states: Record<string, boolean> = {};

		states.start = await isShown();
		const first = createInput('/first');
		await group.openEditor(first, { pinned: true });
		states.editorOpen = await isShown();
		const closed = group.closeEditor(first);
		const second = createInput('/second');
		await Promise.all([closed, group.openEditor(second, { pinned: true })]);
		await group.closeEditor(second);
		states.editorClosed = await isShown();
		const side = parts.mainPart.addGroup(group, GroupDirection.RIGHT);
		states.split = await isShown();
		parts.mainPart.removeGroup(side);
		states.splitClosed = await isShown();
		setAgentsMode(true);
		states.agentsMode = await isShown();
		setAgentsMode(false);
		states.agentsModeLeft = await isShown();

		assert.deepStrictEqual({ states, created: created() }, {
			states: { start: true, editorOpen: false, editorClosed: true, split: false, splitClosed: true, agentsMode: false, agentsModeLeft: true },
			created: 4
		});
	});

	test('is not shown with --skip-welcome', async () => {
		const { isShown } = await setup(true);
		assert.strictEqual(await isShown(), false);
	});

	test('restores walkthroughs, but no Welcome page of an earlier version', () => {
		testInstantiationService = workbenchInstantiationService(undefined, disposables);
		const serializer = new GettingStartedInputSerializer();
		const restore = (input: GettingStartedInput) => {
			const restored = serializer.deserialize(testInstantiationService, serializer.serialize(disposables.add(input)));
			return restored && disposables.add(restored).selectedCategory;
		};
		assert.deepStrictEqual([restore(new GettingStartedInput({ selectedCategory: 'a' })), restore(new GettingStartedInput({}))], ['a', undefined]);
	});

	ensureNoDisposablesAreLeakedInTestSuite();
});
