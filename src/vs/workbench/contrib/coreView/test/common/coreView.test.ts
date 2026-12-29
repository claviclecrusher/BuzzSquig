/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { columnCount, fillColumns, refillColumns } from '../../common/algorithmLayout.js';
import { anchorOf, compareMarks, findMark, IAcceptedChange, ICoreMark, ILineChange, isStillUncommitted, neighbourMark, ownChanges, parseMarks, serializeMarks, withoutLines } from '../../common/coreMarks.js';
import { layoutBlocks } from '../../common/coreViewLayout.js';
import { around, closeBelow, elisions, openLess, openMore, stepsOf } from '../../common/coreViewState.js';
import { buildCoreGraph, CoreGraph, ISymbolEntry } from '../../common/symbolMap.js';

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
	]));
}

suite('Class view', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	suite('graph', () => {
		test('connects classes, joins attributes and keeps outside bases by name', () => {
			const graph = nanoGpt();
			assert.deepStrictEqual(graph.below('Block').map(({ to, label }) => [to, label]), [['LayerNorm', 'ln_1, ln_2'], ['Attention', 'attn'], ['MLP', 'mlp']]);
			assert.deepStrictEqual(graph.nodes.get('LayerNorm')!.otherBases, ['nn.Module']);
			assert.deepStrictEqual(graph.nodes.get('GPT')!.members.map(member => member.name), ['forward']);
			assert.strictEqual(graph.nodes.get(train)!.kind, 'file');
			assert.strictEqual(graph.nodes.has(model), false);
		});

		test('ranks by how many classes belong to one, files last', () => {
			assert.deepStrictEqual(nanoGpt().ranked, ['GPT', 'Block', 'Attention', 'LayerNorm', 'MLP', train]);
		});

		test('derived classes belong to their base, and circles end', () => {
			const graph = buildCoreGraph(new Map([[model, [
				type('Base', 1, 2, { child: 'Derived' }),
				type('Derived', 3, 4, {}, [{ name: 'Base', target: 'Base' }]),
				type('Self', 5, 6, { me: 'Self' }),
				type('Back', 7, 8, { base: 'Base' }),
				type('Base2', 9, 10, {}, [{ name: 'Back', target: 'Back' }]),
			]]]));
			assert.deepStrictEqual(graph.below('Base').map(({ to, kind }) => `${to} ${kind}`).sort(), ['Derived has', 'Derived inherits']);
			assert.strictEqual(graph.importance('Self'), 0);
			assert.strictEqual(graph.importance('Back'), 3);
			const round = buildCoreGraph(new Map([[model, [type('A', 1, 2, { b: 'B' }), type('B', 3, 4, { a: 'A' })]]]));
			assert.strictEqual(round.importance('A'), 1);
			assert.strictEqual(layoutBlocks([...round.nodes.keys()].map(id => ({ id, width: 10, height: 10 })), round.edges, 100).nodes.size, 2);
		});

		test('finds the smallest class at a line, else the file', () => {
			const graph = buildCoreGraph(new Map([[model, [type('Outer', 1, 20), { ...type('Inner', 5, 9), parent: 'Outer' }]]]), [model]);
			assert.deepStrictEqual([3, 6, 30].map(line => graph.nodeAt(model, line)!.id), ['Outer', 'Inner', model]);
			assert.deepStrictEqual(graph.below('Outer').map(({ to }) => to), ['Inner']);
		});
	});

	suite('folding', () => {
		test('starts with the classes of the file and their neighbours', () => {
			const graph = nanoGpt();
			assert.deepStrictEqual([...around(graph, train)], [train]);
			assert.strictEqual(around(graph, model).size, 5);
			assert.deepStrictEqual([...around(graph, undefined)], graph.ranked.slice(0, 5));
		});

		test('goes in steps by importance and reaches everything', () => {
			assert.deepStrictEqual(stepsOf(60), [5, 15, 45, 60]);
			assert.deepStrictEqual(stepsOf(3), [3]);
			const files = new Map([[model, Array.from({ length: 60 }, (_, i) => type(`C${i}`, i + 1, i + 1, i < 59 ? { next: `C${i + 1}` } : {}))]]);
			const graph = buildCoreGraph(files);
			const start = new Set(['C50', 'C51']);
			const more = openMore(graph, start);
			assert.deepStrictEqual([more.size, more.has('C50'), more.has('C4')], [7, true, true]);
			assert.strictEqual(openMore(graph, openMore(graph, openMore(graph, more))).size, 60);
			assert.deepStrictEqual([...openLess(graph, more)], ['C0', 'C1', 'C2', 'C3', 'C4']);
			assert.strictEqual(openLess(graph, new Set(['C0'])).size, 5);
		});

		test('folding keeps what something else leads to', () => {
			const graph = nanoGpt();
			const all = new Set(graph.nodes.keys());
			assert.deepStrictEqual([...closeBelow(graph, all, 'Block')].sort(), ['Block', 'GPT', 'LayerNorm', train].sort());
			assert.deepStrictEqual([...closeBelow(graph, all, 'GPT')].sort(), ['GPT', train].sort());
		});

		test('leaves out the classes in between', () => {
			const graph = nanoGpt();
			assert.deepStrictEqual(elisions(graph, new Set(['GPT', 'MLP'])), [{ from: 'GPT', to: 'MLP', hidden: ['Block'] }]);
			assert.deepStrictEqual(elisions(graph, new Set(['GPT', 'Block', 'MLP'])), []);
			assert.deepStrictEqual(elisions(graph, new Set(['MLP'])), []);
			// Directly below something that is shown.
			assert.deepStrictEqual(elisions(graph, new Set(['GPT', 'LayerNorm'])), []);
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

		test('nothing to show', () => {
			assert.deepStrictEqual(layoutBlocks([], [], 100), { nodes: new Map(), width: 0, height: 0 });
		});
	});

	suite('marks', () => {
		const mark = (startLine: number, endLine: number, firstLine: string, lastLine: string): ICoreMark => ({ id: '1', path: 'model.py', startLine, endLine, firstLine, lastLine });

		test('are written and read again', () => {
			let id = 0;
			const marks = [{ ...mark(5, 9, 'a', 'b'), note: 'n' }, mark(1, 2, 'c', 'd')];
			const read = parseMarks(serializeMarks(marks), () => String(++id));
			assert.deepStrictEqual(read.map(({ startLine, note }) => [startLine, note]), [[1, undefined], [5, 'n']]);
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
