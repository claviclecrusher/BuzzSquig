/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import fs from 'node:fs';
import path from 'node:path';
import { resolvePackageDirectory } from '../esbuild-common.mts';
import { run } from '../esbuild-webview-common.mts';

const srcDir = path.join(import.meta.dirname, 'math');
const outDir = path.join(import.meta.dirname, 'math-out');

/** The styles of KaTeX and the fonts they name. */
function copyStyles(outDir: string): void {
	const katexDir = path.join(resolvePackageDirectory(import.meta.dirname, 'katex'), 'dist');
	fs.copyFileSync(path.join(katexDir, 'katex.min.css'), path.join(outDir, 'katex.min.css'));
	fs.mkdirSync(path.join(outDir, 'fonts'), { recursive: true });
	for (const file of fs.readdirSync(path.join(katexDir, 'fonts')).filter(name => name.endsWith('.woff2'))) {
		fs.copyFileSync(path.join(katexDir, 'fonts', file), path.join(outDir, 'fonts', file));
	}
}

run({
	entryPoints: {
		'math': path.join(srcDir, 'index.ts'),
	},
	srcDir,
	outdir: outDir,
	additionalOptions: { format: 'iife' },
}, process.argv, copyStyles);
