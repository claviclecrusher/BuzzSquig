/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { columnCount, fillColumns, inShownOrder, neighbourChange, placeBefore, refillColumns } from '../../common/algorithmLayout.js';
import { anchorOf, compareMarks, findMark, IAcceptedChange, ICoreMark, ILineChange, isStillUncommitted, neighbourMark, ownChanges, parseMarks, serializeMarks, withoutLines } from '../../common/coreMarks.js';
import { FlowCache, layoutFlow } from '../../common/coreViewFlow.js';
import { ILayoutEdge, IPlacedNode, layoutBlocks, layoutNested, routeAcross, routeLines, routeRows } from '../../common/coreViewLayout.js';
import { findWays, routeFlow } from '../../common/coreViewWays.js';
import { callLines, containerOf, Structure } from '../../common/structure.js';
import { editedSymbols, withChanges } from '../../common/structureChanges.js';
import { buildCoreGraph, CoreGraph, ISymbolCall, ISymbolEntry } from '../../common/symbolMap.js';

const model = 'file:///p/model.py';
const train = 'file:///p/train.py';

function type(id: string, startLine: number, endLine: number, has: Record<string, string> = {}, bases: { name: string; target?: string }[] = []): ISymbolEntry {
	return { id, name: id, kind: 'class', startLine, endLine, bases, has: Object.entries(has).map(([attribute, target]) => ({ attribute, name: target, target })) };
}

function nanoGpt(): CoreGraph {
	return buildCoreGraph(new Map([
		[model, [
			type('LayerNorm', 1, 10, {}, [{ name: 'nn.Module' }]),
			type('Attention', 12, 40),
			type('MLP', 42, 60),
			type('Block', 62, 80, { ln_1: 'LayerNorm', attn: 'Attention', ln_2: 'LayerNorm', mlp: 'MLP' }),
			type('GPT', 82, 200, { h: 'Block', ln_f: 'LayerNorm' }),
			{ id: 'GPT.forward', name: 'forward', kind: 'method', startLine: 100, endLine: 120, parent: 'GPT' },
		]],
		[train, [{ id: 'train.py#get_lr', name: 'get_lr', kind: 'function', startLine: 3, endLine: 9 }]],
	]), new Map([
		[model, [{ from: 'GPT.forward', to: 'Block', count: 2 }, { from: 'GPT.forward', to: 'unknown', count: 1 }]],
		[train, [{ to: 'GPT', count: 1 }, { to: 'train.py#get_lr', count: 1 }]],
	]));
}

