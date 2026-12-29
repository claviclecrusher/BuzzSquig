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
const { extract, languageOf } = require('../out/symbolExtract.js');
const { SymbolModel } = require('../out/symbolModel.js');
const { listText, mapFiles, promptText, findText } = require('../out/symbolText.js');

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
		files.set(name, extract(parser.parse(text).rootNode, languageOf(name)));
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

test('Rust: a trait implemented in another file', async () => {
	const model = await mapOf({ 'a.rs': 'struct A;', 'b.rs': 'trait T {}\nimpl T for A { fn f(&self) {} }' });
	assert.deepStrictEqual({ relations: relations(model), parent: model.files.get('b.rs')[1].parent }, { relations: ['a.rs#A T b.rs#T'], parent: 'a.rs#A' });
});

test('The files of .agent/symbols', async () => {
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
