/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { before, test } from 'node:test';

const require = createRequire(import.meta.url);
const { Parser, Language } = require('@vscode/tree-sitter-wasm');
const { extract, forParser, languageOf } = require('../out/symbolExtract.js');
const { withKept } = require('../out/symbolKept.js');
const { SymbolModel } = require('../out/symbolModel.js');
const { SymbolCalls } = require('../out/symbolCalls.js');
const { listText, mapFiles, promptText, findText } = require('../out/symbolText.js');
const { SummaryStore, readSummaries } = require('../out/summaryStore.js');

const grammars = path.dirname(require.resolve('@vscode/tree-sitter-wasm'));

before(() => Parser.init({ locateFile: () => path.join(grammars, 'tree-sitter.wasm') }));

type Sources = Record<string, string>;
interface Relation { readonly name: string; readonly target?: string }
interface MapSymbol { readonly id: string; readonly parent?: string; readonly bases?: Relation[]; readonly has?: Relation[] }

async function parse(sources: Sources) {
	const files = new Map();
	for (const [name, text] of Object.entries(sources)) {
		const parser = new Parser();
		parser.setLanguage(await Language.load(path.join(grammars, `tree-sitter-${languageOf(name)}.wasm`)));
		files.set(name, extract(parser.parse(forParser(text, languageOf(name))).rootNode, languageOf(name), [], text));
	}
	return files;
}

async function mapOf(sources: Sources) {
	const model = new SymbolModel();
	model.update(await parse(sources));
	return model;
}

/** The list of one file as lines, without its heading. */
const linesOf = async (name: string, text: string) => listText((await mapOf({ [name]: text })).files).split('\n').slice(1);

test('Python: decorators, nested classes, conditions and fields', async () => {
	assert.deepStrictEqual(await linesOf('model.py', `
import torch.nn as nn

class Config:
    size: int = 1

class Block(nn.Module):
    def __init__(self, config: Config):
        self.act = nn.GELU()
        self.size = max(1, 2)

class GPT(nn.Module, Generic[T], metaclass=Meta):
    config: Config
    class Inner:
        def f(self): self.x = Block()
    def __init__(self):
        self.h = nn.ModuleList([Block(c) for _ in range(3)])
    @torch.no_grad()
    def generate(
        self,
        idx, # (batch, time)
        top_k=None,
    ) -> Tensor: # samples
        def helper(): pass

if True:
    async def main(): pass
`), [
		'- class **Config** :4-5',
		'- class **Block** extends nn.Module :7-10',
		'  - `__init__(self, config: Config)` :8-10',
		'- class **GPT** extends nn.Module, Generic, has config: Config, h: Block :12-24',
		'- class **GPT.Inner**, has x: Block :14-15',
		'  - `f(self)` :15',
		'  - `__init__(self)` :16-17',
		'  - `generate(self, idx, top_k=None) -> Tensor` :18-24',
		'- `main()` :27',
	]);
});

test('Other languages', async () => {
	assert.deepStrictEqual({
		typescript: await linesOf('a.ts', `export abstract class A<T> extends ns.B<T> implements C { private c: C[] = []; constructor(private readonly s: Svc) { super(); this.z = new Svc(); } get v(): number { return 1; } arrow = (a) => 1; }
interface C extends J { m(): void }
class Svc {}
export const f = async (a: number): Promise<void> => {}; namespace N { export function g() {} }`),
		javascript: await linesOf('a.js', 'class A extends B { x = new C(); m() { this.y = new C(); } }\nconst C = class {};\nconst h = function (a) {};'),
		cpp: await linesOf('a.cpp', `namespace n { template<class T> class A : public B, private ns::C<T> { public: A(int) : p(0) { } void f() const { } B* p; std::vector<B> v; void (*cb)(int); }; struct B { int x; }; }
void n::A::g(int a) {}
int* h() { return 0; }
typedef struct { B b; } D;
enum class E { X };`),
		java: await linesOf('A.java', `public class A<T> extends B<T> implements C { private List<C> x; A() {} void m(int a) throws X {} enum E { P } }
interface C {}
record R(C c) implements C {}`),
		go: await linesOf('a.go', 'package m\ntype A struct { B; x B; ys []B }\ntype B struct {}\ntype I interface { J; M() }\nfunc (a *A) F(x int) int { return 1 }\nfunc G() {}'),
		rust: await linesOf('a.rs', 'pub struct A<T> { b: B, c: Vec<B> }\nstruct B(i32);\ntrait T: U { fn d(&self) {} }\nimpl T for A<X> { fn f(&self) {} }\nmod m { fn g() {} }'),
	}, {
		typescript: [
			'- class **A** extends ns.B, C, has c: C, s: Svc, z: Svc :1',
			'  - `constructor(private readonly s: Svc)` :1',
			'  - `v(): number` :1',
			'  - `arrow(a)` :1',
			'- class **C** extends J :2',
			'  - `m(): void` :2',
			'- class **Svc** :3',
			'- `f(a: number): Promise<void>` :4',
			'- `N.g()` :4',
		],
		javascript: ['- class **A** extends B, has x: C, y: C :1', '  - `m()` :1', '- class **C** :2', '- `h(a)` :3'],
		cpp: [
			'- class **A** extends B, ns.C, has p: B, v: B :1',
			'  - `A(int)` :1',
			'  - `f() const` :1',
			'- class **B** :1',
			'  - `g(int a)` :2',
			'- `h()` :3',
			'- class **D**, has b: B :4',
			'- class **E** :5',
		],
		java: ['- class **A** extends B, C, has x: C :1', '  - `A()` :1', '  - `m(int a) throws X` :1', '- class **A.E** :1', '- class **C** :2', '- class **R** extends C, has c: C :3'],
		go: ['- class **A** extends B, has x: B, ys: B :2', '- class **B** :3', '- class **I** extends J :4', '  - `M()` :4', '  - `F(x int) int` :5', '- `G()` :6'],
		rust: ['- class **A** extends T, has b: B, c: B :1', '- class **B** :2', '- class **T** extends U :3', '  - `d(&self)` :3', '  - `f(&self)` :4', '- `g()` :5'],
	});
});