suite('Structure view', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	suite('graph', () => {
		test('connects classes, joins attributes and keeps outside bases by name', () => {
			const graph = nanoGpt();
			assert.deepStrictEqual(graph.edges.filter(({ from }) => from === 'Block').map(({ to, label }) => [to, label]), [['LayerNorm', 'ln_1, ln_2'], ['Attention', 'attn'], ['MLP', 'mlp']]);
			assert.deepStrictEqual(graph.nodes.get('LayerNorm')!.otherBases, ['nn.Module']);
			assert.deepStrictEqual(graph.nodes.get('GPT')!.members.map(member => member.name), ['forward']);
			assert.deepStrictEqual(graph.nodes.get(train)!.members.map(member => member.name), ['get_lr', '']);
			assert.strictEqual(graph.nodes.has(model), false);
		});

		test('knows the block and the member of each call', () => {
			assert.deepStrictEqual(nanoGpt().calls, [
				{ from: 'GPT', to: 'Block', fromMember: 'GPT.forward', toMember: undefined, count: 2 },
				{ from: train, to: 'GPT', fromMember: `${train}#`, toMember: undefined, count: 1 },
				{ from: train, to: train, fromMember: `${train}#`, toMember: 'train.py#get_lr', count: 1 },
			]);
		});

		test('finds the smallest class at a line, else the file', () => {
			const graph = buildCoreGraph(new Map([[model, [type('Outer', 1, 20), { ...type('Inner', 5, 9), parent: 'Outer' }]]]), new Map(), [model]);
			assert.deepStrictEqual([3, 6, 30].map(line => graph.nodeAt(model, line)!.id), ['Outer', 'Inner', model]);
			assert.deepStrictEqual(graph.edges.map(({ from, to }) => [from, to]), [['Outer', 'Inner']]);
		});
	});

	suite('C++', () => {
		const [header, source] = ['file:///p/net.h', 'file:///p/net.cpp'];
		const method = (id: string, name: string, startLine: number, signature: string, isDeclaration?: boolean): ISymbolEntry => ({ id, name: `Net.${name}`, kind: 'method', startLine, endLine: startLine, signature, isDeclaration, parent: 'Net' });
		const files = new Map([
			[header, [
				type('Net', 1, 20),
				method('h1', 'Net', 2, '(int size = f(1, 2))', true),
				method('h2', 'run', 3, '(const Tensor& x, std::map<int, Size> sizes, int n[3] = {}) const', true),
				method('h3', 'run', 4, '(float x)', true),
				method('h4', 'size', 5, '(Size)', true),
				method('h5', 'only', 6, '()', true),
				method('h6', 'two', 7, '(A)', true),
				method('h7', 'two', 8, '(B)', true),
				method('h8', 'inside', 9, '()'),
				method('h9', 'below', 10, '()', true),
				method('h10', 'below', 30, '()'),
			]],
			[source, [
				method('c1', 'Net', 1, '(int size)'),
				method('c2', 'run', 2, '(float y)'),
				method('c3', 'run', 3, '(const Tensor &input, std::map<int, Size> s, int n[3]) const'),
				method('c4', 'size', 4, '(Net::Size s)'),
				method('c5', 'two', 5, '(x::A a)'),
			]],
		]);
		const shown = (changes?: ReadonlyMap<string, 'added' | 'removed'>) => buildCoreGraph(files, new Map([[source, [{ from: 'c2', to: 'h2', count: 1 }]]]), [], changes);

		test('a method is one entry that leads to its code', () => {
			const graph = shown();
			assert.deepStrictEqual({
				members: graph.nodes.get('Net')!.members.map(({ id, file, declaration }) => [id, file === source, declaration]),
				calls: graph.calls.map(({ fromMember, toMember }) => [fromMember, toMember]),
			}, {
				members: [['c1', true, 'h1'], ['c3', true, 'h2'], ['c2', true, 'h3'], ['c4', true, 'h4'], ['h5', false, undefined], ['h6', false, undefined], ['h7', false, undefined], ['h8', false, undefined], ['h10', false, 'h9']],
				calls: [['c2', 'c3']],
			});
		});

		test('it is two while a change is about only one of them', () => {
			const members = (changes: [string, 'added' | 'removed'][]) => shown(new Map(changes)).nodes.get('Net')!.members.map(({ id }) => id).slice(0, 2);
			assert.deepStrictEqual([members([['c1', 'added']]), members([['c1', 'removed']]), members([['h1', 'removed']]), members([['h1', 'removed'], ['c1', 'removed']])], [['c1', 'c3'], ['h1', 'c1'], ['h1', 'c1'], ['c1', 'c3']]);
		});
	});

	suite('folders and files', () => {
		const root = { uri: 'file:///p', name: 'p' };
		const names = ['src/lib/a.py', 'src/lib/deep/er/b.py', 'train.py', 'm%20x/c10.py', 'm%20x/c9.py'];
		const file = (name: string) => `${root.uri}/${name}`;
		const project = (calls: Record<string, ISymbolCall[]> = {}) => {
			const graph = buildCoreGraph(new Map(names.map(name => [file(name), [type(name, 1, 2)]])), new Map(Object.entries(calls).map(([name, own]) => [file(name), own])));
			return { graph, structure: new Structure(graph, () => root) };
		};

		test('folders come first, and a folder with only a folder in it is one with that', () => {
			const { structure } = project();
			const tree = (ids: readonly string[]): unknown[] => ids.map(id => {
				const container = structure.containers.get(id);
				return container ? { [container.name]: tree(container.children) } : id;
			});
			assert.deepStrictEqual(tree(structure.tops), [
				{ 'm x': [{ 'c9.py': ['m%20x/c9.py'] }, { 'c10.py': ['m%20x/c10.py'] }] },
				{ 'src/lib': [{ 'deep/er': [{ 'b.py': ['src/lib/deep/er/b.py'] }] }, { 'a.py': ['src/lib/a.py'] }] },
				{ 'train.py': ['train.py'] },
			]);
			const { files, classes, functions } = structure.containers.get(structure.tops[1])!;
			assert.deepStrictEqual({ files, classes, functions }, { files: 2, classes: 2, functions: 0 });
		});

		test('several folders of the workspace are blocks of their own', () => {
			const { graph } = project();
			const structure = new Structure(graph, name => name.includes('/src/') ? { uri: file('src'), name: 'one' } : root);
			assert.deepStrictEqual(structure.tops.map(id => structure.containers.get(id)!.name), ['one/lib', 'p']);
		});

		test('calls lead to the closed block around a class', () => {
			const { graph, structure } = project({
				'train.py': [{ from: 'train.py', to: 'src/lib/a.py', count: 2 }, { from: 'train.py', to: 'src/lib/deep/er/b.py', count: 1 }],
				'src/lib/a.py': [{ from: 'src/lib/a.py', to: 'src/lib/deep/er/b.py', count: 1 }],
			});
			const lines = (...open: string[]) => callLines(graph.calls, structure, node => structure.shownFor(node, new Set(open))).map(({ from, to, count }) => `${from} > ${to} ${count}`);
			const [, lib, start] = structure.tops;
			assert.deepStrictEqual(lines(), [`${start} > ${lib} 3`]);
			const deep = structure.containers.get(lib)!.children[0];
			assert.deepStrictEqual(lines(start, lib, containerOf(file('src/lib/a.py'))), [`${start} > ${lib} 3`, `${containerOf(file('src/lib/a.py'))} > ${deep} 1`]);
			assert.deepStrictEqual(structure.joined('src/lib/a.py', deep), [containerOf(file('src/lib/a.py')), deep]);
			assert.deepStrictEqual(structure.pathTo(file('src/lib/deep/er/b.py')), [lib, deep, containerOf(file('src/lib/deep/er/b.py'))]);
			assert.deepStrictEqual(structure.shown(new Set([start])), [...structure.tops, 'train.py']);
		});
	});

	suite('changes that wait for review', () => {
		const method = (id: string, line: number): ISymbolEntry => ({ id, name: id, kind: 'method', startLine: line, endLine: line, parent: id.split('.')[0] });

		test('what is added and removed stands out, what is removed keeps its place', () => {
			const { files, calls, changes } = withChanges(
				new Map([[model, [type('Block', 1, 9), method('Block.forward', 2), method('Block.norm', 4), type('Flash', 10, 20)]], [train, [type('Trainer', 1, 2)]]]),
				new Map([[model, [{ from: 'Block.forward', to: 'Flash', count: 1 }, { from: 'Block.forward', to: 'Block.norm', count: 3 }]]]),
				new Map([
					[model, {
						symbols: [type('Attention', 1, 5), type('Block', 6, 14), method('Block.old', 7), method('Block.forward', 8)],
						calls: [{ from: 'Block.forward', to: 'Attention', count: 1 }, { from: 'Block.forward', to: 'Block.norm', count: 1 }],
					}],
					[train, {}],
				]),
			);
			assert.deepStrictEqual([files.get(model)!.map(({ id }) => id), calls.get(model), Object.fromEntries(changes)], [
				['Attention', 'Block', 'Block.old', 'Block.forward', 'Block.norm', 'Flash'],
				[
					{ from: 'Block.forward', to: 'Flash', count: 1, change: 'added' },
					{ from: 'Block.forward', to: 'Block.norm', count: 1 },
					{ from: 'Block.forward', to: 'Block.norm', count: 2, change: 'added' },
					{ from: 'Block.forward', to: 'Attention', count: 1, change: 'removed' },
				],
				{ 'Block.norm': 'added', 'Flash': 'added', 'Attention': 'removed', 'Block.old': 'removed', [train]: 'added', 'Trainer': 'added' },
			]);
		});

		test('a class around a changed line is edited, but not by what is added to it', () => {
			const symbols = [type('Block', 1, 9), method('Block.forward', 2), method('Block.norm', 4), type('MLP', 10, 20)];
			assert.deepStrictEqual([[2], [4], [6, 4], [30]].map(lines => [...editedSymbols(symbols, lines, new Map([['Block.norm', 'added']]))]), [['Block.forward', 'Block'], [], ['Block'], []]);
		});

		test('calls that change have lines of their own', () => {
			const files = new Map([[model, [type('A', 1, 2), type('B', 3, 4)]]]);
			const graph = buildCoreGraph(files, new Map([[model, [{ from: 'A', to: 'B', count: 2 }, { from: 'A', to: 'B', count: 1, change: 'added' as const }]]]), [], new Map([['B', 'removed']]));
			const structure = new Structure(graph, () => ({ uri: 'file:///p', name: 'p' }));
			assert.deepStrictEqual([callLines(graph.calls, structure, id => id), graph.nodeAt(model, 3)], [[{ from: 'A', to: 'B', count: 2 }, { from: 'A', to: 'B', count: 1, change: 'added' }], undefined]);
		});

		test('nothing waits', () => {
			const [files, calls] = [new Map([[model, [type('Block', 1, 9)]]]), new Map<string, ISymbolCall[]>()];
			assert.deepStrictEqual(withChanges(files, calls, new Map()), { files, calls, changes: new Map() });
		});
	});

	suite('layout', () => {
		const overlaps = (nodes: Iterable<{ x: number; y: number; width: number; height: number }>) => {
			const all = [...nodes];
			return all.some((a, i) => all.some((b, j) => i < j && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height));
		};

		test('puts what belongs to a class below it, without overlaps', () => {
			const graph = nanoGpt();
			const { nodes, width, height } = layoutBlocks([...graph.nodes.keys()].map((id, index) => ({ id, width: index % 2 ? 580 : 260, height: 100 + index * 30 })), graph.edges, 1000);
			for (const { from, to } of graph.edges) {
				assert.ok(nodes.get(from)!.y + nodes.get(from)!.height < nodes.get(to)!.y, `${from} ${to}`);
			}
			assert.strictEqual(overlaps(nodes.values()), false);
			for (const node of nodes.values()) {
				assert.ok(node.x >= 0 && node.y >= 0 && node.x + node.width <= width + 1 && node.y + node.height <= height + 1);
			}
		});

		test('copes with a base class of a thousand others', () => {
			const nodes = [{ id: 'base', width: 260, height: 100 }, ...Array.from({ length: 1000 }, (_, i) => ({ id: `d${i}`, width: 260, height: 100 }))];
			const layout = layoutBlocks(nodes, nodes.slice(1).map(({ id }) => ({ from: 'base', to: id })), 1000);
			assert.ok(layout.width < 4000, `${layout.width}`);
			assert.strictEqual(overlaps(layout.nodes.values()), false);
		});

		test('puts blocks in the same places whatever the order of the lines', () => {
			const nodes = ['lib', 'infer', 'train', 'data', 'utils'].map(id => ({ id, width: 260, height: 60 }));
			const edges = [['train', 'lib'], ['infer', 'lib'], ['lib', 'utils'], ['utils', 'lib'], ['train', 'data'], ['data', 'utils']].map(([from, to]) => ({ from, to }));
			const places = (lines: typeof edges) => [...layoutBlocks(nodes, lines, 1000).nodes.values()].map(({ id, x, y }) => `${id} ${x} ${y}`).sort();
			const expected = places(edges);
			assert.deepStrictEqual(edges.map((_, index) => places([...edges.slice(index), ...edges.slice(0, index)].reverse())), edges.map(() => expected));
		});

		test('puts blocks into blocks and callers above what they call', () => {
			const children: Record<string, string[]> = { folder: ['a', 'file'], file: ['b', 'c'] };
			const { nodes } = layoutNested(['folder', 'top'], id => children[id], () => ({ width: 100, height: 50 }), [{ from: 'top', to: 'c' }, { from: 'b', to: 'a' }, { from: 'b', to: 'c' }], 1000);
			const box = (id: string) => nodes.get(id)!;
			const isIn = (inner: string, outer: string) => box(inner).x > box(outer).x && box(inner).y > box(outer).y && box(inner).x + 100 < box(outer).x + box(outer).width && box(inner).y + box(inner).height < box(outer).y + box(outer).height;
			assert.deepStrictEqual([isIn('a', 'folder'), isIn('file', 'folder'), isIn('b', 'file'), isIn('c', 'file')], [true, true, true, true]);
			assert.deepStrictEqual([box('top').y < box('folder').y, box('file').y < box('a').y, box('b').y < box('c').y], [true, true, true]);
			assert.strictEqual(overlaps([box('folder'), box('top')]) || overlaps([box('a'), box('file')]) || overlaps([box('b'), box('c')]), false);
		});

		test('lines end at the sides of the blocks, each at a place of its own', () => {
			const place = (id: string, x: number, y: number) => ({ id, x, y, width: 100, height: 50 });
			const places = new Map([place('a', 0, 0), place('b', 0, 200), place('c', 300, 200), place('d', 600, 200)].map(one => [one.id, one]));
			const routes = routeLines([{ from: 'a', to: 'b' }, { from: 'c', to: 'b' }, { from: 'b', to: 'a' }, { from: 'c', to: 'd' }], places);
			assert.deepStrictEqual(routes.map(({ points }) => [points[0], points[points.length - 1]]), [
				[[37, 50], [37, 200]], [[300, 225], [100, 225]], [[63, 200], [63, 50]], [[400, 225], [600, 225]],
			]);
		});

		test('lines turn after the highest block of the row', () => {
			const places = new Map([['a', 0, 0, 50], ['b', 150, 0, 300], ['c', 150, 372, 50]].map(([id, x, y, height]) => [String(id), { id: String(id), x: Number(x), y: Number(y), width: 100, height: Number(height) }]));
			const routes = routeLines([{ from: 'a', to: 'c' }, { from: 'c', to: 'a' }], places);
			assert.deepStrictEqual(routes.map(({ points }) => points.slice(1, -1).every(([, y]) => y > 300 && y < 372)), [true, true]);
		});

		test('to the right: what is called is at the right, and lines cross a column between the blocks', () => {
			const size = { width: 100, height: 60 };
			const layout = layoutBlocks([{ id: 'a', ...size }, { id: 'b', ...size }, { id: 'c', ...size }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'c' }], 500, 'right');
			const [a, b, c] = ['a', 'b', 'c'].map(id => layout.nodes.get(id)!);
			const across = routeAcross(a, 30, c, 30, 0, [a, b, c]);
			assert.deepStrictEqual({
				size: [layout.width, layout.height],
				x: [a.x, b.x, c.x],
				line: routeLines([{ from: 'a', to: 'b' }], layout.nodes, 'right')[0].points,
				ends: [across[0], across.at(-1)],
				isFree: across.every(([x, y]) => x <= b.x || x >= b.x + b.width || y <= b.y || y >= b.y + b.height),
				between: across.slice(1, -1).some(([, y]) => y < b.y || y > b.y + b.height),
			}, { size: [444, 60], x: [0, 172, 344], line: [[100, 30], [172, 30]], ends: [[100, 30], [344, 30]], isFree: true, between: true });
		});

		test('lines between rows go around the blocks in between', () => {
			const place = (id: string, x: number, y: number) => ({ id, x, y, width: 100, height: 50 });
			const from = place('a', 0, 0);
			assert.deepStrictEqual([place('b', 300, 200), place('c', 300, 10), place('d', 20, 200), from].map(to => routeRows(from, 10, to, 20, 0)), [
				[[100, 10], [112, 10], [112, 188], [288, 188], [288, 220], [300, 220]],
				[[100, 10], [288, 10], [288, 30], [300, 30]],
				[[100, 10], [112, 10], [112, 188], [132, 188], [132, 220], [120, 220]],
				[[100, 10], [112, 10], [112, 20], [100, 20]],
			]);
		});

		test('nothing to show', () => {
			assert.deepStrictEqual(layoutBlocks([], [], 100), { nodes: new Map(), width: 0, height: 0 });
		});
	});

	suite('fills the window', () => {
		const children: Record<string, string[]> = { folder: ['a', 'b', 'c', 'file'], file: ['d', 'e', 'f', 'g'], other: ['h', 'i', 'j', 'k', 'l'] };
		const tops = ['main', 'folder', 'other', 'utils', 'alone'];
		const calls: ILayoutEdge[] = [['main', 'folder'], ['main', 'other'], ['folder', 'utils'], ['other', 'utils'], ['a', 'b'], ['a', 'file'], ['b', 'c'], ['c', 'a'], ['d', 'e'], ['d', 'f'], ['e', 'g'], ['f', 'g'], ['h', 'i'], ['h', 'j'], ['i', 'k']].map(([from, to]) => ({ from, to }));
		const window = { width: 1400, height: 800 };
		const setUp = (...open: string[]) => {
			const childrenOf = (id: string) => open.includes(id) ? children[id] : undefined;
			const isShown = (id: string): boolean => tops.includes(id) || open.some(around => children[around].includes(id) && isShown(around));
			const edges = calls.filter(({ from, to }) => isShown(from) && isShown(to));
			return { childrenOf, edges, layout: (size = window, before?: ReadonlyMap<string, IPlacedNode>) => layoutFlow(tops, childrenOf, id => ({ width: 260, height: 60 + 20 * (id.length % 4) }), edges, size, before) };
		};
		const overlap = (a: IPlacedNode, b: IPlacedNode) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
		const check = ({ childrenOf }: ReturnType<typeof setUp>, nodes: ReadonlyMap<string, IPlacedNode>) => {
			const inside = (ids: readonly string[], around?: IPlacedNode) => ids.forEach((id, index) => {
				const node = nodes.get(id)!;
				assert.ok(!ids.slice(index + 1).some(other => overlap(node, nodes.get(other)!)), `${id} is free`);
				assert.ok(!around || node.x > around.x && node.y > around.y && node.x + node.width < around.x + around.width && node.y + node.height < around.y + around.height, `${id} is inside`);
				inside(childrenOf(id) ?? [], node);
			});
			inside(tops);
		};

		test('in every width, without overlaps', () => {
			const all = setUp('folder', 'file', 'other');
			for (const width of [700, 1000, 1400, 2400]) {
				const layout = all.layout({ width, height: 800 });
				check(all, layout.nodes);
				assert.ok(layout.width <= width + 1, `${layout.width} in ${width}`);
			}
		});

		test('files with many classes in folders are not wider than the window', () => {
			const inside: Record<string, string[]> = { folder: ['big', 'inner'], inner: ['other', 'another'] };
			for (const file of ['big', 'other', 'another']) {
				inside[file] = Array.from({ length: 40 }, (_, index) => `${file} ${index}`);
			}
			const layout = layoutFlow(['folder'], id => inside[id], () => ({ width: 260, height: 100 }), [], { width: 1000, height: 700 });
			assert.ok(layout.width <= 1001, `${layout.width}`);
			assert.ok(layout.height < 3 * 120 * 156 * 304 / 1000, `${layout.height}`);
		});

		test('in layers where there is space enough', () => {
			const { layout, edges } = setUp();
			const { nodes } = layout({ width: 2000, height: 800 });
			assert.deepStrictEqual(edges.map(({ from, to }) => nodes.get(from)!.x + 260 < nodes.get(to)!.x), edges.map(() => true));
		});

		test('blocks stay when one is opened, and are where they were when it is closed again', () => {
			const [closed, open] = [setUp('folder'), setUp('folder', 'other')];
			const first = closed.layout().nodes;
			assert.deepStrictEqual(closed.layout(window, first).nodes, first);
			const second = open.layout(window, first).nodes;
			check(open, second);
			assert.deepStrictEqual(['main', 'a', 'b', 'c'].map(id => [second.get(id)!.x, second.get(id)!.y]), ['main', 'a', 'b', 'c'].map(id => [first.get(id)!.x, first.get(id)!.y]));
			const third = closed.layout(window, second).nodes;
			assert.deepStrictEqual([...third.values()].filter(({ id, x, y }) => first.get(id)!.x !== x || first.get(id)!.y !== y), []);
		});

		test('blocks give way in a smaller window, and are placed anew when too much stays empty', () => {
			const all = setUp('folder', 'other');
			const first = all.layout({ width: 2400, height: 800 }).nodes;
			const small = all.layout({ width: 1000, height: 800 }, first);
			check(all, small.nodes);
			assert.ok(small.width <= 1001);
			const narrow = all.layout({ width: 700, height: 400 }).nodes;
			assert.deepStrictEqual(all.layout({ width: 2400, height: 400 }, narrow).nodes, all.layout({ width: 2400, height: 400 }).nodes);
		});

		test('lines go around the blocks', () => {
			const all = setUp('folder', 'file', 'other');
			for (const width of [700, 1400]) {
				const { nodes } = all.layout({ width, height: 800 });
				const routes = routeFlow(all.edges, nodes, tops, all.childrenOf);
				routes.forEach(({ points }, index) => {
					const { from, to } = all.edges[index];
					const siblings = [tops, ...Object.values(children)].find(ids => ids.includes(from) && ids.includes(to))!;
					points.slice(1).forEach(([x2, y2], at) => {
						const [x1, y1] = points[at];
						assert.ok(x1 === x2 || y1 === y2, 'only across and down');
						const part = { id: '', x: Math.min(x1, x2) - 0.5, y: Math.min(y1, y2) - 0.5, width: Math.abs(x1 - x2) + 1, height: Math.abs(y1 - y2) + 1 };
						assert.deepStrictEqual(siblings.filter(id => id !== from && id !== to && overlap(part, nodes.get(id)!)), [], `${from} ${to}`);
					});
				});
			}
		});

		test('what is kept of unchanged folders is the same as anew', () => {
			const cache = new FlowCache();
			const grown = new Map<string, number>();
			let before: ReadonlyMap<string, IPlacedNode> | undefined;
			const open = ['folder', 'file', 'other'];
			for (const [id, width] of [['main', 1400], ['d', 1400], ['d', 1400], ['i', 1400], ['utils', 1000], ['folder', 1000], ['b', 1000], ['folder', 1400], ['g', 1400]] as const) {
				if (id === 'folder') {
					open.splice(0, 2, ...open.length > 2 ? [] : ['folder', 'file', 'other']);
				} else {
					grown.set(id, (grown.get(id) ?? 0) + 33);
				}
				const { childrenOf, edges } = setUp(...open);
				const at = (cache?: FlowCache) => {
					const { nodes } = layoutFlow(tops, childrenOf, id => ({ width: 260, height: 60 + (grown.get(id) ?? 0) }), edges, { width, height: 800 }, before, cache);
					return { nodes, routes: routeFlow(edges, nodes, tops, childrenOf, cache) };
				};
				const anew = at();
				assert.deepStrictEqual(at(cache), anew, id);
				before = anew.nodes;
			}
		});

		test('lines in the same gap are next to each other', () => {
			const place = (id: string, x: number, y: number, height = 100): IPlacedNode => ({ id, x, y, width: 100, height });
			const [a, b, c, d] = [place('a', 0, 0), place('b', 0, 200), place('c', 156, 0), place('d', 156, 200)];
			const ways = findWays([[{ place: a, side: 'right', at: 50 }, { place: d, side: 'left', at: 250 }], [{ place: b, side: 'right', at: 250 }, { place: c, side: 'left', at: 50 }]], [a, b, c, d], { left: -20, top: -20, right: 300, bottom: 320 });
			assert.deepStrictEqual(ways.map(points => points[1][0]).sort(), [124, 132]);
		});

		test('nothing to show', () => {
			assert.deepStrictEqual(layoutFlow([], () => undefined, () => ({ width: 1, height: 1 }), [], window), { nodes: new Map(), width: 0, height: 0 });
		});
	});

	suite('marks', () => {
		const mark = (startLine: number, endLine: number, firstLine: string, lastLine: string): ICoreMark => ({ id: '1', path: 'model.py', startLine, endLine, firstLine, lastLine });

		test('are written and read again', () => {
			let id = 0;
			const marks = [{ ...mark(5, 9, 'a', 'b'), note: 'n', order: 0 }, mark(1, 2, 'c', 'd')];
			const read = parseMarks(serializeMarks(marks), () => String(++id));
			assert.deepStrictEqual(read.map(({ startLine, note, order }) => [startLine, note, order]), [[1, undefined, undefined], [5, 'n', 0]]);
		});

		test('do not lead out of the folder, and damaged ones are left out', () => {
			const text = JSON.stringify({ version: 1, marks: [{ path: '../x', startLine: 1, endLine: 1 }, { path: '/x', startLine: 1, endLine: 1 }, { path: 'a\\..\\x', startLine: 1, endLine: 1 }, { path: 'x', startLine: 3, endLine: 1 }, null, { path: 'ok', startLine: 1, endLine: 1 }] });
			assert.deepStrictEqual(parseMarks(text, () => '1').map(({ path }) => path), ['ok']);
			assert.throws(() => parseMarks('<<<<<<< HEAD', () => '1'));
			assert.throws(() => parseMarks('{}', () => '1'));
		});

		test('are found where the code moved to', () => {
			const code = ['def f():', '    x = 1', '    return x'];
			const marked = mark(1, 3, 'def f():', 'return x');
			assert.deepStrictEqual(findMark(marked, code), { startLine: 1, endLine: 3 });
			assert.deepStrictEqual(findMark(marked, ['', '', ...code]), { startLine: 3, endLine: 5 });
			assert.deepStrictEqual(findMark(marked, ['', code[0], '    y = 1', ...code.slice(1)]), { startLine: 2, endLine: 5 });
			assert.strictEqual(findMark(marked, ['def g():', '    return y']), undefined);
			assert.strictEqual(anchorOf('  a  '), 'a');
		});
	});

	suite('uncommitted changes', () => {
		const original = ['a', 'b', 'c', 'd'];
		const change = (originalStart: number, originalEnd: number, modifiedStart: number, modifiedEnd: number): ILineChange => ({ originalStart, originalEnd, modifiedStart, modifiedEnd });
		const accepted = (added: string[], removed: string[]): IAcceptedChange[] => [{ added, removed }];

		test('without what was accepted from the AI', () => {
			const modified = ['a', 'B', 'c', 'D'];
			const changes = [change(2, 3, 2, 3), change(4, 5, 4, 5)];
			assert.deepStrictEqual(ownChanges(changes, original, modified, []), changes);
			assert.deepStrictEqual(ownChanges(changes, original, modified, accepted(['B'], ['b'])), [changes[1]]);
		});

		test('next to an accepted one only the own lines', () => {
			const modified = ['a', 'AI 1', 'AI 2', 'mine', 'c', 'd'];
			assert.deepStrictEqual(ownChanges([change(2, 3, 2, 5)], original, modified, accepted(['AI 1', 'AI 2'], ['b'])), [change(2, 2, 4, 5)]);
		});

		test('lines that the user removed next to an accepted change are their removal', () => {
			const ai = accepted(['B'], ['b']);
			assert.deepStrictEqual([
				ownChanges([change(2, 4, 2, 3)], original, ['a', 'B', 'd'], ai),
				ownChanges([change(1, 3, 1, 2)], original, ['B', 'c', 'd'], ai),
				ownChanges([change(1, 4, 1, 2)], original, ['B', 'd'], ai),
			], [[change(3, 4, 3, 3)], [change(1, 2, 1, 1)], [change(1, 4, 1, 1)]]);
		});

		test('an accepted line that the user changed is theirs, an accepted removal is not', () => {
			assert.strictEqual(ownChanges([change(2, 3, 2, 3)], original, ['a', 'B!', 'c', 'd'], accepted(['B'], ['b'])).length, 1);
			assert.strictEqual(ownChanges([change(2, 3, 2, 2)], original, ['a', 'c', 'd'], accepted([], ['b'])).length, 0);
			assert.strictEqual(ownChanges([change(2, 4, 2, 2)], original, ['a', 'd'], accepted([], ['b'])).length, 1);
		});

		test('are forgotten after the commit', () => {
			const [one] = accepted(['B'], ['b']);
			assert.strictEqual(isStillUncommitted(one, [change(2, 3, 2, 3)], original, ['a', 'B', 'c', 'd']), true);
			assert.strictEqual(isStillUncommitted(one, [], ['a', 'B'], ['a', 'B']), false);
		});
	});

	suite('algorithm view', () => {
		test('columns are read one after the other and are about as long as each other', () => {
			assert.deepStrictEqual(fillColumns([10, 10, 10, 30], 2), [0, 0, 0, 1]);
			assert.deepStrictEqual(fillColumns([40, 10, 10, 10], 3), [0, 1, 1, 1]);
			assert.deepStrictEqual(fillColumns([5, 5], 1), [0, 0]);
			assert.deepStrictEqual(fillColumns([], 1), []);
			assert.deepStrictEqual([500, 972, 1464, 3000].map(width => columnCount(width, 12, 3)), [1, 2, 3, 3]);
			assert.strictEqual(columnCount(2000, 12, 0), 1);
		});

		test('code keeps its column until that gets too long', () => {
			assert.deepStrictEqual(refillColumns([10, 12, 10], 2, [0, 1, 1]), [0, 1, 1]);
			assert.deepStrictEqual(refillColumns([10, 10, 10, 10], 2, [0, 1, 1, 1]), [0, 1, 1, 1]);
			assert.deepStrictEqual(refillColumns([10, 10, 10, 10, 10, 10], 2, [0, 1, 1, 1, 1, 1]), [0, 0, 0, 1, 1, 1]);
			assert.deepStrictEqual(refillColumns([10, 10], 2, [0, undefined]), [0, 1]);
			assert.deepStrictEqual(refillColumns([10, 10], 1, [0, 1]), [0, 0]);
		});

		const pieces = (...ids: string[]) => ids.map(id => {
			const { file, line, order } = /^(?<file>[a-z])(?<line>\d+)(?:#(?<order>\d+))?$/.exec(id)!.groups!;
			return { id: file + line, file, startLine: Number(line), endLine: Number(line) + 1, order: order ? Number(order) : undefined };
		});

		test('code is shown as arranged, and what has no place next to the code around it', () => {
			const shown = (...ids: string[]) => inShownOrder(pieces(...ids)).map(({ id }) => id).join(' ');
			assert.deepStrictEqual([
				shown('b1', 'a9', 'a1'),
				shown('a1#2', 'a5#0', 'b1#1'),
				shown('a1#2', 'a3', 'a4', 'a5#0', 'b1#1', 'c1'),
				shown('a1', 'a2', 'a5#1', 'b1#0'),
			], ['a1 a9 b1', 'a5 b1 a1', 'a5 b1 a1 a3 a4 c1', 'b1 a1 a2 a5']);
		});

		test('code is moved before other code', () => {
			assert.deepStrictEqual([
				placeBefore(pieces('a1', 'a5', 'b1'), ['b1'], ['a5']),
				placeBefore(pieces('a1#1', 'a5#2', 'b1#0'), ['a1', 'a5'], ['b1']),
				placeBefore(pieces('a1', 'b1'), ['b1'], ['gone']),
			], [['a1', 'b1', 'a5'], ['a1', 'a5', 'b1'], ['a1', 'b1']]);
		});

		test('goes through the changes in the order in which they are shown', () => {
			const shown = inShownOrder(pieces('a1#2', 'a11', 'a21#0', 'b1#1'));
			const changes = shown.map(({ id, startLine }, piece) => ({ id, piece, startLine }));
			const go = (at: string | undefined, direction: 'next' | 'previous') => neighbourChange(shown, changes, at ? { file: at[0], line: Number(at.slice(1)) } : undefined, direction)?.id;
			assert.deepStrictEqual([undefined, 'a21', 'b1', 'a1', 'a5', 'a11'].map(at => [go(at, 'next'), go(at, 'previous')]), [['a21', 'a11'], ['b1', 'a11'], ['a1', 'a21'], ['a11', 'b1'], ['a11', 'a1'], ['a21', 'a1']]);
		});
	});

	suite('important code in the editor', () => {
		test('excludes lines', () => {
			const mark = { startLine: 5, endLine: 9 };
			const without = (startLine: number, endLine: number) => withoutLines(mark, { startLine, endLine }).map(lines => `${lines.startLine}-${lines.endLine}`);
			assert.deepStrictEqual([without(7, 7), without(1, 5), without(9, 12), without(1, 20), without(1, 4), without(10, 11)], [['5-6', '8-9'], ['6-9'], ['5-8'], [], ['5-9'], ['5-9']]);
		});

		test('goes on in the next file and around at the end', () => {
			const marks = [['b', 3, 5], ['a', 8, 9], ['a', 1, 2]].map(([file, startLine, endLine]) => ({ file, startLine, endLine }) as { file: string; startLine: number; endLine: number }).sort(compareMarks);
			const go = (file: string | undefined, line: number, direction: 'next' | 'previous') => {
				const mark = neighbourMark(marks, file, line, direction);
				return mark && `${mark.file}${mark.startLine}`;
			};
			assert.deepStrictEqual([go('a', 1, 'next'), go('a', 8, 'next'), go('b', 3, 'next'), go('aa', 1, 'next'), go(undefined, 1, 'next')], ['a8', 'b3', 'a1', 'b3', 'a1']);
			assert.deepStrictEqual([go('b', 4, 'previous'), go('a', 9, 'previous'), go('a', 1, 'previous'), go('aa', 1, 'previous')], ['a8', 'a1', 'b3', 'a8']);
			assert.strictEqual(neighbourMark([], 'a', 1, 'next'), undefined);
		});
	});
});
