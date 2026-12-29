/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { EditorInputCapabilities, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { coreViewEditorId } from '../common/coreView.js';

export const coreViewIcon = registerIcon('core-view-icon', Codicon.typeHierarchy, localize('coreViewIcon', "Icon of the class view."));

export interface ICoreViewOptions extends IEditorOptions {
	/** The code the user comes from: the view starts there. */
	readonly from?: { readonly uri: URI; readonly line: number };
}

export class CoreViewInput extends EditorInput {

	static readonly ID = 'workbench.input.coreView';
	static readonly resource = URI.from({ scheme: 'core-view', path: '/core' });

	private static _instance: CoreViewInput | undefined;
	static get instance(): CoreViewInput {
		if (!CoreViewInput._instance || CoreViewInput._instance.isDisposed()) {
			CoreViewInput._instance = new CoreViewInput();
		}
		return CoreViewInput._instance;
	}

	readonly resource = CoreViewInput.resource;

	override get typeId(): string {
		return CoreViewInput.ID;
	}

	override get editorId(): string {
		return coreViewEditorId;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		return localize('coreView', "Class View");
	}

	override getIcon(): ThemeIcon {
		return coreViewIcon;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof CoreViewInput;
	}
}