const project = {
	'pkg/__init__.py': '',
	'pkg/layers.py': 'class Linear:\n    pass\nclass Norm:\n    pass\n',
	'pkg/other.py': 'class Norm:\n    pass\n',
	'pkg/model.py': 'import torch.nn as nn\nfrom .layers import Norm\nfrom torch.utils.data import Dataset\nclass Net(nn.Module):\n    def __init__(self):\n        self.a = nn.Linear(1)\n        self.n = Norm()\nclass Data(Dataset):\n    pass\n',
	'data.py': 'from pkg.layers import Linear as L, Norm\nimport pkg.other as other\nclass Dataset(L):\n    n: other.Norm\n    def size(self): pass\n    def size(self, x): pass\n',
	'loose.py': 'class Loose(Norm):\n    pass\n',
};

const relations = (model: { readonly files: ReadonlyMap<string, MapSymbol[]> }) => [...model.files.values()].flat().flatMap(symbol => [...symbol.bases ?? [], ...symbol.has ?? []].map(({ name, target }) => `${symbol.id} ${name} ${target ?? '-'}`));

test('A name means the class that the imports say, and none when that is not clear', async () => {
	const model = await mapOf(project);
	assert.deepStrictEqual({ relations: relations(model), ids: model.files.get('data.py').map((symbol: MapSymbol) => `${symbol.id} ${symbol.parent}`) }, {
		relations: [
			'pkg/model.py#Net nn.Module -',
			'pkg/model.py#Net nn.Linear -',
			'pkg/model.py#Net Norm pkg/layers.py#Norm',
			'pkg/model.py#Data Dataset -',
			'data.py#Dataset L pkg/layers.py#Linear',
			'data.py#Dataset other.Norm pkg/other.py#Norm',
			'loose.py#Loose Norm -',
		],
		ids: ['data.py#Dataset undefined', 'data.py#Dataset.size data.py#Dataset', 'data.py#Dataset.size~2 data.py#Dataset'],
	});
});

test('Two projects with the same files do not get into each other', async () => {
	const sources = (folder: string) => ({
		[`${folder}model/__init__.py`]: 'from model.net import Net\n',
		[`${folder}model/net.py`]: 'class Net: pass\ndef build(): return Net()\n',
		[`${folder}train.py`]: 'from model import Net\nfrom model.net import build\nclass Trainer:\n    def __init__(self):\n        self.net = Net()\n        build()\n',
	});
	const expected = (folder: string) => [`${folder}model/net.py#build > ${folder}model/net.py#Net`, `${folder}train.py#Trainer.__init__ > ${folder}model/net.py#Net`, `${folder}train.py#Trainer.__init__ > ${folder}model/net.py#build`];
	const model = await mapOf({ ...sources('one/'), ...sources('two/'), 'two/helper.py': 'def Single(): pass\nclass Helper:\n    def __init__(self):\n        self.a = Single()\n        self.b = Only()\n', 'one/only.py': 'class Single: pass\nclass Only: pass\n' });
	assert.ok(model.setProjects(['one', 'two']).length);
	const calls = new SymbolCalls();
	calls.update(model, model.files.keys());
	const all = [...model.files.keys()].flatMap((path: string) => calls.of(path).map(({ from, to }: { from?: string; to: string }) => `${from ?? path} > ${to}`)).sort();
	assert.deepStrictEqual(all, [...expected('one/'), 'two/helper.py#Helper.__init__ > two/helper.py#Single', ...expected('two/')].sort());
	assert.deepStrictEqual(relations(model).filter(line => line.includes('#')), [
		'one/train.py#Trainer Net one/model/net.py#Net',
		'two/train.py#Trainer Net two/model/net.py#Net',
		'two/helper.py#Helper Single -',
		'two/helper.py#Helper Only -',
	]);
});

