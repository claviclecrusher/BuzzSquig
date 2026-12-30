/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ToolOutcome } from './model';

// Notebooks are only read, as the text of their file. A change in that text could not be reviewed: they open as cells.

/** Whether `uri` is a notebook or one of its cells. */
export function isNotebook(uri: vscode.Uri): boolean {
	return uri.path.toLowerCase().endsWith('.ipynb');
}

export const notebookRefusal: ToolOutcome = { ok: false, text: 'Notebooks (.ipynb) can be read here, but not changed or created. Tell the user what to change in the notebook.' };
