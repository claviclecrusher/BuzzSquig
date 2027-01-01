/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize2 } from '../../../../nls.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorExtensions } from '../../../common/editor.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IMergeSession } from '../common/gitMerge.js';
import { GitMergeInput } from './gitMergeInput.js';
import { IMergeReport } from './gitMergeModel.js';
import { GitMergePane } from './gitMergePane.js';

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(GitMergePane, GitMergePane.ID, localize2('compareAndMerge', "Compare and Merge").value),
	[new SyncDescriptor(GitMergeInput)],
);

const inputsOf = (editorService: IEditorService) => editorService.editors.filter(editor => editor instanceof GitMergeInput);

// For the git extension.
CommandsRegistry.registerCommand('_gitMerge.open', async (accessor, session: IMergeSession) => {
	const editorService = accessor.get(IEditorService);
	const open = inputsOf(editorService).find(({ model }) => model.session.get().root === session.root);
	open?.model.replace(session);
	await editorService.openEditor(open ?? accessor.get(IInstantiationService).createInstance(GitMergeInput, session), { pinned: true });
});

// For the AI Assist extension.
CommandsRegistry.registerCommand('_gitMerge.report', (accessor, id: string, report: IMergeReport) => {
	for (const { model } of inputsOf(accessor.get(IEditorService))) {
		model.report(id, report);
	}
});