test('TypeScript: a copy of the project next to it, with a module that passes the class on', async () => {
	const sources = (folder: string) => ({
		[`${folder}net.ts`]: 'export class Net { }\n',
		[`${folder}index.ts`]: 'export * from \'./net\';\n',
		[`${folder}train.ts`]: 'import { Net } from \'./index\';\nexport class Trainer extends Net { }\n',
	});
	const model = await mapOf({ ...sources('one/'), ...sources('two/') });
	model.setProjects(['one', 'two']);
	assert.deepStrictEqual(relations(model), ['one/train.ts#Trainer Net one/net.ts#Net', 'two/train.ts#Trainer Net two/net.ts#Net']);
});

test('Python: each experiment with a model.py of its own', async () => {
	const train = 'from model import Net\nNet()\n';
	assert.deepStrictEqual(await callsOf({ 'a/model.py': 'class Net: pass\n', 'a/train.py': train, 'b/model.py': 'class Net: pass\n', 'b/train.py': train, 'test.py': train }), ['a/train.py > a/model.py#Net', 'b/train.py > b/model.py#Net']);
});

test('An update tells of files whose names mean something else now', async () => {
	const model = await mapOf(project);
	const same = model.update(await parse({ 'loose.py': project['loose.py'] }));
	const removed = model.update(new Map([['pkg/other.py', undefined]]));
	assert.deepStrictEqual({ same, removed: removed.sort(), loose: model.files.get('loose.py')[0].bases, gone: model.files.has('pkg/other.py') }, {
		same: [],
		removed: ['data.py', 'loose.py', 'pkg/other.py'],
		loose: [{ name: 'Norm', target: 'pkg/layers.py#Norm' }],
		gone: false,
	});
});

test('a class that appears later is found by a file that imports it under another name', async () => {
	const model = await mapOf({ 'a.ts': `import { Base as Parent } from './pkg/b';\nclass A extends Parent { }\n`, 'pkg/b.ts': '' });
	model.update(await parse({ 'pkg/b.ts': 'export class Base { }\n' }));
	assert.deepStrictEqual(relations(model), ['a.ts#A Parent pkg/b.ts#Base']);
});

test('Rust: a trait implemented in another file', async () => {
	const model = await mapOf({ 'a.rs': 'struct A;', 'b.rs': 'trait T {}\nimpl T for A { fn f(&self) {} }' });
	assert.deepStrictEqual({ relations: relations(model), parent: model.files.get('b.rs')[1].parent }, { relations: ['a.rs#A T b.rs#T'], parent: 'a.rs#A' });
});

test('Rust: a trait that is gone, implemented in a third file', async () => {
	const model = await mapOf({ 'a.rs': 'struct A;', 'b.rs': 'trait T {}', 'c.rs': 'impl T for A { fn f(&self) {} }' });
	const before = relations(model);
	model.update(new Map([['b.rs', undefined]]));
	assert.deepStrictEqual({ before, after: relations(model) }, { before: ['a.rs#A T b.rs#T'], after: ['a.rs#A T -'] });
});

test('The files of .nazar/symbols', async () => {
	const files = mapFiles((await mapOf(project)).files);
	assert.deepStrictEqual([...files.keys()].sort(), ['_overview.md', '_root.md', 'pkg.md']);
	assert.strictEqual(files.get('pkg.md').split('## Symbols')[0].split('## Class diagram')[1].trim(), [
		'```mermaid', 'classDiagram', '  class c0["Net"]', '  class c1["Norm"]', '  c0 *-- c1 : n', '```',
	].join('\n'));
	assert.match(files.get('_overview.md'), /- \[pkg\]\(pkg\.md\): 3 files, 5 classes \(Linear, Norm, Net, Data, Norm\)/);
});

test('What the model gets', async () => {
	const { files } = await mapOf(project);
	assert.deepStrictEqual({
		whole: promptText(files, 10_000).includes('- class **Net** extends nn.Module, has n: Norm (pkg/layers.py) :4-7'),
		overview: promptText(files, 400).split('\n\n')[1],
		none: promptText(new Map([['a.py', []]]), 400),
		exact: findText(files, 'Linear', undefined, 1000),
		partial: findText(files, 'net.', undefined, 1000),
		inFile: findText(files, '', 'pkg/other.py', 1000),
		cut: findText(files, 'norm', undefined, 40).split('\n').at(-1),
		nothing: findText(files, 'nowhere', undefined, 1000).split('.')[0],
	}, {
		whole: true,
		overview: '- (top folder): 2 files, 2 classes (Dataset, Loose)\n- pkg: 3 files, 5 classes (Linear, Norm, Net, Data, Norm)\n</symbol_map>',
		none: undefined,
		exact: 'pkg/layers.py:1-2 class **Linear**\n  extended by: Dataset (data.py:3)',
		partial: 'pkg/model.py:5-7 `Net.__init__(self)`',
		inFile: 'pkg/other.py:1-2 class **Norm**',
		cut: '(1 of 2 shown. Narrow the query or the path to see others.)',
		nothing: 'No symbol matches',
	});
});

