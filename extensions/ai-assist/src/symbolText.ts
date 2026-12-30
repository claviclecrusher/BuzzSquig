/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { MapSymbol, Relation } from './symbolModel';

// The symbol map as Markdown: whole for a folder, short for a large project, and the answer to a look-up.

type Files = ReadonlyMap<string /* path */, readonly MapSymbol[]>;

/** More classes than this in one diagram cannot be read. */
const maxDiagramClasses = 40;
/** The first line of every file that is written; what does not start with it is not touched. */
export const generatedMark = '<!-- Written by AI Assist from the source code. Changes here are overwritten. -->';

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const fileOf = (id: string) => id.slice(0, id.indexOf('#'));
const nameOf = (id: string) => id.slice(id.indexOf('#') + 1).replace(/~\d+$/, '');
const count = (number: number, one: string, many: string) => `${number} ${number === 1 ? one : many}`;

function relationText(relation: Relation, path: string): string {
	const elsewhere = relation.target && fileOf(relation.target) !== path ? ` (${fileOf(relation.target)})` : '';
	return `${relation.name}${elsewhere}`;
}

function lines({ startLine, endLine }: MapSymbol): string {
	return startLine === endLine ? `:${startLine}` : `:${startLine}-${endLine}`;
}

const summaryText = ({ summary }: MapSymbol) => summary ? ` — ${summary}` : '';

function symbolLine(symbol: MapSymbol, path: string): string {
	const { kind, name, signature = '', bases, has } = symbol;
	const held = [...new Map((has ?? []).filter(entry => entry.target).map(entry => [`${entry.attribute} ${entry.target}`, `${entry.attribute}: ${relationText(entry, path)}`])).values()];
	return [
		kind === 'method' && symbol.parent && fileOf(symbol.parent) === path ? '  - ' : '- ',
		kind === 'class' ? `class **${name}**` : `\`${kind === 'method' && symbol.parent && fileOf(symbol.parent) === path ? name.slice(name.lastIndexOf('.') + 1) : name}${signature}\``,
		bases?.length ? ` extends ${bases.map(base => relationText(base, path)).join(', ')}` : '',
		held.length ? `, has ${held.join(', ')}` : '',
		` ${lines(symbol)}`,
		summaryText(symbol),
	].join('');
}

/** The files with their symbols, without diagrams. */
export function listText(files: Files): string {
	return [...files].filter(([, symbols]) => symbols.length).sort(([a], [b]) => a < b ? -1 : 1)
		.map(([path, symbols]) => `### ${path}\n${symbols.map(symbol => symbolLine(symbol, path)).join('\n')}`).join('\n\n');
}

/** A Mermaid class diagram of the classes of `files` and those they relate to, or undefined when none relates to another. */
function diagram(files: Files): string | undefined | 'large' {
	const nodes = new Map<string /* class id */, string>();
	const node = (id: string) => {
		const known = nodes.get(id) ?? `c${nodes.size}`;
		nodes.set(id, known);
		return known;
	};
	const edges = new Set<string>();
	for (const symbols of files.values()) {
		for (const { id, kind, bases, has } of symbols) {
			if (kind !== 'class') {
				continue;
			}
			for (const { target } of bases ?? []) {
				if (target) {
					edges.add(`${node(target)} <|-- ${node(id)}`);
				}
			}
			const held = new Map<string, string[]>();
			for (const { target, attribute } of has ?? []) {
				if (target) {
					held.set(target, [...held.get(target) ?? [], attribute]);
				}
			}
			for (const [target, attributes] of held) {
				const shown = [...new Set(attributes)].map(attribute => attribute.replace(/\W/g, ''));
				edges.add(`${node(id)} *-- ${node(target)} : ${shown.slice(0, 3).join(', ')}${shown.length > 3 ? ', …' : ''}`);
			}
		}
	}
	if (!edges.size) {
		return undefined;
	}
	if (nodes.size > maxDiagramClasses) {
		return 'large';
	}
	return ['```mermaid', 'classDiagram', ...[...nodes].map(([id, name]) => `  class ${name}["${nameOf(id)}"]`), ...[...edges].map(edge => `  ${edge}`), '```'].join('\n');
}

