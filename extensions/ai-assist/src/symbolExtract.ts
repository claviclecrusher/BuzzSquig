/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Finds the classes and functions of a source file, and how its classes relate to others, in the syntax
// tree of tree-sitter. Runs in a worker (`symbolWorker.ts`), so nothing of `vscode` is used here.

import { createHash } from 'crypto';

/** The part of a tree-sitter node that is used. */
export interface SyntaxNode {
	readonly type: string;
	readonly text: string;
	readonly startIndex: number;
	readonly endIndex: number;
	readonly startPosition: { readonly row: number };
	readonly endPosition: { readonly row: number };
	readonly parent: SyntaxNode | null;
	readonly hasError: boolean;
	readonly namedChildren: readonly (SyntaxNode | null)[];
	childForFieldName(name: string): SyntaxNode | null;
	descendantsOfType(types: string | string[]): (SyntaxNode | null)[];
}

export type SymbolKind = 'class' | 'method' | 'function';

/** A symbol as its file alone tells it: other classes are only names. */
export interface RawSymbol {
	/** With the names of the classes around it, such as `GPT.forward`. */
	readonly name: string;
	readonly kind: SymbolKind;
	/** Lines count from 1; the end is inclusive. */
	readonly startLine: number;
	readonly endLine: number;
	/** What follows the name of a function: parameters and the type of the result. */
	readonly signature?: string;
	/** C++: a method that the class only names. Its code is elsewhere. */
	readonly isDeclaration?: true;
	/** The classes it extends or implements, as written. */
	readonly bases?: readonly string[];
	/** The classes its fields hold, as written. */
	readonly has?: readonly { readonly attribute: string; readonly name: string; /** It is in a list or the like, not the value itself. */ readonly isInside?: true }[];
	readonly calls?: RawCalls;
	/** Of its code, for the summaries; of a class without its methods and inner classes. */
	readonly hash: string;
	/** The line that names it up to the name, by which it is found again in a file with a syntax error, and how far below `startLine` that is. */
	readonly head?: string;
	readonly headOffset?: number;
	/** The parser did not find it because of a syntax error: it is as it was before. */
	readonly isKept?: true;
}

/** What code calls, as written (`self.attn`, `Block`, `super.forward`, in C++ also `ns::f`), and in how many places. */
export type RawCalls = readonly (readonly [name: string, count: number])[];

export interface RawFile {
	readonly symbols: readonly RawSymbol[];
	/** What an imported name stands for. Python: a module path (`nn`: `torch.nn`). JavaScript: the module and the name in it (`./layers#Block`). Go: the path of the package. */
	readonly imports?: Readonly<Record<string, string>>;
	/** JavaScript: the names that it exports from other modules, and `*` for all of one. Python: the modules of which it imports everything. */
	readonly passesOn?: readonly string[];
	/** C++: the namespaces that it adds something to, each by its own name. */
	readonly namespaces?: readonly string[];
	/** Of the names in it and the code outside of them, for its summary. Missing when there is nothing but imports. */
	readonly hash?: string;
	/** The calls outside of its classes and functions. */
	readonly calls?: RawCalls;
	/** Rust: traits that a type of possibly another file implements. */
	readonly implemented?: readonly { readonly type: string; readonly trait: string }[];
}

export type Language = 'python' | 'javascript' | 'typescript' | 'tsx' | 'cpp' | 'java' | 'go' | 'rust';

const languages: Readonly<Record<string, Language>> = {
	py: 'python', pyi: 'python',
	js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
	ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
	c: 'cpp', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp', cu: 'cpp', cuh: 'cpp',
	java: 'java', go: 'go', rs: 'rust',
};

export const sourceExtensions = Object.keys(languages);

export function languageOf(path: string): Language | undefined {
	const extension = /\.(?<extension>\w+)$/.exec(path)?.groups?.extension.toLowerCase();
	return extension && Object.hasOwn(languages, extension) && !/\.min\.\w+$/.test(path) ? languages[extension] : undefined;
}

const maxSignature = 160;
/** Decorators and comments before the line with the name. */
const maxHeadLines = 30;

const hashOf = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 16);

function children(node: SyntaxNode | null | undefined): SyntaxNode[] {
	return (node?.namedChildren ?? []).filter(child => child !== null);
}

function descendants(node: SyntaxNode | null | undefined, ...types: string[]): SyntaxNode[] {
	return (node?.descendantsOfType(types) ?? []).filter(child => child !== null);
}