/** The calls between the symbols of a project, as `from > to` with the number of places when there are several. */
async function callsOf(sources: Sources): Promise<string[]> {
	const calls = new SymbolCalls();
	const model = await mapOf(sources);
	calls.update(model, model.files.keys());
	return Object.keys(sources).flatMap(path => calls.of(path).map(({ from, to, count }: { from?: string; to: string; count: number }) => `${from ?? path} > ${to}${count > 1 ? ` ${count}` : ''}`));
}

test('Python: calls that are certain', async () => {
	assert.deepStrictEqual(await callsOf({
		'models/layers.py': `
import torch.nn as nn
class Attention(nn.Module):
    def forward(self, x):
        return self.split(x)
    def split(self, x): return x
class Fast(Attention):
    def forward(self, x):
        return super().forward(self.split(x))
def init(module): pass
`,
		'models/gpt.py': `
import torch
from .layers import Attention, init as start
from . import layers
class Block(nn.Module):
    def __init__(self):
        self.attn = Attention()
        self.fast = layers.Fast()
        self.many = nn.ModuleList([Attention() for _ in range(3)])
        self.apply(start)
    def forward(self, x):
        x = self.attn(x) + self.attn(x)
        for layer in self.many: x = layer(x)
        return self.many(torch.relu(self.fast.split(x)))
def build(init, Block=None):
    init()
    layers.init(Block())
def check():
    class Block: pass
    return Block()
`,
		'train.py': `
from models.gpt import Block, build
import models.layers as L
block = Block()
build(None)
L.init(open('x').get())
print(Attention.forward(None))
`,
	}), [
		'models/layers.py#Attention.forward > models/layers.py#Attention.split',
		'models/layers.py#Fast.forward > models/layers.py#Attention.forward',
		'models/layers.py#Fast.forward > models/layers.py#Attention.split',
		'models/gpt.py#Block.__init__ > models/layers.py#Attention 2',
		'models/gpt.py#Block.__init__ > models/layers.py#Fast',
		'models/gpt.py#Block.forward > models/layers.py#Attention.forward 2',
		'models/gpt.py#Block.forward > models/layers.py#Attention.split',
		'models/gpt.py#build > models/layers.py#init',
		'train.py > models/gpt.py#Block.__init__',
		'train.py > models/gpt.py#build',
		'train.py > models/layers.py#init',
	]);
});

test('Other languages: calls that are certain', async () => {
	assert.deepStrictEqual({
		typescript: await callsOf({
			'src/a.ts': `import { B, make as create } from './b'; import * as b from './b'; import { join } from 'path';
class A extends B { constructor(private readonly other: B) { super(); } run() { this.other.go(); this.go(); create(); b.make(); join(); fetch(); const f = () => {}; f(); } }
function f() { return new A(null); }`,
			'src/b.ts': 'export class B { constructor() {} go() { helper(); } }\nexport function make() { return B.name; }\nconst helper = () => 1; export function join() {} export function fetch() {}',
		}),
		cpp: await callsOf({ 'a.cpp': 'struct B { void go() {} };\nstruct A { B* b; void f() { g(); this->g(); b->go(); h(); auto x = new B(); } void g() {} };\nint h() { return 0; }' }),
		java: await callsOf({ 'A.java': 'class A { B b; A() {} void f() { g(); this.b.go(); new B(); B.make(); } void g() {} }\nclass B { void go() {} static void make() {} }' }),
		go: await callsOf({ 'm/a.go': 'package m\nimport "example.com/n"\ntype A struct { b B }\ntype B struct {}\nfunc (a *A) F() { a.G(); a.b.H(); help(); n.Out() }\nfunc (a *A) G() {}\nfunc (b B) H() {}\nfunc help() {}', 'n/b.go': 'package n\nfunc Out() {}\nfunc help() {}' }),
		rust: await callsOf({ 'a.rs': 'struct A { b: B }\nstruct B {}\nimpl B { fn new() -> B { B {} } fn go(&self) {} }\nimpl A { fn f(&self) { self.g(); self.b.go(); B::new(); help(); Self::h(); } fn g(&self) {} fn h() {} }\nfn help() {}' }),
	}, {
		typescript: [
			'src/a.ts#A.constructor > src/b.ts#B.constructor',
			'src/a.ts#A.run > src/b.ts#B.go 2',
			'src/a.ts#A.run > src/b.ts#make 2',
			'src/a.ts#f > src/a.ts#A.constructor',
			'src/b.ts#B.go > src/b.ts#helper',
		],
		cpp: ['a.cpp#A.f > a.cpp#A.g 2', 'a.cpp#A.f > a.cpp#B.go', 'a.cpp#A.f > a.cpp#h', 'a.cpp#A.f > a.cpp#B'],
		java: ['A.java#A.f > A.java#A.g', 'A.java#A.f > A.java#B.go', 'A.java#A.f > A.java#B', 'A.java#A.f > A.java#B.make'],
		go: ['m/a.go#A.F > m/a.go#A.G', 'm/a.go#A.F > m/a.go#B.H', 'm/a.go#A.F > m/a.go#help', 'm/a.go#A.F > n/b.go#Out'],
		rust: ['a.rs#A.f > a.rs#A.g', 'a.rs#A.f > a.rs#B.go', 'a.rs#A.f > a.rs#B.new', 'a.rs#A.f > a.rs#help', 'a.rs#A.f > a.rs#A.h'],
	});
});