function diagrams(files: Files): string[] {
	const whole = diagram(files);
	if (whole === undefined) {
		return [];
	}
	if (whole !== 'large') {
		return ['## Class diagram', whole];
	}
	const parts = [`## Class diagrams\n\nOne for each file: the folder has more than ${maxDiagramClasses} related classes.`];
	for (const [path, symbols] of files) {
		const part = diagram(new Map([[path, symbols]]));
		if (part) {
			parts.push(`### ${path}`, part === 'large' ? `More than ${maxDiagramClasses} related classes: see the list below.` : part);
		}
	}
	return parts;
}

function folders(files: Files): Map<string, Map<string, readonly MapSymbol[]>> {
	const result = new Map<string, Map<string, readonly MapSymbol[]>>();
	for (const [path, symbols] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) {
		if (symbols.length) {
			const folder = result.get(folderOf(path)) ?? new Map<string, readonly MapSymbol[]>();
			result.set(folderOf(path), folder);
			folder.set(path, symbols);
		}
	}
	return new Map([...result].sort(([a], [b]) => a < b ? -1 : 1));
}

/** The name of the map file of a folder. `_` keeps the two special ones apart from folders. */
const mapFile = (folder: string) => folder ? `${folder}.md` : '_root.md';

/** Texts that were made before, with what they were made from. */
export type Made = Map<string /* folder */, { readonly from: readonly (readonly MapSymbol[])[]; readonly paths: string; readonly text: string }>;

/** The files of `.nazar/symbols`, by path in it. What is in `made` and did not change is taken from there. */
export function mapFiles(files: Files, made: Made = new Map()): Map<string, string> {
	const result = new Map<string, string>();
	const overview: string[] = [];
	for (const [folder, own] of folders(files)) {
		const from = [...own.values()];
		const paths = [...own.keys()].join('\n');
		let entry = made.get(folder);
		if (!entry || entry.paths !== paths || entry.from.some((symbols, index) => symbols !== from[index])) {
			const text = [
				generatedMark, `# ${folder || 'Top folder'}`,
				'`extends`: base classes and interfaces. `has`: classes of this project held in fields. Numbers are lines.',
				...diagrams(own), '## Symbols', listText(own), '',
			].join('\n\n');
			entry = { from, paths, text };
			made.set(folder, entry);
		}
		result.set(mapFile(folder), entry.text);
		const link = mapFile(folder).split('/').map(encodeURIComponent).join('/');
		overview.push(`- [${folder || 'Top folder'}](${link}): ${summary(own)}`);
	}
	if (result.size) {
		result.set('_overview.md', [generatedMark, '# Symbol map', 'Classes and functions of this project, one file for each folder. A name can be matched to the wrong class or to none when the code makes classes while it runs.', overview.join('\n'), ''].join('\n\n'));
	}
	return result;
}

function summary(files: Files, maxClasses = Infinity): string {
	const symbols = [...files.values()].flat();
	const classes = symbols.filter(symbol => symbol.kind === 'class').map(symbol => symbol.name);
	const functions = symbols.filter(symbol => symbol.kind === 'function').length;
	const shown = classes.slice(0, maxClasses);
	return [
		count(files.size, 'file', 'files'),
		...(functions ? [count(functions, 'function', 'functions')] : []),
		...(classes.length ? [`${count(classes.length, 'class', 'classes')}${shown.length ? ` (${shown.join(', ')}${shown.length < classes.length ? ', …' : ''})` : ''}`] : []),
	].join(', ');
}

/** The project by folders in at most `maxLength` characters: fewer class names, then only the upper folders, when it is large. */
function overviewText(files: Files, maxLength: number): string {
	const all = folders(files);
	const render = (groups: Map<string, Files>, maxClasses: number) => [...groups].map(([folder, own]) => `- ${folder || '(top folder)'}: ${summary(own, maxClasses)}`).join('\n');
	for (const maxClasses of [Infinity, 10, 3, 0]) {
		const text = render(all, maxClasses);
		if (text.length <= maxLength) {
			return text;
		}
	}
	for (let depth = 6; depth > 0; depth--) {
		const groups = new Map<string, Map<string, readonly MapSymbol[]>>();
		for (const [folder, own] of all) {
			const upper = folder.split('/').slice(0, depth).join('/');
			groups.set(upper, new Map([...groups.get(upper) ?? [], ...own]));
		}
		const short = render(groups, 0);
		const below = new Map<string, Set<string>>();
		for (const folder of all.keys()) {
			const parts = folder.split('/');
			if (parts.length > depth) {
				const upper = parts.slice(0, depth).join('/');
				below.set(upper, (below.get(upper) ?? new Set()).add(parts[depth]));
			}
		}
		const long = [...groups].map(([folder, own]) => `${render(new Map([[folder, own]]), 0)}${below.has(folder) ? `; in ${[...below.get(folder)!].map(name => `${name}/`).join(' ')}` : ''}`).join('\n');
		const text = [long, short].find(text => text.length <= maxLength);
		if (text !== undefined) {
			return `(Only the upper folders; each line counts what is in the folders below it, too.)\n${text}`;
		}
	}
	return '(Too many folders to list.)';
}