/** A name as written, without type arguments: `ns::C<T>` is `ns.C`. */
function plainName(node: SyntaxNode): string {
	return node.text.replace(/<[\s\S]*$/, '').replace(/\[[\s\S]*$/, '').replace(/::|->/g, '.').replace(/[\s*&]/g, '');
}

class Collector {
	readonly symbols: (Omit<RawSymbol, 'hash'> & { calls?: RawCalls })[] = [];
	/** Where each symbol is in the text, and what its code calls the object it belongs to (Go). */
	readonly ranges: { readonly start: number; readonly end: number; readonly self?: string }[] = [];
	readonly imports: Record<string, string> = Object.create(null);
	readonly implemented: { type: string; trait: string }[] = [];
	readonly passesOn: string[] = [];
	readonly namespaces = new Set<string>();

	/** `range` is the node with what belongs to the symbol, such as decorators. */
	add(kind: SymbolKind, name: string, range: SyntaxNode, more: Partial<RawSymbol> & { readonly self?: string } = {}): void {
		this.ranges.push({ start: range.startIndex, end: range.endIndex, self: more.self });
		this.symbols.push({
			name, kind,
			startLine: range.startPosition.row + 1,
			endLine: range.endPosition.row + 1,
			...(more.signature ? { signature: more.signature } : {}),
			...(more.isDeclaration ? { isDeclaration: true } : {}),
			...(more.bases?.length ? { bases: [...new Set(more.bases)] } : {}),
			...(more.has?.length ? { has: [...new Map(more.has.map(entry => [`${entry.attribute} ${entry.name}`, entry])).values()] } : {}),
		});
	}
}

/** What stands between the name of a function and its body. */
function signature(node: SyntaxNode, name: SyntaxNode): string {
	return signatureFrom(node, name.startIndex + name.text.length);
}

function signatureFrom(node: SyntaxNode, start: number): string {
	// C++ puts the initial values of a constructor before its body.
	const parts = children(node);
	const end = parts.find(child => child.startIndex >= start && child.type === 'field_initializer_list') ?? node.childForFieldName('body');
	let text = '';
	let from = start;
	// Not in the body, which can be long.
	for (const comment of parts.filter(part => !end || part.startIndex < end.startIndex).flatMap(part => descendants(part, 'comment', 'line_comment', 'block_comment'))) {
		if (comment.startIndex >= from) {
			text += node.text.slice(from - node.startIndex, comment.startIndex - node.startIndex);
			from = comment.startIndex + comment.text.length;
		}
	}
	text += node.text.slice(from - node.startIndex, end ? end.startIndex - node.startIndex : undefined);
	const line = text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/,? \)/g, ')').replace(/\s*(?::|=>|;)?\s*$/, '').trim();
	return line.length > maxSignature ? `${line.slice(0, maxSignature)}…` : line;
}

const inside = (scope: string, name: string) => scope ? `${scope}.${name}` : name;

type Has = { attribute: string; name: string; isInside?: true }[];
/** The classes in the type or the value of a field. */
const holds = (attribute: string | undefined, names: readonly string[]): Has => attribute ? names.map(name => ({ attribute, name })) : [];

// --- Python

function pythonBlock(block: SyntaxNode | null, scope: string, out: Collector): void {
	for (const child of children(block)) {
		const node = child.type === 'decorated_definition' ? child.childForFieldName('definition')! : child;
		const name = node.childForFieldName('name');
		if (node.type === 'function_definition' && name) {
			out.add(scope ? 'method' : 'function', inside(scope, name.text), child, { signature: signature(node, name) });
		} else if (node.type === 'class_definition' && name) {
			const body = node.childForFieldName('body');
			out.add('class', inside(scope, name.text), child, {
				bases: children(node.childForFieldName('superclasses')).filter(base => ['identifier', 'attribute', 'subscript'].includes(base.type)).map(plainName),
				has: pythonFields(body),
			});
			pythonBlock(body, inside(scope, name.text), out);
		} else if (['if_statement', 'elif_clause', 'else_clause', 'try_statement', 'except_clause', 'finally_clause', 'with_statement', 'block'].includes(node.type)) {
			pythonBlock(node, scope, out);
		}
	}
}

/** `self.x = Class()` anywhere in the class, and `x: Class` or `x = Class()` directly in it. */
function pythonFields(body: SyntaxNode | null): Has {
	const has: Has = [];
	const names = (node: SyntaxNode | null) => descendants(node, 'call').map(call => call.childForFieldName('function')!)
		.filter(called => called.type === 'identifier' || /^[\w.]+$/.test(called.text)).map(plainName).filter(name => !/^(?:self|cls|super)\b/.test(name));
	const inner = descendants(body, 'class_definition');
	for (const assignment of descendants(body, 'assignment')) {
		const left = assignment.childForFieldName('left');
		const isDirect = assignment.parent?.parent?.startIndex === body!.startIndex && assignment.parent.parent.type === 'block';
		const attribute = left && (/^self\.(?<name>\w+)$/.exec(left.text)?.groups?.name ?? (isDirect && left.type === 'identifier' ? left.text : undefined));
		if (!attribute || inner.some(other => isInside(assignment, other))) {
			continue;
		}
		const type = assignment.childForFieldName('type');
		has.push(...holds(attribute, [
			...names(assignment.childForFieldName('right')),
			...descendants(type, 'identifier', 'attribute').filter(node => node.parent?.type !== 'attribute').map(plainName),
		]));
	}
	return has;
}

/** Whether `node` is inside of `other`. To go up by `parent` takes minutes in code with thousands of levels, such as a long sum. */
function isInside(node: SyntaxNode, other: SyntaxNode): boolean {
	return other.startIndex <= node.startIndex && node.endIndex <= other.endIndex && node.endIndex - node.startIndex < other.endIndex - other.startIndex;
}

function pythonImports(root: SyntaxNode, out: Collector): void {
	for (const statement of descendants(root, 'import_statement', 'import_from_statement')) {
		const module = statement.childForFieldName('module_name');
		if (module && children(statement).some(child => child.type === 'wildcard_import')) {
			out.passesOn.push(module.text);
		}
		for (const child of children(statement)) {
			if (child.startIndex === module?.startIndex || (child.type !== 'dotted_name' && child.type !== 'aliased_import')) {
				continue;
			}
			const name = child.type === 'aliased_import' ? child.childForFieldName('name')!.text : child.text;
			const alias = child.childForFieldName('alias')?.text;
			if (module) {
				out.imports[alias ?? name] = `${module.text}${module.text.endsWith('.') ? '' : '.'}${name}`;
			} else {
				// `import a.b` makes `a` known.
				out.imports[alias ?? name.split('.')[0]] = alias ? name : name.split('.')[0];
			}
		}
	}
}

// --- JavaScript and TypeScript

