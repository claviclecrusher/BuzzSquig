/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import 'mocha';
import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MergeChangedError, MergeFile, MergePart, MergeResult, parseConflicts, RemoteMerge, RunGit } from '../remoteMerge';

suite('git remote merge', () => {

	const isText = (part: MergePart): part is Extract<MergePart, { readonly text: string }> => (part as { text?: string }).text !== undefined;

	let folder: string;
	let here: string;
	let other: string;

	function git(cwd: string, ...args: string[]): string {
		return cp.execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	}

	const write = (root: string, files: Record<string, string | undefined>) => Object.entries(files).forEach(([file, text]) => {
		const target = path.join(root, file);
		if (text === undefined) {
			fs.rmSync(target);
			if (path.dirname(target) !== root && !fs.readdirSync(path.dirname(target)).length) {
				fs.rmdirSync(path.dirname(target));
			}
		} else {
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, text);
		}
	});
	const read = (file: string) => fs.existsSync(path.join(here, file)) ? fs.readFileSync(path.join(here, file), 'utf8') : undefined;
	const commit = (root: string, files: Record<string, string | undefined>) => {
		write(root, files);
		git(root, 'add', '-A');
		git(root, 'commit', '-q', '--allow-empty', '-m', 'change');
	};
	const status = () => git(here, 'status', '--porcelain');
	const config = (root: string) => Object.entries({ 'user.name': 'a', 'user.email': 'a@a', 'core.autocrlf': 'false', 'commit.gpgsign': 'false' }).forEach(([key, value]) => git(root, 'config', key, value));

	/** The remote has `remote` after `base`, and here it was fetched. */
	function prepare(base: Record<string, string>, remote: Record<string, string | undefined>): void {
		commit(other, base);
		git(other, 'push', '-q', 'origin', 'HEAD:main');
		git(here, 'fetch', '-q');
		git(here, 'checkout', '-q', '-B', 'main', 'origin/main');
		commit(other, remote);
		git(other, 'push', '-q', 'origin', 'HEAD:main');
		git(here, 'fetch', '-q');
	}

	const run: RunGit = (args, options) => new Promise((resolve, reject) => {
		const { input, env, codes = [0] } = options ?? {};
		const child = cp.spawn('git', args, { cwd: here, env: { ...process.env, ...env } });
		const output: Buffer[] = [];
		let problem = '';
		child.stdout.on('data', data => output.push(data));
		child.stderr.on('data', data => problem += data);
		child.stdin.on('error', () => { });
		child.stdin.end(input ?? '');
		child.on('close', code => codes.includes(code!) ? resolve(Buffer.concat(output)) : reject(Object.assign(new Error(`git ${args.join(' ')}: ${problem}`), { stderr: problem })));
	});
	const merge = () => new RemoteMerge(here, path.join(here, '.git'), run);

	/** Takes `choose` for every conflict. */
	const resolve = (files: readonly MergeFile[], choose: (part: { mine: string; remote: string }) => string): MergeResult[] =>
		files.map(({ path, parts }) => ({ path, text: parts!.map(part => isText(part) ? part.text : choose(part)).join('') }));
	const both = ({ mine, remote }: { mine: string; remote: string }) => mine + remote;

	setup(() => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), 'git-remote-merge-'));
		[here, other] = ['here', 'other'].map(name => path.join(folder, name));
		git(folder, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
		for (const root of [here, other]) {
			git(folder, 'init', '-q', '-b', 'main', root);
			config(root);
			git(root, 'remote', 'add', 'origin', path.join(folder, 'origin.git'));
		}
	});

	teardown(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

	test('finds conflict markers', () => {
		assert.deepStrictEqual(parseConflicts('a\n<<<<<<< x\nsame\nb\n||||||| y\nz\n=======\nsame\nc\n>>>>>>> w\nd', 7), [{ text: 'a\nsame\n' }, { mine: 'b\n', base: 'z\n', remote: 'c\n' }, { text: 'd' }]);
		assert.strictEqual(parseConflicts('<<<<<<< x\nb\n', 7), undefined);
		assert.strictEqual(parseConflicts('<<<<<<< x\ntitle\n=======\nb\n=======\nc\n>>>>>>> w\n', 7), undefined);
		assert.deepStrictEqual(parseConflicts('title\n=======\n', 7), [{ text: 'title\n=======\n' }]);
	});

	test('uncommitted edits: nothing changes before, they stay uncommitted after, and undo', async () => {
		prepare({ 'a.py': '1\n2\n3\n', 'b.py': 'b\n', 'c.py': 'c\n' }, { 'a.py': '1\nremote\n3\n', 'b.py': 'b2\n', 'new/d.py': 'd\n', 'c.py': undefined });
		write(here, { 'a.py': '1\nmine\n3\n', 'e.py': 'e\n', 'staged.py': 's\n' });
		git(here, 'add', 'staged.py');
		const [head, before] = [git(here, 'rev-parse', 'HEAD'), status()];
		const merging = merge();
		const session = (await merging.start())!;
		assert.deepStrictEqual(session.files, [{ path: 'a.py', hasMine: true, hasRemote: true, parts: [{ text: '1\n' }, { mine: 'mine\n', base: '2\n', remote: 'remote\n' }, { text: '3\n' }] }]);
		assert.deepStrictEqual(session.merged.map(({ path, change }) => [path, change]), [['b.py', 'modified'], ['c.py', 'deleted'], ['new/d.py', 'added']]);
		assert.deepStrictEqual([session.ahead, session.behind, session.hasUncommitted], [0, 1, true]);
		assert.ok((await merging.previewFiles()).includes('e.py'));
		assert.strictEqual(await merging.previewSearch('REMOTE', false, false), 'a.py:5:remote\na.py:6:>>>>>>> remote');
		assert.strictEqual(await merging.previewSearch('^>{7}\\s\\w+$|\\d{9}', true, true), 'a.py:6:>>>>>>> remote');
		assert.deepStrictEqual([status(), read('a.py'), read('b.py')], [before, '1\nmine\n3\n', 'b\n']);

		const outcome = await merging.apply(session.id, resolve(session.files, both));
		assert.deepStrictEqual(outcome, { commit: undefined, included: [] });
		assert.deepStrictEqual([read('a.py'), read('b.py'), read('c.py'), read('new/d.py')], ['1\nmine\nremote\n3\n', 'b2\n', undefined, 'd\n']);
		assert.strictEqual(git(here, 'rev-parse', 'HEAD'), git(here, 'rev-parse', 'origin/main'));
		assert.strictEqual(status(), ' M a.py\nA  staged.py\n?? e.py\n');

		await merging.undo();
		assert.deepStrictEqual([git(here, 'rev-parse', 'HEAD'), status(), read('a.py'), read('b.py'), read('c.py'), read('new/d.py')], [head, before, '1\nmine\n3\n', 'b\n', 'c\n', undefined]);
		assert.strictEqual(fs.existsSync(path.join(here, 'new')), false);
	});

	test('commits on both sides: a merge commit, without the uncommitted edits', async () => {
		prepare({ 'a.py': '1\n2\n3\n4\n5\n6\n7\n8\n9\n', 'b.py': 'b\n', '한글.py': 'k\n' }, { 'a.py': '1\nremote\n3\n4\n5\n6\n7\n8\n9\n', 'r.py': 'r\n', '한글.py': 'remote\n' });
		commit(here, { 'a.py': '1\nmine\n3\n4\n5\n6\n7\n8\n9\n' });
		write(here, { 'a.py': '1\nmine\n3\n4\n5\n6\n7\n8\nedited\n', 'b.py': 'edited\n' });
		const head = git(here, 'rev-parse', 'HEAD').trim();
		const merging = merge();
		const session = (await merging.start())!;
		assert.ok((await merging.diffs()).remote.includes('+++ b/한글.py'));
		const outcome = await merging.apply(session.id, resolve(session.files, both));
		assert.deepStrictEqual(outcome.included, []);
		assert.strictEqual(git(here, 'show', 'HEAD:a.py'), '1\nmine\nremote\n3\n4\n5\n6\n7\n8\n9\n');
		assert.strictEqual(git(here, 'show', 'HEAD:b.py'), 'b\n');
		assert.strictEqual(read('a.py'), '1\nmine\nremote\n3\n4\n5\n6\n7\n8\nedited\n');
		assert.strictEqual(git(here, 'log', '-1', '--format=%P|%s').trim(), `${head} ${git(here, 'rev-parse', 'origin/main').trim()}|Merge remote-tracking branch 'origin/main' into main`);
		assert.strictEqual(status(), ' M a.py\n M b.py\n');
		await merging.undo();
		assert.deepStrictEqual([git(here, 'rev-parse', 'HEAD').trim(), read('a.py'), read('r.py'), status()], [head, '1\nmine\n3\n4\n5\n6\n7\n8\nedited\n', undefined, ' M a.py\n M b.py\n']);
	});

	test('changes that an edit cannot be told apart from are named', async () => {
		prepare({ 'a.py': '1\n2\n3\n' }, { 'a.py': '1\nremote\n3\n' });
		commit(here, { 'a.py': '1\nmine\n3\n' });
		write(here, { 'a.py': '1\nmine, edited\n3\n' });
		const merging = merge();
		const session = (await merging.start())!;
		const outcome = await merging.apply(session.id, resolve(session.files, () => 'all\n'));
		assert.deepStrictEqual([outcome.included, read('a.py'), status()], [['a.py'], '1\nall\n3\n', '']);
	});

	test('a fix in a file that the remote did not change', async () => {
		prepare({ 'a.py': 'a\n', 'm.py': 'm\n' }, { 'a.py': 'remote\n' });
		commit(here, { 'a.py': 'mine\n', 'use.py': 'old()\n' });
		write(here, { 'mine.py': 'old()\n' });
		const merging = merge();
		const session = (await merging.start())!;
		assert.strictEqual(await merging.previewText('mine.py'), 'old()\n');
		await merging.apply(session.id, [...resolve(session.files, both), { path: 'use.py', text: 'new()\n' }]);
		assert.deepStrictEqual([read('use.py'), git(here, 'show', 'HEAD:use.py'), status()], ['new()\n', 'new()\n', '?? mine.py\n']);
	});

	test('a fix in an untracked file, and undo', async () => {
		prepare({ 'a.py': 'a\n' }, { 'a.py': 'remote\n' });
		commit(here, { 'a.py': 'mine\n' });
		write(here, { 'mine.py': 'old()\n' });
		const merging = merge();
		const session = (await merging.start())!;
		await merging.apply(session.id, [...resolve(session.files, both), { path: 'mine.py', text: 'new()\n' }]);
		assert.deepStrictEqual([read('mine.py'), status()], ['new()\n', '?? mine.py\n']);
		await merging.undo();
		assert.deepStrictEqual([read('mine.py'), status()], ['old()\n', '?? mine.py\n']);
	});

	test('renamed, deleted, added twice and binary files', async () => {
		const long = Array.from({ length: 30 }, (_, index) => `line ${index}\n`).join('');
		prepare({ 'old.py': long, 'gone.py': 'g\n', 'kept.py': 'k\n', 'b.bin': 'x\0' }, { 'old.py': undefined, 'new.py': long.replace('line 3\n', 'remote 3\n'), 'gone.py': undefined, 'kept.py': 'k2\n', 'twice.py': 'remote\n', 'b.bin': 'y\0' });
		write(here, { 'old.py': long.replace('line 20\n', 'mine 20\n'), 'gone.py': 'g mine\n', 'kept.py': undefined, 'twice.py': 'mine\n', 'b.bin': 'z\0' });
		const merging = merge();
		const session = (await merging.start())!;
		assert.deepStrictEqual(session.files.map(({ path, parts, hasMine, hasRemote }) => [path, parts?.length, hasMine, hasRemote]), [['b.bin', undefined, true, true], ['gone.py', undefined, true, false], ['kept.py', undefined, false, true], ['twice.py', 1, true, true]]);
		await merging.apply(session.id, [
			{ path: 'b.bin', side: 'remote' }, { path: 'gone.py', side: 'mine' }, { path: 'kept.py', side: 'mine' }, { path: 'twice.py', text: 'both\n' },
		]);
		assert.deepStrictEqual([read('old.py'), read('new.py'), read('b.bin'), read('gone.py'), read('kept.py'), read('twice.py')],
			[undefined, long.replace('line 3\n', 'remote 3\n').replace('line 20\n', 'mine 20\n'), 'y\0', 'g mine\n', undefined, 'both\n']);
		await merging.undo();
		assert.deepStrictEqual([read('old.py'), read('new.py'), read('b.bin'), read('twice.py')], [long.replace('line 20\n', 'mine 20\n'), undefined, 'z\0', 'mine\n']);
	});

	test('refuses when something changed in between, and keeps Windows line ends', async () => {
		prepare({ 'a.py': '1\r\n2\r\n3\r\n' }, { 'a.py': '1\r\nremote\r\n3\r\n' });
		write(here, { 'a.py': '1\r\nmine\r\n3\r\n' });
		const merging = merge();
		let session = (await merging.start())!;
		write(here, { 'a.py': '1\r\nmine 2\r\n3\r\n' });
		await assert.rejects(merging.apply(session.id, resolve(session.files, both)), MergeChangedError);
		assert.strictEqual(read('a.py'), '1\r\nmine 2\r\n3\r\n');
		session = (await merging.start())!;
		await merging.apply(session.id, resolve(session.files, () => 'x\ny\n'));
		assert.strictEqual(read('a.py'), '1\r\nx\r\ny\r\n3\r\n');
		write(here, { 'a.py': 'later\n' });
		await assert.rejects(merging.undo(), MergeChangedError);
		assert.strictEqual(read('a.py'), 'later\n');
	});

	test('a merge that git left in the middle, partly solved by hand, and undo', async () => {
		prepare({ 'a.py': '1\n2\n3\n4\n5\n5\n5\n6\n7\n', 'b.py': 'b\n' }, { 'a.py': '1\nremote\n3\n4\n5\n5\n5\nremote\n7\n', 'b.py': 'b remote\n' });
		commit(here, { 'a.py': '1\nmine\n3\n4\n5\n5\n5\nmine\n7\n', 'b.py': 'b mine\n' });
		assert.throws(() => git(here, 'merge', 'origin/main'));
		const byHand = read('a.py')!.replace(/<<<<<<<[^]*?>>>>>>>.*\n/, 'by hand\n');
		write(here, { 'a.py': byHand });
		const before = status();
		const merging = merge();
		const session = (await merging.start())!;
		assert.deepStrictEqual([session.kind, session.files.map(({ path, parts }) => [path, parts!.length])], ['merge', [['a.py', 3], ['b.py', 1]]]);
		const outcome = await merging.apply(session.id, resolve(session.files, both));
		assert.ok(outcome.commit);
		assert.deepStrictEqual([read('a.py'), status(), git(here, 'log', '-1', '--format=%P').trim().split(' ').length], ['1\nby hand\n3\n4\n5\n5\n5\nmine\nremote\n7\n', '', 2]);
		await merging.undo();
		assert.deepStrictEqual([read('a.py'), status(), fs.existsSync(path.join(here, '.git/MERGE_HEAD'))], [byHand, before, true]);
	});

	test('conflict markers that are as long as the attributes say', async () => {
		prepare({ 'a.py': '1\n2\n3\n', '.gitattributes': '*.py conflict-marker-size=10\n' }, { 'a.py': '1\nremote\n3\n' });
		commit(here, { 'a.py': '1\nmine\n3\n' });
		assert.throws(() => git(here, 'merge', 'origin/main'));
		const session = (await merge().start())!;
		assert.deepStrictEqual(session.files[0].parts, [{ text: '1\n' }, { mine: 'mine\n', base: undefined, remote: 'remote\n' }, { text: '3\n' }]);
	});

	test('files that the attributes say are not merged line by line, or keep the lines of both sides', async () => {
		const text = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
		prepare({ '.gitattributes': '*.lock -merge\nCHANGES merge=union\n*.gen merge=keep\n', 'uv.lock': text, 'a.gen': text, 'CHANGES': 'old\n' }, { 'uv.lock': text.replace('1', 'remote'), 'a.gen': text.replace('1', 'remote'), 'CHANGES': 'remote\nold\n' });
		commit(here, { 'uv.lock': text.replace('9', 'mine'), 'a.gen': text.replace('9', 'mine'), 'CHANGES': 'mine\nold\n' });
		git(here, 'config', 'merge.keep.driver', 'true');
		const merging = merge();
		const session = (await merging.start())!;
		assert.deepStrictEqual([session.files, session.merged.map(({ path }) => path), await merging.previewText('CHANGES')], [['a.gen', 'uv.lock'].map(path => ({ path, hasMine: true, hasRemote: true, parts: undefined })), ['CHANGES'], 'mine\nremote\nold\n']);
		assert.throws(() => git(here, '-c', 'merge.keep.driver=false', 'merge', 'origin/main'));
		assert.deepStrictEqual((await merge().start())!.files.find(({ path }) => path === 'uv.lock'), { path: 'uv.lock', hasMine: true, hasRemote: true, parts: undefined });
	});

	test('a file in another encoding than UTF-8', async () => {
		const text = '# \xc7\xd1\xb1\xdb\n2\n3\n4\n5\n6\n7\n8\n9\n';
		const use = (root: string, text: string) => fs.writeFileSync(path.join(root, 'a.py'), text, 'latin1');
		use(other, text);
		prepare({ 'b.py': 'b\n' }, { 'b.py': 'c\n' });
		use(other, text.replace('2', 'remote'));
		commit(other, {});
		git(other, 'push', '-q', 'origin', 'HEAD:main');
		git(here, 'fetch', '-q');
		use(here, text.replace('9', 'mine'));
		const merging = merge();
		const session = (await merging.start())!;
		await merging.apply(session.id, []);
		assert.deepStrictEqual([session.files, fs.readFileSync(path.join(here, 'a.py'), 'latin1')], [[], text.replace('2', 'remote').replace('9', 'mine')]);
	});

	test('a stash and a rebase with conflicts: mine is what was made here', async () => {
		prepare({ 'a.py': '2\n' }, { 'a.py': 'remote\n' });
		write(here, { 'a.py': 'mine\n' });
		git(here, 'stash', '-q');
		git(here, 'merge', '-q', 'origin/main');
		assert.throws(() => git(here, 'stash', 'pop'));
		const merging = merge();
		let session = (await merging.start())!;
		assert.deepStrictEqual([session.kind, session.files[0].parts], ['stash', [{ mine: 'mine\n', base: undefined, remote: 'remote\n' }]]);
		assert.ok((await merging.diffs()).mine.includes('+mine'));
		await merging.apply(session.id, resolve(session.files, both));
		assert.deepStrictEqual([read('a.py'), status()], ['mine\nremote\n', ' M a.py\n']);

		git(here, 'checkout', '-q', '-f', '-B', 'main', 'origin/main~1');
		git(here, 'branch', '-q', '-u', 'origin/main');
		commit(here, { 'a.py': 'mine\n' });
		assert.throws(() => git(here, 'rebase', 'origin/main'));
		session = (await merging.start())!;
		assert.deepStrictEqual([session.kind, session.files[0].parts!.map(part => isText(part) ? part.text : [part.mine, part.remote])], ['rebase', [['mine\n', 'remote\n']]]);
		await merging.apply(session.id, resolve(session.files, both));
		assert.deepStrictEqual([read('a.py'), status()], ['mine\nremote\n', 'M  a.py\n']);
	});

	test('a rebase goes on from one commit with conflicts to the next', async () => {
		prepare({ 'a.py': '2\n', 'b.py': '2\n' }, { 'a.py': 'remote\n', 'b.py': 'remote\n' });
		commit(here, { 'a.py': 'mine\n' });
		commit(here, { 'b.py': 'mine\n' });
		commit(here, { 'c.py': 'mine\n' });
		assert.throws(() => git(here, 'rebase', 'origin/main'));
		const merging = merge();
		await assert.rejects(merging.continueRebase().then(result => result === 'conflicts' ? Promise.reject(new Error(result)) : result), { message: 'conflicts' });
		const steps: unknown[] = [];
		for (let step = 0; step < 2; step++) {
			const session = (await merging.start())!;
			await merging.apply(session.id, resolve(session.files, both));
			if (!step) {
				write(here, { 'a.py': 'later\n' });
				await assert.rejects(merging.continueRebase());
				write(here, { 'a.py': 'mine\nremote\n' });
			}
			steps.push([session.files.map(file => file.path), await merging.continueRebase()]);
		}
		assert.deepStrictEqual({ steps, status: status(), files: ['a.py', 'b.py', 'c.py'].map(read), ahead: git(here, 'rev-list', '--count', 'origin/main..main').trim() }, {
			steps: [[['a.py'], 'conflicts'], [['b.py'], 'finished']], status: '', files: ['mine\nremote\n', 'mine\nremote\n', 'mine\n'], ahead: '3',
		});
	});

	test('a stash with conflicts: the files are as before when the merge fails halfway', async () => {
		prepare({ 'a.py': '2\n' }, { 'a.py': 'remote\n' });
		write(here, { 'a.py': 'mine\n' });
		git(here, 'stash', '-q');
		git(here, 'merge', '-q', 'origin/main');
		assert.throws(() => git(here, 'stash', 'pop'));
		const before = [read('a.py'), status(), git(here, 'ls-files', '-s')];
		const merging = new RemoteMerge(here, path.join(here, '.git'), (args, options) => args[0] === 'add' && args[1] === '-A' ? Promise.reject(new Error('No space left on device')) : run(args, options));
		const session = (await merging.start())!;
		await assert.rejects(merging.apply(session.id, resolve(session.files, both)), { message: 'No space left on device' });
		assert.deepStrictEqual([read('a.py'), status(), git(here, 'ls-files', '-s')], before);
	});

	test('undo brings back a file that the other side of a stash or a rebase deleted', async () => {
		prepare({ 'a.sh': 'a\n', 'b.py': 'b\n' }, { 'a.sh': undefined });
		const isExecutable = () => process.platform === 'win32' || !!(fs.statSync(path.join(here, 'a.sh')).mode & 0o100);
		const undone = async (side: 'mine' | 'remote') => {
			const before = [git(here, 'ls-files', '-s'), status(), read('a.sh')];
			const merging = merge();
			const session = (await merging.start())!;
			await merging.apply(session.id, [{ path: 'a.sh', side }]);
			const merged = read('a.sh');
			await merging.undo();
			assert.deepStrictEqual([git(here, 'ls-files', '-s'), status(), read('a.sh')], before);
			return [merged, isExecutable()];
		};
		const edit = () => {
			write(here, { 'a.sh': 'mine\n' });
			fs.chmodSync(path.join(here, 'a.sh'), 0o755);
		};
		edit();
		git(here, 'stash', '-q');
		git(here, 'merge', '-q', 'origin/main');
		assert.throws(() => git(here, 'stash', 'pop'));
		const stash = [await undone('mine'), await undone('remote')];

		git(here, 'checkout', '-q', '-f', '-B', 'main', 'origin/main~1');
		edit();
		commit(here, {});
		assert.throws(() => git(here, 'rebase', 'origin/main'));
		assert.deepStrictEqual({ stash, rebase: [await undone('mine'), await undone('remote')] }, { stash: [['mine\n', true], [undefined, true]], rebase: [['mine\n', true], [undefined, true]] });
	});

	(process.platform === 'win32' ? test.skip : test)('undo brings back a link and leaves the files alone to which it led', async () => {
		const link = (root: string, target: string) => {
			fs.rmSync(path.join(root, 'latest'), { force: true });
			fs.symlinkSync(target, path.join(root, 'latest'));
		};
		link(other, 'a');
		prepare({ 'a': 'a\n', 'b': 'b\n', 'c': 'c\n' }, {});
		link(other, 'b');
		commit(other, {});
		git(other, 'push', '-q', 'origin', 'HEAD:main');
		git(here, 'fetch', '-q');
		link(here, 'c');
		commit(here, {});
		assert.throws(() => git(here, 'merge', 'origin/main'));
		const merging = merge();
		const session = (await merging.start())!;
		const target = () => fs.readlinkSync(path.join(here, 'latest'));
		await merging.apply(session.id, [{ path: 'latest', side: 'remote' }]);
		const merged = target();
		await merging.undo();
		assert.deepStrictEqual([merged, target(), read('a'), read('b'), read('c')], ['b', 'c', 'a\n', 'b\n', 'c\n']);
	});

	test('what is not in git stays when a file of the remote needs its place', async () => {
		prepare({ 'a.py': 'a\n', 'd/x.py': 'x\n' }, { 'data': 'remote\n', 'notes/b.py': 'remote\n', 'd/x.py': undefined, 'd': 'file\n' });
		const refuses = async (files: Record<string, string>, inTheWay: string) => {
			write(here, files);
			const before = status();
			await assert.rejects(merge().start(), new RegExp(`The place of .* is taken by ${inTheWay}`));
			assert.deepStrictEqual([status(), ...Object.keys(files).map(read)], [before, ...Object.values(files)]);
			git(here, 'clean', '-fdq');
		};
		await refuses({ 'data/model.bin': 'weights\n' }, 'data/model.bin');
		await refuses({ 'notes': 'mine\n' }, 'notes');
		await refuses({ 'd/y.py': 'mine\n' }, 'd/y.py');
		const session = (await merge().start())!;
		assert.strictEqual(session.files.length, 0);
	});

	test('a link to a folder for which the remote has a folder', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		fs.symlinkSync('folder', path.join(other, 'link'));
		prepare({ 'folder/x.py': 'x\n' }, { 'link': undefined, 'link/x.py': 'new\n' });
		const merging = merge();
		await merging.apply((await merging.start())!.id, []);
		assert.deepStrictEqual([read('folder/x.py'), read('link/x.py'), status()], ['x\n', 'new\n', '']);
	});

	test('a submodule of which the remote has other commits twice, and undo', async () => {
		const library = path.join(folder, 'library');
		git(folder, 'init', '-q', '-b', 'main', library);
		config(library);
		const commits = ['1', '2', '3'].map(text => {
			commit(library, { 'a.py': text });
			return git(library, 'rev-parse', 'HEAD').trim();
		});
		const use = (index: number) => git(path.join(other, 'library'), 'checkout', '-q', commits[index]);
		git(other, 'submodule', 'add', '-q', library, 'library');
		use(0);
		prepare({ 'a.py': 'a\n' }, { 'a.py': 'b\n' });
		git(here, 'submodule', 'update', '--init', '-q');
		const found: unknown[] = [];
		for (const index of [1, 2]) {
			use(index);
			commit(other, {});
			git(other, 'push', '-q', 'origin', 'HEAD:main');
			git(here, 'fetch', '-q');
			const merging = merge();
			const session = (await merging.start())!;
			await merging.apply(session.id, []);
			found.push([session.files, git(here, 'rev-parse', 'HEAD:library').trim()]);
		}
		await merge().undo();
		assert.deepStrictEqual([found, git(here, 'rev-parse', ':library').trim(), status()], [[[[], commits[1]], [[], commits[2]]], commits[1], ' M library\n']);
	});

	test('a file renamed by the remote to the name of a new file here', async () => {
		const long = Array.from({ length: 30 }, (_, index) => `line ${index}\n`).join('');
		prepare({ 'a.py': long }, { 'a.py': undefined, 'b.py': `${long}remote\n` });
		commit(here, { 'a.py': `mine\n${long}` });
		write(here, { 'b.py': 'my own\n' });
		const merging = merge();
		const session = (await merging.start())!;
		assert.deepStrictEqual(session.files.map(({ path, hasMine, hasRemote }) => [path, hasMine, hasRemote]), [['a.py', true, false], ['b.py', true, true]]);
		await merging.apply(session.id, [{ path: 'a.py', side: 'mine' }, ...resolve(session.files.slice(1), both)]);
		assert.deepStrictEqual([read('a.py'), read('b.py')?.startsWith('my own\n'), status()], [`mine\n${long}`, true, ' M b.py\n']);
		await merging.undo();
		assert.deepStrictEqual([read('b.py'), status()], ['my own\n', '?? b.py\n']);
	});

	test('edits that git was told to overlook', async () => {
		prepare({ 'a.py': '1\n2\n3\n', 'b.py': '1\n2\n3\n', 'c.py': 'c\n' }, { 'a.py': '1\n2\n3\nremote\n', 'b.py': '1\n2\n3\nremote\n' });
		git(here, 'update-index', '--assume-unchanged', 'a.py');
		git(here, 'update-index', '--skip-worktree', 'b.py');
		write(here, { 'a.py': 'key\n1\n2\n3\n', 'b.py': 'key\n1\n2\n3\n' });
		const merging = merge();
		const session = (await merging.start())!;
		await merging.apply(session.id, []);
		assert.deepStrictEqual([read('a.py'), read('b.py'), status(), git(here, 'ls-files', '-v')], ['key\n1\n2\n3\nremote\n', 'key\n1\n2\n3\nremote\n', '', 'h a.py\nS b.py\nH c.py\n']);
		await merging.undo();
		assert.deepStrictEqual([read('a.py'), read('b.py'), git(here, 'ls-files', '-v')], ['key\n1\n2\n3\n', 'key\n1\n2\n3\n', 'h a.py\nS b.py\nH c.py\n']);
	});

	test('a file that is no longer tracked here but still there', async () => {
		prepare({ 'a.py': 'a\n', 'b.py': 'b\n' }, { 'a.py': 'remote\n' });
		git(here, 'rm', '-q', '--cached', 'a.py');
		const merging = merge();
		let session = (await merging.start())!;
		await assert.rejects(merging.apply(session.id, [{ path: 'a.py', side: 'remote' }]), /a.py is here too, but not in git/);
		session = (await merging.start())!;
		await merging.apply(session.id, [{ path: 'a.py', side: 'mine' }]);
		assert.strictEqual(read('a.py'), 'a\n');
		await merging.undo();
		assert.deepStrictEqual([read('a.py'), status()], ['a\n', 'D  a.py\n?? a.py\n']);
	});

	test('files of the remote, and nothing to merge', async () => {
		prepare({ 'a.py': 'a\n', 'b.py': 'b\n' }, { 'a.py': 'remote\n' });
		assert.deepStrictEqual([...await RemoteMerge.incomingFiles(run, 'HEAD', 'origin/main')], ['a.py']);
		git(here, 'reset', '-q', '--hard', 'origin/main');
		assert.strictEqual(await merge().start(), undefined);
	});
});
