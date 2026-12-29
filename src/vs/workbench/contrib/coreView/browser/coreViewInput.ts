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
import { algorithmViewEditorId, coreViewEditorId } from '../common/coreView.js';

export const coreViewIcon = registerIcon('core-view-icon', Codicon.typeHierarchy, localize('coreViewIcon', "Icon of the structure view."));

export const algorithmViewIcon = registerIcon('algorithm-view-icon', Codicon.code, localize('algorithmViewIcon', "Icon of the algorithm view."));

export interface ICoreViewOptions extends IEditorOptions {
	/** The code the user comes from: the view starts there. */
	readonly from?: { readonly uri: URI; readonly line: number };
}

/** The view with the classes of the project. */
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
		return localize('coreView', "Structure View");
	}

	override getIcon(): ThemeIcon {
		return coreViewIcon;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof CoreViewInput;
	}
}

/** The view with only the important code and the changes of the AI. */
export class AlgorithmViewInput extends EditorInput {

	static readonly ID = 'workbench.input.algorithmView';
	static readonly resource = URI.from({ scheme: 'core-view', path: '/algorithms' });

	private static _instance: AlgorithmViewInput | undefined;
	static get instance(): AlgorithmViewInput {
		if (!AlgorithmViewInput._instance || AlgorithmViewInput._instance.isDisposed()) {
			AlgorithmViewInput._instance = new AlgorithmViewInput();
		}
		return AlgorithmViewInput._instance;
	}

	readonly resource = AlgorithmViewInput.resource;

	override get typeId(): string {
		return AlgorithmViewInput.ID;
	}

	override get editorId(): string {
		return algorithmViewEditorId;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		return localize('algorithmView', "Algorithm View");
	}

	override getIcon(): ThemeIcon {
		return algorithmViewIcon;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof AlgorithmViewInput;
	}
}