function scriptImports(root: SyntaxNode, out: Collector): void {
	for (const statement of children(root).filter(node => node.type === 'import_statement')) {
		const module = statement.childForFieldName('source')?.text.slice(1, -1);
		const clause = children(statement).find(child => child.type === 'import_clause');
		for (const part of module ? children(clause) : []) {
			if (part.type === 'identifier') {
				out.imports[part.text] = `${module}#default`;
			} else if (part.type === 'namespace_import') {
				out.imports[children(part)[0].text] = `${module}#`;
			}
		}
		for (const name of descendants(clause, 'import_specifier')) {
			const imported = name.childForFieldName('name')!.text;
			out.imports[name.childForFieldName('alias')?.text ?? imported] = `${module}#${imported}`;
		}
	}
	for (const statement of children(root).filter(node => node.type === 'export_statement')) {
		const isFromModule = !!statement.childForFieldName('source');
		const names = descendants(children(statement).find(child => child.type === 'export_clause'), 'export_specifier');
		if (isFromModule && !names.length) {
			out.passesOn.push('*');
		}
		for (const name of names) {
			const own = name.childForFieldName('name')!.text;
			if (isFromModule || Object.hasOwn(out.imports, own)) {
				out.passesOn.push(name.childForFieldName('alias')?.text ?? own);
			}
		}
	}
}

const scriptClasses = ['class_declaration', 'abstract_class_declaration', 'interface_declaration', 'enum_declaration', 'class'];
const typeNodes = (node: SyntaxNode | null | undefined) => descendants(node, 'type_identifier', 'nested_type_identifier')
	.filter(name => name.parent?.type !== 'nested_type_identifier');
const typeNames = (node: SyntaxNode | null | undefined) => typeNodes(node).map(plainName);

/** What is not itself of the class that is named in it. */
const containers = ['array_type', 'tuple_type', 'function_type', 'constructor_type', 'object_type', 'lookup_type', 'array', 'object', 'arrow_function', 'function_expression'];

/** The classes in the type and the value of a field. */
function scriptFields(attribute: string | undefined, type: SyntaxNode | null, value?: SyntaxNode | null): Has {
	const within = (whole: SyntaxNode | null | undefined, nodes: SyntaxNode[], nameOf: (node: SyntaxNode) => string): Has => {
		// The outermost ones, in the order of the code like `nodes`.
		const around: SyntaxNode[] = [];
		for (const container of nodes.length ? descendants(whole, ...containers) : []) {
			if (!around.length || !isInside(container, around[around.length - 1])) {
				around.push(container);
			}
		}
		let next = 0;
		return nodes.flatMap(node => {
			while (next < around.length && around[next].endIndex <= node.startIndex) {
				next++;
			}
			const isHeld = next < around.length && isInside(node, around[next]);
			return holds(attribute, [nameOf(node)]).map(entry => isHeld ? { ...entry, isInside: true } : entry);
		});
	};
	return [...within(type, typeNodes(type), plainName), ...within(value, descendants(value, 'new_expression'), node => plainName(node.childForFieldName('constructor')!))];
}

function scriptBlock(block: SyntaxNode | null, scope: string, out: Collector): void {
	for (const node of children(block)) {
		const name = node.childForFieldName('name') ?? node.childForFieldName('property');
		if (node.type === 'export_statement') {
			scriptBlock(node, scope, out);
		} else if (node.type === 'ambient_declaration' || node.type === 'expression_statement') {
			scriptBlock(node, scope, out);
		} else if (scriptClasses.includes(node.type)) {
			scriptClass(node, name?.text ?? 'default', node, scope, out);
		} else if ((node.type === 'internal_module' || node.type === 'module') && name) {
			scriptBlock(node.childForFieldName('body'), inside(scope, name.text), out);
		} else if (['function_declaration', 'generator_function_declaration', 'function_signature'].includes(node.type) && name) {
			out.add('function', inside(scope, name.text), node, { signature: signature(node, name) });
		} else if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
			for (const declarator of children(node)) {
				const value = declarator.childForFieldName('value');
				const variable = declarator.childForFieldName('name');
				if (value?.type === 'class' && variable) {
					scriptClass(value, variable.text, node, scope, out);
				} else if (value && variable && ['arrow_function', 'function_expression', 'generator_function'].includes(value.type)) {
					out.add('function', inside(scope, variable.text), node, { signature: functionValue(value) });
				}
			}
		}
	}
}

function functionValue(value: SyntaxNode): string {
	const parameters = value.childForFieldName('parameters') ?? value.childForFieldName('parameter');
	return parameters ? signatureFrom(value, parameters.startIndex) : '';
}

