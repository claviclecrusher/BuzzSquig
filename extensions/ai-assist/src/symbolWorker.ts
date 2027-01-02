/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Language as Grammar, Parser } from '@vscode/tree-sitter-wasm';
import * as fs from 'fs';
import * as path from 'path';
import { parentPort, workerData } from 'worker_threads';
import { extract, forParser, Language, RawFile } from './symbolExtract';
import { withKept } from './symbolKept';

// Parses source files with tree-sitter, away from the thread that all extensions share.

/** Longest file that is parsed. What is longer is generated or data. */
const maxFileSize = 1_000_000;

export interface ParseRequest {
	readonly id: number;
	readonly language: Language;
	/** A file on this computer, or the text of one that is not. */
	readonly path?: string;
	readonly text?: string;
	/** The state that is known already: `version` of an earlier answer. */
	readonly known?: string;
	/** Whether the answer has the code of the symbols. */
	readonly withCodes?: boolean;
	/** What was in the file before. Of it stays what a syntax error hides. */
	readonly before?: RawFile;
}

export interface ParseAnswer {
	readonly id: number;
	/** The file at `path` has not changed since `known`. */
	readonly unchanged?: true;
	readonly version?: string;
	readonly file?: RawFile;
	/** The code of each symbol of `file`, and then the code outside of them. */
	readonly codes?: readonly string[];
	readonly error?: string;
}

/** The folder with the grammars in the installed editor. */
const folder: string = workerData.treeSitter;
let library: Promise<void> | undefined;
const parsers = new Map<Language, Promise<Parser>>();

async function createParser(language: Language): Promise<Parser> {
	await (library ??= Parser.init({ locateFile: () => path.join(folder, 'tree-sitter.wasm') }));
	const parser = new Parser();
	parser.setLanguage(await Grammar.load(path.join(folder, `tree-sitter-${language}.wasm`)));
	return parser;
}

async function parse({ id, language, path: file, text, known, withCodes, before }: ParseRequest): Promise<ParseAnswer> {
	let version: string | undefined;
	if (file !== undefined) {
		const { mtimeMs, size } = await fs.promises.stat(file);
		version = `${mtimeMs} ${size}`;
		if (version === known) {
			return { id, unchanged: true };
		}
		text = size > maxFileSize ? undefined : await fs.promises.readFile(file, 'utf8');
	}
	if (text === undefined || text.length > maxFileSize) {
		return { id, version, file: { symbols: [] } };
	}
	let parser = parsers.get(language);
	if (!parser) {
		parser = createParser(language);
		parsers.set(language, parser);
	}
	const tree = (await parser).parse(forParser(text, language));
	try {
		const codes: string[] = [];
		const found = tree ? extract(tree.rootNode, language, codes, text) : { symbols: [] };
		return { id, version, file: tree?.rootNode.hasError && before ? withKept(found, before, tree.rootNode, text) : found, ...(withCodes ? { codes } : {}) };
	} finally {
		tree?.delete();
	}
}

parentPort!.on('message', async (request: ParseRequest) => {
	parentPort!.postMessage(await parse(request).catch((error): ParseAnswer => ({ id: request.id, error: error instanceof Error ? error.message : String(error) })));
});
