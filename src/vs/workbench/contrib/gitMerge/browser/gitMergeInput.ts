/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { EditorInputCapabilities, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { gitMergeEditorId, IMergeSession } from '../common/gitMerge.js';
import { GitMergeModel } from './gitMergeModel.js';

const gitMergeIcon = registerIcon('git-merge-view-icon', Codicon.gitMerge, localize('gitMergeIcon', "Icon of the tab that compares and merges."));

/** The tab in which both sides of a repository are compared and merged. There is one for each repository. */
export class GitMergeInput extends EditorInput {

	static readonly ID = 'workbench.input.gitMerge';

	readonly resource: URI;
	readonly model: GitMergeModel;

	constructor(
		session: IMergeSession,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		this.resource = URI.from({ scheme: 'git-merge', path: session.root.startsWith('/') ? session.root : `/${session.root}` });
		this.model = this._register(instantiationService.createInstance(GitMergeModel, session));
	}

	override get typeId(): string {
		return GitMergeInput.ID;
	}

	override get editorId(): string {
		return gitMergeEditorId;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		const { branch, upstream } = this.model.session.get();
		return upstream ? localize('mergeInto', "Merge {0} into {1}", upstream, branch) : localize('mergeConflicts', "Merge Conflicts");
	}

	override getIcon(): ThemeIcon {
		return gitMergeIcon;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof GitMergeInput && other.resource.toString() === this.resource.toString();
	}
}