function scriptClass(node: SyntaxNode, name: string, range: SyntaxNode, scope: string, out: Collector): void {
	const qualified = inside(scope, name);
	const body = node.childForFieldName('body');
	const bases: string[] = [];
	for (const heritage of children(node).filter(child => child.type === 'class_heritage' || child.type === 'extends_type_clause')) {
		const clauses = children(heritage).some(child => child.type.endsWith('_clause')) ? children(heritage) : [heritage];
		for (const clause of clauses) {
			bases.push(...children(clause).filter(base => ['identifier', 'member_expression', 'type_identifier', 'nested_type_identifier', 'generic_type'].includes(base.type)).map(plainName));
		}
	}
	const has: Has = [];
	const methods: { name: string; node: SyntaxNode; signature: string }[] = [];
	for (const member of children(body)) {
		const memberName = member.childForFieldName('name') ?? member.childForFieldName('property');
		const value = member.childForFieldName('value');
		if (!memberName) {
			continue;
		}
		if (['method_definition', 'method_signature', 'abstract_method_signature'].includes(member.type)) {
			methods.push({ name: memberName.text, node: member, signature: signature(member, memberName) });
			if (memberName.text === 'constructor') {
				for (const parameter of children(member.childForFieldName('parameters')).filter(p => children(p).some(child => child.type === 'accessibility_modifier') || /^readonly\b/.test(p.text))) {
					has.push(...scriptFields(parameter.childForFieldName('pattern')?.text, parameter.childForFieldName('type')));
				}
			}
		} else if (value?.type === 'arrow_function' || value?.type === 'function_expression') {
			methods.push({ name: memberName.text, node: member, signature: functionValue(value) });
		} else {
			has.push(...scriptFields(memberName.text, member.childForFieldName('type'), value));
		}
	}
	const inner = descendants(body, 'class_declaration', 'abstract_class_declaration', 'class');
	for (const assignment of descendants(body, 'assignment_expression')) {
		const attribute = /^this\.(?<name>#?\w+)$/.exec(assignment.childForFieldName('left')?.text ?? '')?.groups?.name;
		if (attribute && !inner.some(other => isInside(assignment, other))) {
			has.push(...scriptFields(attribute, null, assignment.childForFieldName('right')));
		}
	}
	out.add('class', qualified, range, { bases, has });
	for (const method of methods) {
		out.add('method', inside(qualified, method.name), method.node, { signature: method.signature });
	}
}

// --- C and C++

/**
 * What the grammar of C++ does not know: the qualifiers of CUDA, also as macros such as `CUTLASS_DEVICE`, and a macro between
 * `class` and the name, such as `class TORCH_API Linear`. Lines such as `#define` stay: the parser reads on in the next line when one ends with spaces.
 */
const unknownToCpp = /(?:\b__(?:global|device|host|shared|constant|managed|forceinline|noinline)__\b|\b__(?:launch_bounds|align)__\s*\([^()]*\)|(?<=\b(?:class|struct|union)\s+)[A-Z][A-Z\d_]+(?:\([^()]*\))?(?=\s+\w+\s*(?:final\s*)?(?::(?!:)|\{))|\b(?:[A-Z\d]+_)*(?:(?:HOST_?|FORCE_?|ALWAYS_?|HD_?)?(?:DEVICE|INLINE)|HD|API|EXPORT)\b(?=\s+(?:::)?[a-zA-Z_]))(?<!^[ \t]*#.*)/gm;

/** A condition with an alternative, and none in it. */
const alternatives = /^(?<start>[ \t]*#[ \t]*if.*\r?\n)(?<first>(?:(?![ \t]*#[ \t]*(?:if|el|endif)).*\r?\n)*)(?<others>[ \t]*#[ \t]*el(?:(?![ \t]*#[ \t]*(?:if|endif)).*\r?\n)*[ \t]*#[ \t]*endif.*)$/gm;

/** Keeps only the first of two beginnings of the same function: the parser takes them for two functions, of which one does not end. */
function withoutSecondStart(text: string): string {
	return text.replace(alternatives, (whole: string, start: string, first: string, others: string) => {
		const code = first.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '').trim();
		return !code || /[;}\\]$|^#.*$/.test(code.split('\n').at(-1)!.trim()) ? whole : blank(start) + first + blank(others);
	});
}

const blank = (text: string) => text.replace(/\S/g, ' ');

/** `text` for the parser. Every character stays at its place. */
export function forParser(text: string, language: Language): string {
	return language === 'cpp' ? withoutSecondStart(text.replace(unknownToCpp, blank)) : text;
}

function cppBlock(block: SyntaxNode | null, scope: string, inClass: boolean, out: Collector): void {
	// Macros can make the parser put what is around them into an error, with whole functions in it.
	for (const child of children(block).flatMap(part => part.type === 'ERROR' ? children(part) : [part])) {
		let node = child;
		while (node.type === 'template_declaration') {
			node = children(node).at(-1)!;
		}
		if (node.type === 'namespace_definition') {
			// Left out of the names: a class is known by its own name elsewhere.
			for (const name of node.childForFieldName('name')?.text.split('::') ?? []) {
				out.namespaces.add(name.trim());
			}
			cppBlock(node.childForFieldName('body'), scope, false, out);
		} else if (node.type === 'friend_declaration') {
			// A function that is written here is none of the class.
			cppBlock(node, '', false, out);
		} else if (node.type === 'linkage_specification' || node.type.startsWith('preproc_if') || node.type.startsWith('preproc_el') || node.type === 'declaration_list') {
			cppBlock(node, scope, inClass, out);
		} else if (node.type === 'function_definition' || (inClass && (node.type === 'declaration' || node.type === 'field_declaration'))) {
			const declarator = cppFunction(node.childForFieldName('declarator'));
			const name = declarator?.childForFieldName('declarator');
			if (declarator && name) {
				// After an unknown macro the type can be taken for a part of the name: `float f`.
				const own = cppName(name).replace(/^(?!operator\b)\w+\s+(?=\w+$)/, '');
				out.add(inClass || (name.type === 'qualified_identifier' && own.includes('.')) ? 'method' : 'function', inside(scope, own), child, { signature: signature(node, name), ...(node.type !== 'function_definition' ? { isDeclaration: true } : {}) });
			}
			cppClass(node.childForFieldName('type'), child, scope, out);
		} else if (node.type === 'declaration' || node.type === 'type_definition' || node.type === 'field_declaration') {
			const alias = node.type === 'type_definition' ? node.childForFieldName('declarator')?.text : undefined;
			cppClass(node.childForFieldName('type'), child, scope, out, alias);
		} else {
			cppClass(node, child, scope, out);
		}
	}
}

/** The function in a declarator: `*f(int)` is a pointer to the result of one. */
function cppFunction(node: SyntaxNode | null): SyntaxNode | undefined {
	while (node && ['pointer_declarator', 'reference_declarator'].includes(node.type)) {
		node = node.childForFieldName('declarator') ?? children(node)[0] ?? null;
	}
	// A parenthesis means a pointer to a function: that is a field.
	return node?.type === 'function_declarator' && node.childForFieldName('declarator')?.type !== 'parenthesized_declarator' ? node : undefined;
}

/** `ns::A::f` is the member `A.f`; with one more name in front that is a namespace or a class around it. */
const cppName = (node: SyntaxNode) => node.type === 'qualified_identifier' ? plainNames(node.text).slice(-2).join('.') : node.text;
const plainNames = (text: string) => text.replace(/<[^<>]*>/g, '').split('::').map(part => part.trim()).filter(Boolean);

/** The classes in a type. Those of the standard library have common names, such as `string`, so they are left out. */
function cppTypes(node: SyntaxNode | null, isOfLibrary = false, isInside?: true): { name: string; isInside?: true }[] {
	switch (node?.type) {
		case 'type_identifier': return isOfLibrary ? [] : [{ name: node.text, isInside }];
		case 'qualified_identifier': return cppTypes(node.childForFieldName('name'), isOfLibrary || node.childForFieldName('scope')?.text === 'std', isInside);
		case 'template_type': {
			const template = node.childForFieldName('name');
			// A `unique_ptr` is used like what it points to.
			return [...cppTypes(template, isOfLibrary, isInside), ...cppTypes(node.childForFieldName('arguments'), false, /_ptr$/.test(template?.text ?? '') ? isInside : true)];
		}
		default: return children(node).flatMap(child => cppTypes(child, false, isInside));
	}
}

function cppClass(node: SyntaxNode | null, range: SyntaxNode, scope: string, out: Collector, alias?: string): void {
	const body = node?.childForFieldName('body');
	if (!node || !body || !['class_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier'].includes(node.type)) {
		return;
	}
	const own = node.childForFieldName('name')?.text ?? alias;
	if (!own) {
		return;
	}
	const name = inside(scope, own.replace(/<[\s\S]*$/, '').replace(/::/g, '.'));
	const has: Has = [];
	for (const field of children(body).filter(child => child.type === 'field_declaration' && !cppFunction(child.childForFieldName('declarator')))) {
		const attribute = descendants(field, 'field_identifier')[0]?.text;
		const type = field.childForFieldName('type');
		has.push(...cppTypes(type).flatMap(({ name, isInside }) => holds(attribute, [name]).map(entry => isInside ? { ...entry, isInside } : entry)));
	}
	const bases = children(children(node).find(child => child.type === 'base_class_clause')).filter(base => ['type_identifier', 'qualified_identifier', 'template_type'].includes(base.type)).map(plainName);
	out.add('class', name, range, { bases, has });
	if (node.type !== 'enum_specifier') {
		cppBlock(body, name, true, out);
	}
}

// --- Java

function javaBlock(block: SyntaxNode | null, scope: string, out: Collector): void {
	for (const node of children(block)) {
		const name = node.childForFieldName('name');
		if (node.type === 'enum_body_declarations') {
			javaBlock(node, scope, out);
		} else if (['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'].includes(node.type) && name) {
			const body = node.childForFieldName('body');
			const has: Has = [];
			for (const field of children(body).filter(child => child.type === 'field_declaration')) {
				has.push(...holds(field.childForFieldName('declarator')?.childForFieldName('name')?.text, typeNames(field.childForFieldName('type'))));
			}
			for (const component of node.type === 'record_declaration' ? children(node.childForFieldName('parameters')) : []) {
				has.push(...holds(component.childForFieldName('name')?.text, typeNames(component.childForFieldName('type'))));
			}
			const bases = children(node).filter(child => ['superclass', 'super_interfaces', 'extends_interfaces'].includes(child.type))
				.flatMap(clause => clause.type === 'superclass' ? children(clause) : children(children(clause)[0])).map(plainName);
			out.add('class', inside(scope, name.text), node, { bases, has });
			javaBlock(body, inside(scope, name.text), out);
		} else if (['method_declaration', 'constructor_declaration'].includes(node.type) && name) {
			out.add('method', inside(scope, name.text), node, { signature: signature(node, name) });
		}
	}
}

// --- Go

function goFile(root: SyntaxNode, out: Collector): void {
	for (const node of children(root)) {
		const name = node.childForFieldName('name');
		if (node.type === 'function_declaration' && name) {
			out.add('function', name.text, node, { signature: signature(node, name) });
		} else if (node.type === 'method_declaration' && name) {
			const type = descendants(node.childForFieldName('receiver'), 'type_identifier')[0]?.text;
			if (type) {
				const self = descendants(node.childForFieldName('receiver'), 'identifier')[0]?.text;
				out.add('method', inside(type, name.text), node, { signature: signature(node, name), self });
			}
		} else if (node.type === 'type_declaration') {
			for (const spec of children(node)) {
				goType(spec, children(node).length === 1 ? node : spec, out);
			}
		}
	}
}

function goImports(root: SyntaxNode, out: Collector): void {
	for (const spec of descendants(root, 'import_spec')) {
		const path = spec.childForFieldName('path')!.text.slice(1, -1);
		// Without the version, which is not in the name of the package: `yaml.v3`, `chi/v5`
		const name = spec.childForFieldName('name')?.text ?? path.replace(/[./]v\d+$/, '').split('/').at(-1)!;
		out.imports[name] = path;
	}
}

function goType(spec: SyntaxNode, range: SyntaxNode, out: Collector): void {
	const name = spec.childForFieldName('name')?.text;
	const type = spec.childForFieldName('type');
	if (!name || !type) {
		return;
	}
	const used = (node: SyntaxNode | null) => descendants(node, 'type_identifier', 'qualified_type').filter(child => child.parent?.type !== 'qualified_type').map(plainName);
	const bases: string[] = [];
	const has: Has = [];
	const methods: SyntaxNode[] = [];
	for (const member of children(type.type === 'struct_type' ? children(type)[0] : type.type === 'interface_type' ? type : undefined)) {
		if (member.type === 'field_declaration' && !member.childForFieldName('name')) {
			bases.push(...used(member.childForFieldName('type')).slice(0, 1));
		} else if (member.type === 'field_declaration') {
			has.push(...holds(member.childForFieldName('name')!.text, used(member.childForFieldName('type'))));
		} else if (member.type === 'type_elem') {
			bases.push(...used(member));
		} else if (member.type === 'method_elem') {
			methods.push(member);
		}
	}
	out.add('class', name, range, { bases, has });
	for (const method of methods) {
		const own = method.childForFieldName('name')!;
		out.add('method', inside(name, own.text), method, { signature: signature(method, own) });
	}
}

// --- Rust

function rustBlock(block: SyntaxNode | null, scope: string, isType: boolean, out: Collector): void {
	for (const node of children(block)) {
		const name = node.childForFieldName('name');
		const body = node.childForFieldName('body');
		if ((node.type === 'function_item' || node.type === 'function_signature_item') && name) {
			out.add(isType ? 'method' : 'function', inside(scope, name.text), node, { signature: signature(node, name) });
		} else if (['struct_item', 'enum_item', 'union_item', 'trait_item'].includes(node.type) && name) {
			const has: Has = node.type === 'trait_item' ? [] : children(body).flatMap((field, index) => {
				const type = field.type === 'field_declaration' ? field.childForFieldName('type') : field;
				const attribute = field.childForFieldName('name')?.text ?? String(index);
				return field.type === 'visibility_modifier' ? [] : holds(attribute, type?.type === 'type_identifier' ? [type.text] : typeNames(type));
			});
			const bases = children(node.childForFieldName('bounds')).filter(bound => bound.type !== 'lifetime').map(plainName);
			out.add('class', name.text, node, { bases, has });
			if (node.type === 'trait_item') {
				rustBlock(body, name.text, true, out);
			}
		} else if (node.type === 'impl_item') {
			const type = node.childForFieldName('type');
			const owner = type && plainName(type).split('.').at(-1)!;
			const trait = node.childForFieldName('trait');
			if (owner && /^\w+$/.test(owner)) {
				if (trait) {
					out.implemented.push({ type: owner, trait: plainName(trait) });
				}
				rustBlock(body, owner, true, out);
			}
		} else if (node.type === 'mod_item' && body) {
			// Modules are left out of the names, like the namespaces of C++.
			rustBlock(body, scope, false, out);
		}
	}
}

// --- calls

const callTypes: Readonly<Record<Language, readonly string[]>> = {
	python: ['call'],
	javascript: ['call_expression', 'new_expression'],
	typescript: ['call_expression', 'new_expression'],
	tsx: ['call_expression', 'new_expression'],
	cpp: ['call_expression', 'new_expression'],
	java: ['method_invocation', 'object_creation_expression'],
	go: ['call_expression'],
	rust: ['call_expression'],
};

/** The name in an expression: `a.b`, with `self` for the own object. Undefined for the result of something else, such as `f().b`. */
function nameIn(node: SyntaxNode | null): string | undefined {
	switch (node?.type) {
		case 'this': case 'self': return 'self';
		case 'super': return 'super';
		case 'identifier': case 'type_identifier': return node.text === 'this' ? 'self' : node.text;
		case 'generic_type': case 'template_function': case 'template_type': case 'qualified_identifier': case 'scoped_identifier': case 'scoped_type_identifier': case 'qualified_type': case 'nested_type_identifier': case 'generic_function':
			return /^[\w.]+$/.test(plainName(node)) ? plainName(node).replace(/^(?:self|this)\b/, 'self').replace(/^Self\b/, 'self') : undefined;
		case 'call': return node.childForFieldName('function')?.text === 'super' ? 'super' : undefined;
		case 'attribute': return joined(node.childForFieldName('object'), node.childForFieldName('attribute'));
		case 'member_expression': return joined(node.childForFieldName('object'), node.childForFieldName('property'));
		case 'selector_expression': return joined(node.childForFieldName('operand'), node.childForFieldName('field'));
		case 'field_access': return joined(node.childForFieldName('object'), node.childForFieldName('field'));
		case 'field_expression': return joined(node.childForFieldName('argument') ?? node.childForFieldName('value'), node.childForFieldName('field'));
		default: return undefined;
	}
}

function joined(object: SyntaxNode | null, member: SyntaxNode | null): string | undefined {
	const first = nameIn(object);
	return first && member ? `${first}.${plainName(member)}` : undefined;
}

function calledName(node: SyntaxNode): string | undefined {
	switch (node.type) {
		case 'method_invocation': {
			const object = node.childForFieldName('object');
			return object ? joined(object, node.childForFieldName('name')) : node.childForFieldName('name')?.text;
		}
		case 'new_expression': return nameIn(node.childForFieldName('constructor') ?? node.childForFieldName('type'));
		case 'object_creation_expression': return nameIn(node.childForFieldName('type'));
		default: {
			const called = node.childForFieldName('function');
			if (called?.type !== 'qualified_identifier') {
				return nameIn(called);
			}
			// Only C++ has this one. What is in a namespace is something else than what is in a variable.
			let name = called.text.replace(/\s+/g, '').replace(/^::/, '');
			for (let before = ''; before !== name;) {
				before = name;
				name = name.replace(/<[^<>]*>/g, '');
			}
			return /^\w+(?:::\w+)*$/.test(name) ? name : undefined;
		}
	}
}

const functionTypes = ['function_definition', 'lambda', 'function_declaration', 'function_expression', 'generator_function', 'generator_function_declaration', 'arrow_function', 'method_definition', 'lambda_expression', 'method_declaration', 'func_literal'];

const classTypes = ['class_definition', 'class_declaration', 'abstract_class_declaration'];

/** What gives a name to a value in a function. */
const bindingTypes = ['assignment', 'for_statement', 'for_in_clause', 'for_in_statement', 'named_expression', 'variable_declarator', 'as_pattern_target'];

/** What can give a name to a value in a function of C++ and Go, parameters included. */
const declarationTypes: Partial<Record<Language, readonly string[]>> = {
	cpp: ['declaration', 'parameter_declaration', 'optional_parameter_declaration', 'for_range_loop'],
	go: ['short_var_declaration', 'var_spec', 'const_spec', 'parameter_declaration', 'variadic_parameter_declaration', 'range_clause', 'type_switch_statement', 'receive_statement'],
};

/** The names that one of `declarationTypes` gives. */
function declaredNames(node: SyntaxNode, language: Language): string[] {
	if (language === 'go') {
		const left = node.childForFieldName('left') ?? node.childForFieldName('alias');
		return (left ? children(left) : node.type === 'type_switch_statement' || node.type === 'range_clause' || node.type === 'receive_statement' ? [] : children(node)).filter(child => child.type === 'identifier').map(child => child.text);
	}
	const nameOf = (declarator: SyntaxNode | null | undefined): string[] => {
		switch (declarator?.type) {
			case 'identifier': return [declarator.text];
			case 'structured_binding_declarator': return descendants(declarator, 'identifier').map(name => name.text);
			case 'init_declarator': case 'pointer_declarator': case 'reference_declarator': case 'array_declarator': case 'parenthesized_declarator':
				return nameOf(declarator.childForFieldName('declarator') ?? children(declarator)[0]);
			// Of a pointer to a function; else it declares a function.
			case 'function_declarator': {
				const inner = declarator.childForFieldName('declarator');
				return inner?.type === 'parenthesized_declarator' ? nameOf(inner) : [];
			}
			default: return [];
		}
	};
	const value = node.childForFieldName('default_value') ?? node.childForFieldName('right') ?? node.childForFieldName('body');
	return children(node).filter(child => child.startIndex !== value?.startIndex).flatMap(nameOf);
}

/** Whether it is a parameter or variable of one of `functions`, which are around a call: such a name does not mean what the file calls so. */
function isLocal(name: string, functions: readonly SyntaxNode[], known: Map<number, ReadonlySet<string>>, language: Language): boolean {
	for (const around of functions) {
		let locals = known.get(around.startIndex);
		const declarations = declarationTypes[language];
		if (!locals && declarations) {
			locals = new Set(descendants(around, ...declarations).flatMap(node => declaredNames(node, language)));
			known.set(around.startIndex, locals);
		}
		if (!locals) {
			const parameters = around.childForFieldName('parameters') ?? around.childForFieldName('parameter');
			// All with one walk through the function, which can be long.
			const found = descendants(around, ...bindingTypes, ...functionTypes, ...classTypes);
			const patterns = found.filter(one => bindingTypes.includes(one.type))
				.map(one => one.type === 'as_pattern_target' ? one : (one.type === 'variable_declarator' ? null : one.childForFieldName('left')) ?? one.childForFieldName('name'))
				.filter(pattern => pattern && !/[.[]/.test(pattern.text.replace(/^[[({]/, '')));
			const named = found.filter(one => !bindingTypes.includes(one.type) && one.startIndex !== around.startIndex).map(inner => inner.childForFieldName('name')?.text ?? '');
			const type = parameters?.type === 'identifier' ? [parameters] : descendants(parameters, 'identifier', 'shorthand_property_identifier_pattern').filter(one => !isInType(one, parameters!));
			locals = new Set([...type, ...patterns.flatMap(pattern => pattern!.type === 'identifier' ? [pattern!] : descendants(pattern, 'identifier', 'shorthand_property_identifier_pattern'))].map(one => one.text).concat(named));
			known.set(around.startIndex, locals);
		}
		if (locals.has(name)) {
			return true;
		}
	}
	return false;
}

/** Whether it is the type or the default value of a parameter, not its name. */
function isInType(node: SyntaxNode, parameters: SyntaxNode): boolean {
	for (let child = node, parent = node.parent; parent && child.startIndex !== parameters.startIndex; child = parent, parent = parent.parent) {
		if (parent.startIndex === parameters.startIndex && parent.type === parameters.type) {
			return false;
		}
		if (['type', 'value'].some(field => parent!.childForFieldName(field)?.startIndex === child.startIndex)) {
			return true;
		}
	}
	return false;
}

/** Counts the calls at the innermost symbol around each, and returns those outside of all symbols. */
function findCalls(root: SyntaxNode, language: Language, out: Collector): RawCalls {
	const order = out.ranges.map((range, index) => ({ ...range, index })).sort((a, b) => a.start - b.start || b.end - a.end);
	const counts = new Map<number, Map<string, number>>();
	const locals = new Map<number, ReadonlySet<string>>();
	const hasLocals = ['python', 'javascript', 'typescript', 'tsx', 'cpp', 'go'].includes(language);
	const around: typeof order = [];
	let next = 0;
	const functions = hasLocals ? descendants(root, ...functionTypes) : [];
	const functionsAround: SyntaxNode[] = [];
	let nextFunction = 0;
	for (const node of descendants(root, ...callTypes[language])) {
		while (next < order.length && order[next].start <= node.startIndex) {
			around.push(order[next++]);
		}
		while (around.length && around[around.length - 1].end <= node.startIndex) {
			around.pop();
		}
		while (nextFunction < functions.length && functions[nextFunction].startIndex <= node.startIndex) {
			functionsAround.push(functions[nextFunction++]);
		}
		while (functionsAround.length && functionsAround[functionsAround.length - 1].endIndex <= node.startIndex) {
			functionsAround.pop();
		}
		const symbol = around.at(-1);
		let name = calledName(node);
		const first = name?.split('.', 1)[0];
		// `super` in Python only names the class; what is called follows.
		if (!name || !first || (language === 'python' && name === 'super') || (hasLocals && first !== 'self' && first !== 'super' && first !== symbol?.self && isLocal(first, functionsAround.filter(one => isInside(node, one)), locals, language))) {
			continue;
		}
		if (symbol?.self && first === symbol.self) {
			name = `self${name.slice(first.length)}`;
		}
		const index = symbol?.index ?? -1;
		const own = counts.get(index) ?? new Map<string, number>();
		counts.set(index, own);
		own.set(name, (own.get(name) ?? 0) + 1);
	}
	out.symbols.forEach((symbol, index) => {
		if (counts.has(index)) {
			symbol.calls = [...counts.get(index)!];
		}
	});
	return [...counts.get(-1) ?? []];
}

/** The code of each symbol; of a class without its methods and inner classes, which are symbols of their own. */
function codeOf(root: SyntaxNode, text: string, { symbols, ranges }: Collector): string[] {
	const order = ranges.map((range, index) => ({ ...range, index })).sort((a, b) => a.start - b.start || b.end - a.end);
	const codes: string[] = [];
	for (const [place, { start, end, index }] of order.entries()) {
		let code = '';
		let from = start;
		for (let next = place + 1; symbols[index].kind === 'class' && next < order.length && order[next].start < end; next++) {
			if (order[next].start >= from) {
				code += text.slice(from - root.startIndex, order[next].start - root.startIndex);
				from = order[next].end;
			}
		}
		codes[index] = code + text.slice(from - root.startIndex, end - root.startIndex);
	}
	return codes;
}

/** The code of the file outside of its symbols. */
function codeOutside(root: SyntaxNode, text: string, { ranges }: Collector): string {
	let code = '';
	let from = root.startIndex;
	for (const { start, end } of [...ranges].sort((a, b) => a.start - b.start || b.end - a.end)) {
		if (start >= from) {
			code += text.slice(from - root.startIndex, start - root.startIndex);
			from = end;
		}
	}
	return (code + text.slice(from - root.startIndex)).replace(/\n\s*\n/g, '\n').trim();
}

/** A line as `head` has it: without what only formats it. */
export const lineStart = (line: string) => line.trim().replace(/\s+/g, ' ');

/** `lines` are those of the file from `first` on. */
function headOf({ name, kind, startLine, endLine }: Omit<RawSymbol, 'hash'>, lines: readonly string[], first: number): Pick<RawSymbol, 'head' | 'headOffset'> {
	const own = name.slice(name.lastIndexOf('.') + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const named = new RegExp(`^(?!\\s*(?:@|//|#|\\*)).*?(?<![\\w$])${own}${kind === 'class' ? '(?![\\w$])' : '(?=\\s*(?:[(<=[]|:(?!:)))'}`);
	const around = lines.slice(startLine - first, Math.min(endLine + 1 - first, startLine - first + maxHeadLines));
	const index = around.findIndex(line => named.test(line));
	return index < 0 ? {} : { head: lineStart(named.exec(around[index])![0]), ...(index ? { headOffset: index } : {}) };
}

/** Comments and what only names other files. */
const withoutCode = /comment|^import|^future_import|^package|^use_declaration$|^mod_item$|^extern_crate|^preproc_include$/;

/** `codes` gets the code of each symbol, and as its last entry the code outside of them, when it is given. `source` is the file before `forParser`. */
export function extract(root: SyntaxNode, language: Language, codes: string[] = [], source?: string): RawFile {
	const text = source?.slice(root.startIndex, root.endIndex) ?? root.text;
	const out = new Collector();
	switch (language) {
		case 'python':
			pythonBlock(root, '', out);
			pythonImports(root, out);
			break;
		case 'javascript':
		case 'typescript':
		case 'tsx':
			scriptBlock(root, '', out);
			scriptImports(root, out);
			break;
		case 'cpp': cppBlock(root, '', false, out); break;
		case 'java': javaBlock(root, '', out); break;
		case 'go':
			goFile(root, out);
			goImports(root, out);
			break;
		case 'rust': rustBlock(root, '', false, out); break;
	}
	const calls = findCalls(root, language, out);
	const outside = codeOutside(root, text, out);
	codes.push(...codeOf(root, text, out), outside);
	const lines = text.split('\n');
	const isSummarized = out.symbols.length || children(root).some(child => !withoutCode.test(child.type));
	return {
		symbols: out.symbols.map((symbol, index) => ({ ...symbol, hash: hashOf(codes[index]), ...headOf(symbol, lines, root.startPosition.row + 1) })),
		...(Object.keys(out.imports).length ? { imports: { ...out.imports } } : {}),
		...(out.passesOn.length ? { passesOn: out.passesOn } : {}),
		...(out.namespaces.size ? { namespaces: [...out.namespaces] } : {}),
		...(isSummarized ? { hash: hashOf([...out.symbols.map(({ name, signature }) => `${name}${signature ?? ''}`), outside].join('\n')) } : {}),
		...(calls.length ? { calls } : {}),
		...(out.implemented.length ? { implemented: out.implemented } : {}),
	};
}