test('Code with many levels does not take long', async () => {
	const count = 3000;
	const started = Date.now();
	const files = await parse({
		'sum.py': `def f(g):\n    g(1)${' + h(2)'.repeat(count)}\n`,
		'else.js': `class A { m() { ${'if (a) { this.x = new B(); } else '.repeat(count)} f(); } }`,
	});
	assert.deepStrictEqual([files.get('sum.py').symbols[0].calls, files.get('else.js').symbols[0].has, files.get('else.js').symbols[1].calls], [[['h', count]], [{ attribute: 'x', name: 'B' }], [['B', count], ['f', 1]]]);
	assert.ok(Date.now() - started < 5000);
});

test('Calls follow changes, also of other files', async () => {
	const model = new SymbolModel();
	const calls = new SymbolCalls();
	const change = async (sources: Sources) => {
		const files = await parse(sources);
		model.update(files);
		return calls.update(model, files.keys());
	};
	assert.deepStrictEqual(await change({ 'a.py': 'from b import f\ndef g(): f()', 'b.py': 'x = 1', 'c.py': 'def h(): pass' }), ['a.py', 'b.py', 'c.py']);
	assert.deepStrictEqual(calls.of('a.py'), []);
	assert.deepStrictEqual(await change({ 'b.py': 'def f(): pass' }), ['a.py']);
	assert.deepStrictEqual(calls.of('a.py'), [{ from: 'a.py#g', to: 'b.py#f', count: 1 }]);
	assert.deepStrictEqual(await change({ 'a.py': 'from b import f\n\ndef g(): f() + f()' }), ['a.py']);
	model.update(new Map([['b.py', undefined]]));
	assert.deepStrictEqual(calls.update(model, ['b.py']), ['b.py', 'a.py']);
});

test('Summaries: a class has the hash of its code without the methods', async () => {
	const hashes = async (text: string) => (await parse({ 'a.py': text })).get('a.py').symbols.map((symbol: { hash: string }) => symbol.hash);
	const [before, body, field] = await Promise.all([
		hashes('\n\nclass A:\n    x = 1\n    def f(self):\n        return 1\n'),
		hashes('class A:\n    x = 1\n    def f(self):\n        return 2\n'),
		hashes('class A:\n    x = 2\n    def f(self):\n        return 1\n'),
	]);
	assert.deepStrictEqual({ body: body.map((hash: string, index: number) => hash === before[index]), field: field.map((hash: string, index: number) => hash === before[index]) }, { body: [true, false], field: [false, true] });
});

test('Summaries: kept, and outdated when enough of the code changed', () => {
	const part = (hash: string, code: string, id = 'a.py#f') => ({ id, kind: 'function', hash, code });
	const lines = (count: number, changed = 0) => Array.from({ length: count }, (_, index) => `x${index} = ${index < changed ? 'new' : 'old'}`).join('\n');
	const first = new SummaryStore();
	first.add(part('one', lines(10)), 'Does  this\nand that.');
	first.keep(new Map([['a.py#f', 'one']]));
	const store = new SummaryStore();
	store.read(first.toText());
	const broken = new SummaryStore();
	broken.read('{"version":1,"summaries":{"a":[1,2]}');
	assert.deepStrictEqual({
		same: store.get('one', false),
		little: [store.isOutdated(part('two', lines(10, 1)), 0.2), store.get('two', true), store.get('two', false)],
		much: [store.isOutdated(part('three', lines(10, 2)), 0.2), store.get('three', true)],
		unknown: store.isOutdated(part('four', lines(10), 'a.py#g'), 0.2),
		broken: broken.size,
	}, {
		same: 'Does this and that.',
		little: [false, 'Does this and that.', undefined],
		much: [true, undefined],
		unknown: true,
		broken: 0,
	});
	assert.deepStrictEqual(readSummaries('Here:\n1: One.\n 3) Three: it is.\n4: Too many.', 3), ['One.', undefined, 'Three: it is.']);
});