/** What goes along with a message: the whole map when it is short, else an overview. */
export function promptText(files: Files, maxLength: number): string | undefined {
	let whole = listText(files);
	if (!whole) {
		return undefined;
	}
	if (whole.length > maxLength) {
		// Rather all names without the summaries than only the folders.
		whole = listText(new Map([...files].map(([path, symbols]) => [path, symbols.map(symbol => ({ ...symbol, summary: undefined }))])));
	}
	return whole.length <= maxLength
		? `<symbol_map>\nThe classes and functions of the workspace as of this message, with their lines.\n\n${whole}\n</symbol_map>`
		: `<symbol_map>\nThe folders of the workspace with source code as of this message. The whole map is too long for this place: find_symbols looks things up in it.\n\n${overviewText(files, maxLength)}\n</symbol_map>`;
}

/** The symbols whose name, or else whose summary, contains `query`, those of `path` (a file or folder) only when it is given, with the classes that relate to a class found by its full name. */
export function findText(files: Files, query: string, path: string | undefined, maxLength: number): string {
	const wanted = query.toLowerCase();
	const within = path?.replace(/^\.?\/+|\/+$/g, '');
	const rank = (name: string) => {
		const own = name.toLowerCase();
		const last = own.slice(own.lastIndexOf('.') + 1);
		return own === wanted || last === wanted ? 0 : last.startsWith(wanted) ? 1 : own.includes(wanted) ? 2 : 3;
	};
	const found: { rank: number; path: string; symbol: MapSymbol }[] = [];
	for (const [file, symbols] of files) {
		if (within && within !== '.' && file !== within && !file.startsWith(`${within}/`)) {
			continue;
		}
		for (const symbol of symbols) {
			const inName = wanted ? rank(symbol.name) : 0;
			const own = inName === 3 && !symbol.summary?.toLowerCase().includes(wanted) ? 4 : inName;
			if (own < 4) {
				found.push({ rank: own, path: file, symbol });
			}
		}
	}
	if (!found.length) {
		return 'No symbol matches. The map has classes, their methods and top-level functions; use search for other text.';
	}
	// Those of a file stay in their order.
	found.sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const parts: string[] = [];
	let length = 0;
	let shown = 0;
	for (const { rank, path, symbol } of found) {
		const text = [`${path}${lines(symbol)} ${symbolLine({ ...symbol, parent: undefined, summary: undefined }, path).replace(/^- /, '').replace(/ :[\d-]+$/, '')}${summaryText(symbol)}`,
			...(wanted && rank === 0 && symbol.kind === 'class' ? relatedTo(files, symbol.id) : [])].join('\n');
		length += text.length + 1;
		if (parts.length && length > maxLength) {
			break;
		}
		parts.push(text);
		shown++;
	}
	return parts.join('\n') + (shown < found.length ? `\n(${shown} of ${found.length} shown. Narrow the query or the path to see others.)` : '');
}

function relatedTo(files: Files, id: string): string[] {
	const maxNames = 30;
	const extended: string[] = [];
	const held: string[] = [];
	for (const symbols of files.values()) {
		for (const symbol of symbols) {
			if (symbol.bases?.some(base => base.target === id)) {
				extended.push(`${symbol.name} (${fileOf(symbol.id)}:${symbol.startLine})`);
			}
			if (symbol.has?.some(entry => entry.target === id)) {
				held.push(`${symbol.name} (${fileOf(symbol.id)}:${symbol.startLine})`);
			}
		}
	}
	const list = (label: string, names: string[]) => names.length ? [`  ${label}: ${names.slice(0, maxNames).join(', ')}${names.length > maxNames ? ` and ${names.length - maxNames} more` : ''}`] : [];
	return [...list('extended by', extended), ...list('held by', held)];
}
