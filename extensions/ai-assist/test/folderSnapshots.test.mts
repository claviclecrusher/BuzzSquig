/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

const { FolderSnapshots } = createRequire(import.meta.url)('../out/folderSnapshots.js');

function setup(t: TestContext) {
	const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snapshots-test-')));
	const snapshots = new FolderSnapshots(folder);
	t.after(async () => {
		await snapshots.dispose();
		fs.rmSync(folder, { recursive: true, force: true });
	});
	const write = (name: string, content: string | Buffer) => {
		fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
		fs.writeFileSync(path.join(folder, name), content);
	};
	const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
	/** What `change` did, one line for each file. */
	const changesOf = async (change: () => void) => {
		const before = await snapshots.take();
		change();
		const { changes, fromCommit } = await snapshots.compare(before, await snapshots.take());
		const lines = changes.map(({ file, kind, before, after, isOpaque }: { file: string; kind: string; before?: string; after?: string; isOpaque: boolean }) =>
			[kind, path.relative(folder, file).replace(/\\/g, '/'), isOpaque ? 'opaque' : JSON.stringify([before, after])].join(' ')).sort();
		return fromCommit ? [...lines, `from a commit: ${fromCommit}`] : lines;
	};
	return { folder, write, git, changesOf, remove: (name: string) => fs.rmSync(path.join(folder, name), { recursive: true }) };
}

const large = Buffer.alloc(1_500_000, 'a');

test('a folder without git: what a command changed, created and deleted', async t => {
	const { folder, write, changesOf, remove } = setup(t);
	write('a.py', 'one\n');
	write('sub/ß b.py', 'two\r\n');
	write('gone.py', '');
	write('data.bin', Buffer.from([1, 0, 2]));
	write('large.txt', large);
	write('old.txt', large);
	write('.nazar/rules.md', 'rule');
	const first = await changesOf(() => {
		write('a.py', 'ONE\n');
		write('sub/ß b.py', 'TWO\r\n');
		write('sub/new.py', 'new');
		remove('gone.py');
		write('data.bin', Buffer.from([1, 0, 3]));
		write('large.txt', Buffer.concat([large, large]));
		remove('old.txt');
		write('.nazar/tmp/x', 'x');
	});
	assert.deepStrictEqual({ first, second: await changesOf(() => undefined), files: fs.readdirSync(folder).sort() }, {
		first: [
			'changed a.py ["one\\n","ONE\\n"]', 'changed data.bin opaque', 'changed large.txt opaque', 'changed sub/ß b.py ["two\\r\\n","TWO\\r\\n"]',
			'created sub/new.py [null,"new"]', 'deleted gone.py ["",null]', 'deleted old.txt opaque',
		],
		second: [],
		files: ['.nazar', 'a.py', 'data.bin', 'large.txt', 'sub'],
	});
});

test('a repository: uncommitted edits, ignored files, commits, and its index stays as it was', async t => {
	const { folder, write, git, changesOf, remove } = setup(t);
	git('init', '-q', '-b', 'main');
	write('.gitignore', '*.pt\n');
	write('.gitattributes', '*.py text eol=crlf\n*.cfg filter=broken\n');
	git('config', 'filter.broken.clean', 'false');
	write('a.py', 'one\n');
	write('b.py', 'two\n');
	git('add', '.');
	git('commit', '-qm', 'first', '--date', '2020-01-01T00:00:00Z');
	git('checkout', '-qb', 'other');
	write('b.py', 'other\n');
	execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-qam', 'second'], { cwd: folder, env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-02T00:00:00Z' } });
	git('checkout', '-q', 'main');
	write('a.py', 'mine\n');
	write('model.pt', 'weights');
	const index = fs.readFileSync(path.join(folder, '.git/index'));
	const discarded = await changesOf(() => {
		remove('model.pt');
		write('c.cfg', 'c');
		fs.writeFileSync(path.join(folder, 'a.py'), 'one\n');
	});
	const isSame = index.equals(fs.readFileSync(path.join(folder, '.git/index')));
	assert.deepStrictEqual({
		discarded, isSame,
		switched: await changesOf(() => git('checkout', '-q', 'other')),
		committed: await changesOf(() => {
			write('b.py', 'by the command\n');
			git('commit', '-qam', 'third');
		}),
		repository: await changesOf(() => execFileSync('git', ['init', '-q', 'inner'], { cwd: folder })),
		inner: await changesOf(() => write('inner/x.py', 'x')),
		removed: await changesOf(() => remove('inner')),
	}, {
		discarded: ['changed a.py ["mine\\n","one\\n"]', 'created c.cfg [null,"c"]'], isSame: true,
		switched: ['from a commit: 1'],
		committed: ['changed b.py ["other\\r\\n","by the command\\n"]'],
		repository: ['created inner opaque'],
		inner: ['created inner/x.py [null,"x"]'],
		removed: ['deleted inner opaque'],
	});
});