test('Summaries in what the model gets', async () => {
	const { files } = await mapOf({ 'a.py': 'def f(x):\n    pass\ndef g(): pass\n' });
	const described = new Map([...files].map(([name, symbols]) => [name, symbols.map((symbol: { name: string }) => symbol.name === 'f' ? { ...symbol, summary: 'Splits the heads.' } : symbol)]));
	assert.deepStrictEqual({
		list: listText(described).split('\n').slice(1),
		short: promptText(described, 45).includes('Splits'),
		names: promptText(described, 45).includes('`f(x)` :1-2'),
		found: findText(described, 'heads', undefined, 1000),
	}, {
		list: ['- `f(x)` :1-2 — Splits the heads.', '- `g()` :3'],
		short: false,
		names: true,
		found: 'a.py:1-2 `f(x)` — Splits the heads.',
	});
});

test('Summaries of files: what a large project sends first', async () => {
	const sources = Object.fromEntries(['a', 'b', 'b/c'].flatMap(folder => ['x', 'y'].map(name => [`${folder}/${name}.py`, `class ${name.toUpperCase()}Scheduler:\n${Array.from({ length: 20 }, (_, index) => `    def method_${index}(self, value): pass\n`).join('')}`])));
	const { files } = await mapOf({ ...sources, 'config.py': 'lr = 1\n', 'empty.py': 'import os\n' });
	const summaries = new Map([...files.keys()].filter(name => name !== 'empty.py').map(name => [name, `Is ${name}.`]));
	const { files: many } = await mapOf(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`many/${index}.py`, 'def f(): pass\n'])));
	const sent = (maxLength: number, near?: string) => (promptText(files, maxLength, summaries, near) as string).split('\n').slice(3, -1);
	assert.deepStrictEqual({
		whole: sent(10_000).filter(line => line.startsWith('#')),
		files: sent(500),
		nearest: sent(140, 'b/c').filter(line => line.startsWith('#')),
		cut: (promptText(many, 150, new Map([...many.keys()].map(name => [name, 'One of many.']))) as string).split('\n').slice(-5, -1),
		list: findText(files, '', 'b', 400, summaries).split('\n').slice(1),
		file: findText(files, '', 'config.py', 400, summaries),
	}, {
		whole: ['### a/x.py — Is a/x.py.', '### a/y.py — Is a/y.py.', '### b/c/x.py — Is b/c/x.py.', '### b/c/y.py — Is b/c/y.py.', '### b/x.py — Is b/x.py.', '### b/y.py — Is b/y.py.', '### config.py — Is config.py.'],
		files: ['### (top folder)', '- config.py — Is config.py.', '', '### a', '- x.py — Is a/x.py.', '- y.py — Is a/y.py.', '', '### b', '- x.py — Is b/x.py.', '- y.py — Is b/y.py.', '', '### b/c', '- x.py — Is b/c/x.py.', '- y.py — Is b/c/y.py.'],
		nearest: ['### b/c', '### b'],
		cut: ['### many', '- 0.py — One of many.', '- 1.py — One of many.', '(and 18 more files)'],
		list: ['### b', '- x.py — Is b/x.py.', '- y.py — Is b/y.py.', '### b/c', '- x.py — Is b/c/x.py.', '- y.py — Is b/c/y.py.'],
		file: 'config.py — Is config.py.',
	});
});

test('A look-up by several words', async () => {
	const { files } = await mapOf({ 'optim.py': 'class LRSchedulerArgs: pass\ndef lr_scheduler_builder(): pass\ndef clip(): pass\n' });
	const described = new Map([...files].map(([name, symbols]) => [name, symbols.map((symbol: { name: string }) => symbol.name === 'clip' ? { ...symbol, summary: 'Limits the norm of the gradient.' } : symbol)]));
	const found = (query: string) => findText(described, query, undefined, 1000).split('\n').map((line: string) => line.slice(0, 30));
	assert.deepStrictEqual([found('lr scheduler'), found('gradient clip'), found('gradient norm scaler'), found('tokenizer vocabulary').length], [
		['optim.py:1 class **LRScheduler', 'optim.py:2 `lr_scheduler_build'],
		['optim.py:3 `clip()` — Limits t'],
		['Nothing has all of these words', 'optim.py:3 `clip()` — Limits t'],
		1,
	]);
});

test('The hash of a file: its names and the code outside of them', async () => {
	const hashes = [...(await parse({
		'same.py': 'import a\nx = 1\ndef f(): return 1\n', 'body.py': 'import a\nx = 1\ndef f(): return 2\n',
		'name.py': 'import a\nx = 1\ndef g(): return 1\n', 'script.py': 'x = 1\n', 'imports.py': '# re-exports\nfrom a import b\n',
	})).values()].map(file => file.hash);
	assert.deepStrictEqual([hashes[0] === hashes[1], hashes[0] === hashes[2], !!hashes[3], !!hashes[4]], [true, false, true, false]);
});

