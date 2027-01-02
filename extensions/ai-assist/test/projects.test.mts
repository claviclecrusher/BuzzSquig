/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

/** An address as the editor has it: only as text it always has a small letter for the drive. */
class Uri {
	readonly path: string;
	constructor(path: string) {
		this.path = path;
	}
	with({ path }: { readonly path: string }): Uri {
		return new Uri(path);
	}
	toString(): string {
		return `file://${this.path.replace(/^\/[A-Z]:/, drive => drive.toLowerCase())}`;
	}
}

const opened = new Uri('/c:/work');
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { workspace: { getWorkspaceFolder: (uri: Uri) => uri.toString().startsWith(opened.toString()) ? { uri: opened } : undefined } } : load(request, ...rest);
const { asInWorkspace } = require('../out/projects.js');

test('the chosen project has the letter of the drive as its folder in the workspace has it', () => {
	assert.deepStrictEqual(['/C:/work', '/C:/work/Inner', '/C:/other'].map(path => asInWorkspace(new Uri(path)).path), ['/c:/work', '/c:/work/Inner', '/C:/other']);
});
