/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { CodeEditorWidget } from '../../../../editor/browser/widget/codeEditor/codeEditorWidget.js';
import { Range } from '../../../../editor/common/core/range.js';

/** A code editor in the structure view or the algorithm view. A class of its own so that saving knows that the file of the editor is meant. */
export class CoreViewCodeEditor extends CodeEditorWidget {

	getHiddenAreas(): readonly Range[] {
		return this._getViewModel()?.getHiddenAreas() ?? [];
	}
}