test('C++: qualifiers of CUDA and macros that only the project knows', async () => {
	assert.deepStrictEqual(await linesOf('ops.cu', `
template <int A>
__launch_bounds__(256, A) __global__ void kernel(float* x) { }
extern "C" __global__ void plain(float* x) { }
static MY_INLINE float scale(float x) { return x; }
class TORCH_API Linear final : public Module {
  public:
    __host__ __device__ int size() const { return n; }
    int n;
};
struct FOO other = {1};
`), await linesOf('ops.cu', `
template <int A>
void kernel(float* x) { }
extern "C" { void plain(float* x) { } }
static float scale(float x) { return x; }
class Linear final : public Module {
  public:
    int size() const { return n; }
    int n;
};
struct FOO other = {1};
`));
});

test('C++: CUDA macros of a project, beginnings that depend on a condition and functions of a friend', async () => {
	const code = `
#define CUTLASS_DEVICE __forceinline__ __device__
struct Cache {
	CUTLASS_DEVICE cute::tuple<int, int> indices() { return {}; }
	CUTLASS_HOST_DEVICE
	Cache(int n) { data = make(n)(_, _); }
#ifdef ROCM
	Cache() : id(1)
#else
	Cache() : id(2)
#endif
	, size(3) { }
	friend Cache inverse(const Cache &m) { return m; }
};
#if defined(WIN32)
DWORD WINAPI work(void *p)
#else
void *work(void *p)
#endif
{
}
struct __align__(8) Pair { int a; };
int main() { }
`;
	const expected = ['class Cache', 'method Cache.indices', 'method Cache.Cache', 'method Cache.Cache', 'function inverse', 'function work', 'class Pair', 'function main'];
	const found = async (text: string) => (await parse({ 'cache.cuh': text })).get('cache.cuh')!.symbols.map((symbol: { kind: string; name: string }) => `${symbol.kind} ${symbol.name}`);
	assert.deepStrictEqual([await found(code), await found(code.replace(/\n/g, '\r\n'))], [expected, expected]);
});

test('Classes with the same name: the imported one, also through a module that only passes it on', async () => {
	const model = await mapOf({
		'lib/__init__.py': 'from .utils import Mixin\nfrom .layers import *\n',
		'lib/utils.py': 'class Mixin: pass\n',
		'lib/layers.py': 'class Block: pass\n',
		'lib/dummies.py': 'class Mixin: pass\nclass Block: pass\n',
		'lib/models/gpt.py': 'from ...lib import Mixin, Block as Part\nclass GPT(Mixin, Part): pass\n',
		'web/line.ts': 'export class Line { }\nexport class Event { }\n',
		'web/gpu/line.ts': 'export class Line { }\n',
		'web/thick.ts': `import { Line } from './line';\nimport { Event } from '../../base/event';\nimport { Line as Other } from './gpu/line.js';\nclass Thick extends Line { event: Event; other: Other; }\n`,
	});
	const targets = (path: string) => model.files.get(path).flatMap((symbol: MapSymbol) => [...symbol.bases ?? [], ...symbol.has ?? []].map(({ name, target }) => `${name}: ${target}`));
	assert.deepStrictEqual([targets('lib/models/gpt.py'), targets('web/thick.ts')], [
		['Mixin: lib/utils.py#Mixin', 'Part: lib/layers.py#Block'],
		['Line: web/line.ts#Line', 'Event: undefined', 'Other: web/gpu/line.ts#Line'],
	]);
});

test('TypeScript: no call of something else with the same name', async () => {
	assert.deepStrictEqual(await callsOf({
		'path.ts': 'export const normalize = make();\n',
		'other.ts': 'export function normalize() { }\nexport function passed() { }\n',
		'index.ts': `export { passed } from './other';\n`,
		'item.ts': 'export class Item { map() { } run() { } }\nexport interface Runs { dispose(): void }\n',
		'use.ts': `
import { normalize } from './path';
import { passed } from './index';
import { missing } from './gone';
import { Item, Runs } from './item';
import { Base } from 'library';
namespace Registry { export function get() { } }
class List extends Base implements Runs {
	one = this.add(new Item(() => []));
	many: Item[] = [];
	dispose() { super.dispose(); }
	go() { this.many.map(); this.one.map(); normalize(); passed(); missing(); Registry.get(); Other.INSTANCE.get(); }
}
`,
		'gone/away.ts': 'export function missing() { }\n',
	}), [
		'use.ts#List > item.ts#Item',
		'use.ts#List.go > item.ts#Item.map',
		'use.ts#List.go > other.ts#passed',
		'use.ts#List.go > use.ts#Registry.get',
	]);
});

