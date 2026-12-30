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
import { aiViewEditorId, algorithmViewEditorId, comparisonViewEditorId, coreViewEditorId } from '../common/coreView.js';

export const coreViewIcon = registerIcon('core-view-icon', Codicon.typeHierarchy, localize('coreViewIcon', "Icon of the structure view."));

export const algorithmViewIcon = registerIcon('algorithm-view-icon', Codicon.code, localize('algorithmViewIcon', "Icon of the algorithm view."));

export const aiViewIcon = registerIcon('ai-view-icon', Codicon.thinking, localize('aiViewIcon', "Icon of the AI view."));

export const comparisonViewIcon = registerIcon('comparison-view-icon', Codicon.checklist, localize('comparisonViewIcon', "Icon of the comparison view."));

export interface ICoreViewOptions extends IEditorOptions {
	/** The code the user comes from: the view starts there. */
	readonly from?: { readonly uri: URI; readonly line: number };
}

/** The only input of a view of the whole project. */
abstract class ProjectViewInput extends EditorInput {

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof this.constructor;
	}
}

/** The view with the classes of the project. */
export class CoreViewInput extends ProjectViewInput {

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

	override getName(): string {
		return localize('coreView', "Structure View");
	}

	override getIcon(): ThemeIcon {
		return coreViewIcon;
	}
}

/** The view with only the important code and the changes of the AI. */
export class AlgorithmViewInput extends ProjectViewInput {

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

	override getName(): string {
		return localize('algorithmView', "Algorithm View");
	}

	override getIcon(): ThemeIcon {
		return algorithmViewIcon;
	}
}

/** The view with the decisions of the AI and its reasons. */
export class AiViewInput extends ProjectViewInput {

	static readonly ID = 'workbench.input.aiView';
	static readonly resource = URI.from({ scheme: 'core-view', path: '/ai' });

	private static _instance: AiViewInput | undefined;
	static get instance(): AiViewInput {
		if (!AiViewInput._instance || AiViewInput._instance.isDisposed()) {
			AiViewInput._instance = new AiViewInput();
		}
		return AiViewInput._instance;
	}

	readonly resource = AiViewInput.resource;

	override get typeId(): string {
		return AiViewInput.ID;
	}

	override get editorId(): string {
		return aiViewEditorId;
	}

	override getName(): string {
		return localize('aiView', "AI View");
	}

	override getIcon(): ThemeIcon {
		return aiViewIcon;
	}
}

/** The view with the rules of the project and their code. */
export class ComparisonViewInput extends ProjectViewInput {

	static readonly ID = 'workbench.input.comparisonView';
	static readonly resource = URI.from({ scheme: 'core-view', path: '/comparison' });

	private static _instance: ComparisonViewInput | undefined;
	static get instance(): ComparisonViewInput {
		if (!ComparisonViewInput._instance || ComparisonViewInput._instance.isDisposed()) {
			ComparisonViewInput._instance = new ComparisonViewInput();
		}
		return ComparisonViewInput._instance;
	}

	readonly resource = ComparisonViewInput.resource;

	override get typeId(): string {
		return ComparisonViewInput.ID;
	}

	override get editorId(): string {
		return comparisonViewEditorId;
	}

	override getName(): string {
		return localize('comparisonView', "Comparison View");
	}

	override getIcon(): ThemeIcon {
		return comparisonViewIcon;
	}
}
