/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.mts`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { accountProblem, findMount, hasSlurm, isNetworkMount, listSlurmNodes, parseMounts, readNodeLogins, startFolders } = require('../out/ssh/slurm.js');
const { default: SSHDestination } = require('../out/ssh/sshDestination.js');

const answers = (stdout: string, stderr = '') => ({ exec: async () => ({ stdout, stderr }) });

test('the nodes of a cluster, without what login files print', async () => {
	assert.deepStrictEqual(await listSlurmNodes(answers([
		'Welcome to the cluster',
		'NodeName=gpu10 Arch=x86_64 CPUAlloc=16 CPUEfctv=64 CPUTot=64 Gres=gpu:a100:4(S:0-1),shard:8 GresUsed=gpu:a100:3(IDX:0-1,3),shard:0 NodeAddr=10.0.0.10 NodeHostName=gpu10 RealMemory=512000 AllocMem=1000 State=MIXED+DRAIN Partitions=gpu,long  BootTime=None',
		'NodeName=gpu9 CPUAlloc=0 CPUTot=8 Gres=gpu:a100:2,gpu:t4:1 GresUsed=gpu:0 NodeAddr=gpu9 RealMemory=1000 AllocMem=0 State=IDLE~ Partitions=gpu ',
		'NodeName=cpu1 CPUAlloc=0 CPUTot=8 Gres=(null) GresUsed= RealMemory=1000 AllocMem=0 State=DOWN* ',
	].join('\n'))), [
		{ name: 'cpu1', address: 'cpu1', isHost: false, states: ['DOWN', 'NOT_RESPONDING'], partitions: [], gpus: { used: 0, total: 0 }, cpus: { used: 0, total: 8 }, memory: { used: 0, total: 1000 } },
		{ name: 'gpu9', address: 'gpu9', isHost: false, states: ['IDLE'], partitions: ['gpu'], gpus: { used: 0, total: 3 }, cpus: { used: 0, total: 8 }, memory: { used: 0, total: 1000 } },
		{ name: 'gpu10', address: '10.0.0.10', isHost: false, states: ['MIXED', 'DRAIN'], partitions: ['gpu', 'long'], gpus: { used: 3, total: 4 }, cpus: { used: 16, total: 64 }, memory: { used: 1000, total: 512000 } },
	]);
});

test('the host that is a node itself', async () => {
	const own = async (host: string) => (await listSlurmNodes(answers([
		`nazar==${host}==nazar`,
		'NodeName=a NodeAddr=10.10.10.1 State=IDLE',
		'NodeName=b NodeAddr=10.10.10.11 State=IDLE',
		'NodeName=login State=IDLE',
		'NodeName=login2.lab State=IDLE',
	].join('\n')))).filter((node: { isHost: boolean }) => node.isHost).map((node: { name: string }) => node.name);
	assert.deepStrictEqual([
		await own('nims|10.10.10.1 192.168.0.4 fe80::1 '),
		await own('login.lab|172.16.0.1'),
		await own('login2|'),
		await own('other|172.16.0.1'),
		await own('|'),
	], [['a'], ['login'], ['login2.lab'], [], []]);
});

test('the user, address and port of a node, by the SSH configuration of the host', async () => {
	const login = (address: string, ...settings: string[]) => readNodeLogins(answers(['Welcome', ...settings.flatMap(text => ['nazar==node', text])].join('\n')), [{ name: 'WS', address }]);
	assert.deepStrictEqual([
		await login('10.0.0.2', 'host WS\nuser kim\nhostname ws\nport 22', 'host 10.0.0.2\nuser user\nhostname 10.0.0.2\nport 22'),
		await login('10.0.0.2', 'host WS\nuser user\nhostname 10.0.0.2\nport 2222\nuserknownhostsfile a', 'user kim\nhostname 10.0.0.2\nport 22'),
		await login('10.0.0.2', '', ''),
		await login('10.0.0.2'),
	].flat(), [
		{ name: 'WS', address: '10.0.0.2', hostname: '10.0.0.2', user: 'user', port: 22 },
		{ name: 'WS', address: 'WS', hostname: '10.0.0.2', user: 'user', port: 2222 },
		{ name: 'WS', address: '10.0.0.2', hostname: '10.0.0.2', user: undefined, port: 22 },
		{ name: 'WS', address: '10.0.0.2', hostname: '10.0.0.2', user: undefined, port: 22 },
	]);
});

test('an entry that only sets the user, and an account that was chosen', async () => {
	const settings = (host: string, user: string) => `nazar==node\nhost ${host}\nuser ${user}\nhostname ${host}\nport 22\n`;
	const login = (byName: string, byAddress: string, accounts?: Record<string, string>) => readNodeLogins(answers('nazar==user kim\n' + settings('ws', byName) + settings('10.0.0.2', byAddress)), [{ name: 'ws', address: '10.0.0.2' }], accounts);
	assert.deepStrictEqual([
		await login('user', 'kim'),
		await login('kim', 'user'),
		await login('kim', 'kim', { ws: 'lee', other: 'x' }),
		await login('user', 'kim', { ws: 'lee' }),
		await readNodeLogins(answers('nazar==user kim\n' + settings('nims', 'x') + settings('10.0.0.1', 'x')), [{ name: 'nims', address: '10.0.0.1', isHost: true }]),
	].flat().map(({ address, hostname, user }: { address: string; hostname: string; user: string }) => [address, hostname, user]), [
		['ws', 'ws', 'user'],
		['10.0.0.2', '10.0.0.2', 'user'],
		['lee@10.0.0.2', '10.0.0.2', 'lee'],
		['lee@ws', 'ws', 'lee'],
		['10.0.0.1', '10.0.0.1', 'kim'],
	]);
	assert.deepStrictEqual(['', 'kim', 'kim.lee-2', 'kim@lab.org', '-oProxyCommand=x', 'a b', '$(x)'].map(user => !accountProblem(user)), [true, true, true, true, false, false, false]);
});

test('an entry with another name that leads to the node', async () => {
	const settings = (kind: string, user: string, hostname: string) => `nazar==${kind}\nuser ${user}\nhostname ${hostname}\nport 22\n`;
	const login = async (addressUser: string, ...entries: string[]) => {
		const [{ address, user }] = await readNodeLogins(answers('nazar==user kim\n' + settings('node', 'kim', 'ws') + settings('node', addressUser, '10.0.0.2') + entries.join('')), [{ name: 'ws', address: '10.0.0.2' }]);
		return [address, user];
	};
	const dell = settings('entry dell', 'user', '10.0.0.2');
	assert.deepStrictEqual([
		await login('kim', settings('entry gpu', 'lee', '10.0.0.3'), dell),
		await login('kim', settings('entry same', 'kim', '10.0.0.2'), dell),
		await login('kim', settings('entry gpu', 'lee', '10.0.0.3')),
		await login('lee', dell),
	], [['dell', 'user'], ['dell', 'user'], ['10.0.0.2', 'kim'], ['10.0.0.2', 'lee']]);
});

test('several nodes at once', async () => {
	const settings = (hostname: string, user: string) => `nazar==node\nuser ${user}\nhostname ${hostname}\nport 22\n`;
	const logins = await readNodeLogins(answers(settings('a', 'x') + settings('10.0.0.1', 'one') + settings('b', 'x') + settings('10.0.0.2', 'two')), [{ name: 'a', address: '10.0.0.1' }, { name: 'b', address: '10.0.0.2' }]);
	assert.deepStrictEqual(logins.map(({ name, hostname, user }: { name: string; hostname: string; user: string }) => [name, hostname, user]), [['a', '10.0.0.1', 'one'], ['b', '10.0.0.2', 'two']]);
});

test('hosts without Slurm, and Slurm that does not answer', async () => {
	assert.deepStrictEqual([
		await hasSlurm(answers('Welcome\nnazar==/usr/bin/scontrol==nazar\n')),
		await hasSlurm(answers('Welcome\nnazar====nazar\n')),
	], [true, false]);
	await assert.rejects(listSlurmNodes(answers('', 'slurm_load_node error: Unable to contact slurm controller\n')), /Unable to contact/);
});

test('the folders to start with: home, disks and network folders, not the system', () => {
	const mounts = parseMounts([
		'/dev/sda1 / ext4 rw 0 0',
		'proc /proc proc rw 0 0',
		'/dev/sda2 /boot ext4 rw 0 0',
		'/dev/loop1 /snap/core squashfs ro 0 0',
		'nas:/home /home nfs4 rw 0 0',
		'nas:/data /data\\040sets nfs rw 0 0',
		'/dev/nvme0n1 /scratch xfs rw 0 0',
	].join('\n'));
	assert.deepStrictEqual({
		folders: startFolders(mounts, '/home/kim'),
		shared: ['/home/kim', '/data sets/a', '/scratch/run', '/scratches'].map(path => [path, isNetworkMount(findMount(mounts, path))]),
	}, {
		folders: ['/home/kim', '/data sets', '/scratch', '/'],
		shared: [['/home/kim', true], ['/data sets/a', true], ['/scratch/run', false], ['/scratches', false]],
	});
});

test('the address of a window on a node', () => {
	const node = new SSHDestination('node01', undefined, undefined, 'cluster', '10.0.0.1', 'user', 2222);
	const again = SSHDestination.parseEncoded(node.toEncodedString());
	assert.deepStrictEqual([again.hostname, again.via, again.address, again.label, again.nodeUser, again.nodePort], ['node01', 'cluster', '10.0.0.1', 'cluster / user@node01', 'user', 2222]);
	assert.strictEqual(new SSHDestination('cluster', 'kim').toEncodedString(), Buffer.from('{"hostName":"cluster","user":"kim"}').toString('hex'), 'other addresses stay as they were');
});