test('C++: a name in a variable, a library or another language is not one of the project', async () => {
	const files = {
		'text.h': 'namespace text { class string { public: void clear(); bool empty(); }; void sort(); }\n',
		'util.cpp': 'namespace util { void size() { } void max() { } }\nvoid run() { }\nvoid plain() { }\n',
		'set.py': 'def set_all():\n    pass\n\nclass Base:\n    pass\n',
		'use.cpp': `
template<class T> struct Box { static void make() { } };
struct Part { void go() { } void size() { } };
struct Use : Base {
	std::string name;
	std::vector<Part> parts;
	std::unique_ptr<Part> one;
	void all(Work & work, void (*plain)(int)) {
		auto run = [](int a) { return a; };
		name.clear(); parts.size(); one->go(); work.size(); std::max(1, 2); set_all();
		run(1); plain(1); util::max(); Box<int>::make();
	}
};
`,
	};
	assert.deepStrictEqual(await callsOf(files), [
		'use.cpp#Use.all > use.cpp#Part.go',
		'use.cpp#Use.all > util.cpp#max',
		'use.cpp#Use.all > use.cpp#Box.make',
	]);
});

test('Go: a package is what the imports say', async () => {
	assert.deepStrictEqual(await callsOf({
		'internal/errors/errors.go': 'package errors\nfunc New() { }\n',
		'internal/server/server.go': 'package server\nfunc Start() { }\n',
		'tools/server/server.go': 'package server\nfunc Start() { }\n',
		'main.go': `package main
import (
	"errors"
	"example.com/app/internal/server"
	own "example.com/app/internal/errors"
)
func step() { }
func (s *Server) Run(step func()) { s.stop(); step() }
func (s *Server) stop() { }
type Server struct { }
func main() { errors.New(); own.New(); server.Start(); step() }
func other() { server := find(); server.Start() }
`,
	}), [
		'main.go#Server.Run > main.go#Server.stop',
		'main.go#main > internal/errors/errors.go#New',
		'main.go#main > internal/server/server.go#Start',
		'main.go#main > main.go#step',
	]);
});

test('C++: a method that a class only names is told from its code', async () => {
	const model = await mapOf({
		'net.h': 'class Net {\npublic:\n\tNet(int size);\n\tvirtual ~Net() = default;\n\ttemplate <typename T> T get(T a) const;\n\tint one() { return 1; }\n\tint size;\n};\nint free(int a);\n',
		'net.cpp': '#include "net.h"\nNet::Net(int s) : size(s) {}\ntemplate <typename T> T Net::get(T b) const { return b; }\n',
	});
	assert.deepStrictEqual([...model.files.values()].flat().map(({ id, isDeclaration, parent }) => `${id}${isDeclaration ? ' declared' : ''}${parent ? ` in ${parent}` : ''}`), [
		'net.h#Net', 'net.h#Net.Net declared in net.h#Net', 'net.h#Net.~Net in net.h#Net', 'net.h#Net.get declared in net.h#Net', 'net.h#Net.one in net.h#Net',
		'net.cpp#Net.Net in net.h#Net', 'net.cpp#Net.get in net.h#Net',
	]);
});

test('A syntax error does not hide what is still in the file, but what was deleted is gone', async () => {
	const source = `class MLP(nn.Module):
    def __init__(self):
        self.scale = 4

    def forward(self, x):
        return x * self.scale


class Block(nn.Module):
    @torch.no_grad()
    def forward(self, x):
        return self.mlp(x)

    def crop(self):
        pass


def train():
    pass
`;
	const before = (await parse({ 'model.py': source })).get('model.py');
	const after = async (change: (text: string) => string) => {
		const text = change(source);
		const parser = new Parser();
		parser.setLanguage(await Language.load(path.join(grammars, 'tree-sitter-python.wasm')));
		const root = parser.parse(text).rootNode;
		const model = new SymbolModel();
		model.update(new Map([['model.py', withKept(extract(root, 'python', [], text), before, root, text)]]));
		return [root.hasError, ...listText(model.files).split('\n').slice(1)];
	};
	const half = (text: string) => text.replace('x * self.scale', 'self.act(\n');
	const kept = ' (as before a syntax error in the file)';
	const start = [
		true,
		'- class **MLP** extends nn.Module :1-9',
		'  - `__init__(self)` :2-3',
		'  - `forward(self, x)` :5-9',
		`- class **Block** extends nn.Module :10-16${kept}`,
		`  - \`forward(self, x)\` :11-13${kept}`,
	];
	assert.deepStrictEqual([
		await after(half),
		await after(text => half(text).replace('    def crop(self):\n        pass\n', '')),
		await after(text => half(text).replace('def crop', '# def crop')),
	], [
		[...start, `  - \`crop(self)\` :15-16${kept}`, '- `train()` :19-20'],
		[...start, '- `train()` :17-18'],
		[...start, '- `train()` :19-20'],
	]);
});
