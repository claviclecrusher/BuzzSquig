/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from '../esbuild-extension-common.mts';

const srcDir = path.join(import.meta.dirname, 'src');
const outDir = path.join(import.meta.dirname, 'dist');

/** Files that the extension reads or runs, at the same place next to the bundle as in `src`. */
const resources = [
	'scripts/server-setup.sh',
	'scripts/server-setup.ps1',
	'native/askpass/askpass.sh',
	'native/askpass/askpass.ps1',
];

run({
	platform: 'node',
	entryPoints: {
		'extension': path.join(srcDir, 'extension.ts'),
		'native/askpass/askpass-node': path.join(srcDir, 'native', 'askpass', 'askpass-node.ts'),
		'native/nativeSshServer': path.join(srcDir, 'native', 'nativeSshServer.ts'),
	},
	srcDir,
	outdir: outDir,
	additionalOptions: {
		// Optional native modules of ssh2, which falls back to JavaScript without them.
		external: ['vscode', 'cpu-features', './crypto/build/Release/sshcrypto.node', 'electron'],
	},
}, process.argv, async outDir => {
	for (const file of resources) {
		await fs.promises.mkdir(path.dirname(path.join(outDir, file)), { recursive: true });
		await fs.promises.copyFile(path.join(srcDir, file), path.join(outDir, file));
	}
});
