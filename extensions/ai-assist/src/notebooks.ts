/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { FindResult, findUnique, keepEnds, numberedLines, plainOutput } from './textEdits';

// Notebooks as the model gets them: cells with their lines and what they printed, instead of the JSON
// of the file.

/** What the model sees of the outputs of one cell. */
const maxOutputLength = 2000;

export function isNotebook(uri: vscode.Uri): boolean {
	return uri.path.toLowerCase().endsWith('.ipynb');
}

/** The cell that `uri` is the text of. */
export function cellOf(uri: vscode.Uri): vscode.NotebookCell | undefined {
	if (uri.scheme !== 'vscode-notebook-cell') {
		return undefined;
	}
	const key = uri.toString();
	for (const notebook of vscode.workspace.notebookDocuments) {
		const cell = notebook.getCells().find(cell => cell.document.uri.toString() === key);
		if (cell) {
			return cell;
		}
	}
	return undefined;
}

/** The file on the disk: for a cell its notebook. */
export function fileOf(uri: vscode.Uri): vscode.Uri {
	return cellOf(uri)?.notebook.uri ?? uri;
}

function outputText(cell: vscode.NotebookCell): string {
	const texts = cell.outputs.map(({ items }) => {
		const text = (mime: string) => {
			const item = items.find(item => item.mime === mime);
			return item && new TextDecoder().decode(item.data);
		};
		const error = text('application/vnd.code.notebook.error');
		if (error) {
			try {
				const { name, message, stack } = JSON.parse(error);
				return stack || `${name}: ${message}`;
			} catch {
				return error;
			}
		}
		return text('application/vnd.code.notebook.stdout') ?? text('application/vnd.code.notebook.stderr') ?? text('text/plain') ?? `[${items.map(item => item.mime).join(', ')}]`;
	});
	return keepEnds(plainOutput(texts.map(text => text.trimEnd()).join('\n')), maxOutputLength);
}

/** Cells `first` to `last` (from 1, inclusive), as many as fit in `maxLength`. */
export function notebookText(notebook: vscode.NotebookDocument, first: number, last: number, maxLength: number, maxLineLength: number): { readonly text: string; readonly lastCell: number } {
	const out: string[] = [];
	let length = 0;
	let number = first;
	for (; number <= Math.min(last, notebook.cellCount); number++) {
		const cell = notebook.cellAt(number - 1);
		const isCode = cell.kind === vscode.NotebookCellKind.Code;
		const run = cell.executionSummary?.executionOrder;
		const output = isCode ? outputText(cell) : '';
		const lines = [
			`<cell number="${number}" ${isCode ? `language="${cell.document.languageId}"${run ? ` run="${run}"` : ''}` : 'markdown'}>`,
			numberedLines(cell.document.getText(), 1, Infinity, maxLength, maxLineLength).text,
			...(output ? ['<output>', output, '</output>'] : []),
			'</cell>',
		].join('\n');
		length += lines.length;
		if (length > maxLength && out.length) {
			break;
		}
		out.push(lines);
	}
	return { text: out.join('\n'), lastCell: number - 1 };
}

/** The one cell that has `needle`, which must occur once in all of them. */
export function findInCells(notebook: vscode.NotebookDocument, needle: string): { readonly found: FindResult; readonly cell?: vscode.NotebookCell } {
	let count = 0;
	let hit: { readonly found: FindResult; readonly cell: vscode.NotebookCell } | undefined;
	for (const cell of notebook.getCells()) {
		const found = findUnique(cell.document.getText(), needle);
		if (found.kind !== 'missing') {
			count += found.kind === 'found' ? 1 : found.count;
			hit ??= { found, cell };
		}
	}
	return count > 1 ? { found: { kind: 'ambiguous', count } } : hit ?? { found: { kind: 'missing' } };
}

/** Checks the content of a new notebook. Returns the text of its file, or what is wrong. */
export function newNotebook(content: string): { readonly text: string; readonly problem?: undefined } | { readonly problem: string } {
	let json: { cells?: unknown; metadata?: unknown; nbformat?: unknown; nbformat_minor?: unknown };
	try {
		json = JSON.parse(content);
	} catch {
		return { problem: 'The content of a notebook has to be its JSON (nbformat 4).' };
	}
	const isCell = (cell: { cell_type?: unknown; source?: unknown } | null) => (cell?.cell_type === 'code' || cell?.cell_type === 'markdown') && (typeof cell.source === 'string' || Array.isArray(cell.source));
	if (!Array.isArray(json?.cells) || !json.cells.length || !json.cells.every(isCell)) {
		return { problem: 'The notebook needs "cells": a list with at least one cell, each with "cell_type" (code or markdown) and "source".' };
	}
	const cells = json.cells.map(cell => ({ metadata: {}, ...(cell.cell_type === 'code' ? { execution_count: null, outputs: [] } : {}), ...cell }));
	return { text: `${JSON.stringify({ metadata: {}, nbformat: 4, nbformat_minor: 4, ...json, cells }, undefined, 1)}\n` };
}
