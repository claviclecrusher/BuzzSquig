/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lineStart, RawFile, RawSymbol, SyntaxNode } from './symbolExtract';

// A file that is saved half-written has a syntax error, behind which the parser misses classes and functions whose code is
// still there. They stay as they were before, until the file is right again.

/** The old symbols that the parser did not find, and the new one for each of the others. */
function compare(before: readonly RawSymbol[], now: readonly RawSymbol[]): Map<RawSymbol, RawSymbol | undefined> {
	const left = new Set(now);
	const found = new Map<RawSymbol, RawSymbol | undefined>();
	// Of several with the same name, those with the same code belong together first.
	for (const isSame of [(a: RawSymbol, b: RawSymbol) => a.hash === b.hash, () => true]) {
		for (const old of before) {
			const same = found.get(old) ? undefined : [...left].find(symbol => symbol.name === old.name && isSame(old, symbol));
			if (same) {
				found.set(old, same);
				left.delete(same);
			}
		}
	}
	return found;
}

const headLine = ({ startLine, headOffset = 0 }: RawSymbol) => startLine + headOffset;
const contains = (outer: RawSymbol, inner: RawSymbol) => outer !== inner && outer.kind === 'class' && outer.startLine <= inner.startLine && inner.endLine <= outer.endLine && inner.name.startsWith(`${outer.name}.`);

/** `file` with the symbols of `before` that are missing only because of a syntax error: the line where each begins is still in `text`. */
export function withKept(file: RawFile, before: RawFile, root: SyntaxNode, text: string): RawFile {
	const old = [...before.symbols].sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
	const known = compare(old, file.symbols);
	if (old.every(symbol => known.has(symbol))) {
		return file;
	}
	const lines = text.split('\n').map(lineStart);
	for (const comment of root.descendantsOfType(['comment', 'line_comment', 'block_comment'])) {
		for (let row = comment!.startPosition.row + 1; row <= comment!.endPosition.row; row++) {
			lines[row] = '';
		}
	}

	/** The line, from 1, where each old symbol begins now. */
	const places = new Map<RawSymbol, number>();
	const taken = new Set<number>();
	for (const [symbol, now] of known) {
		places.set(symbol, headLine(now!));
		taken.add(headLine(now!));
	}
	// The classes first: they tell where to look for their methods.
	for (const isClass of [true, false]) {
		let last = 0;
		for (const symbol of old.filter(({ kind }) => (kind === 'class') === isClass)) {
			const around = old.filter(other => contains(other, symbol)).at(-1);
			const start = around ? places.get(around) : 0;
			if (!places.has(symbol) && symbol.head && start !== undefined) {
				const next = around ? Math.min(...old.filter(other => other.kind === 'class' && !contains(around, other)).map(other => places.get(other) ?? 0).filter(line => line > start)) : Infinity;
				const isHere = (line: number) => line > start && line < next && !taken.has(line) && lines[line - 1].startsWith(symbol.head!) && !/^[\w$]/.test(lines[line - 1].slice(symbol.head!.length));
				const candidates = lines.map((_, index) => index + 1).filter(isHere);
				const place = candidates.find(line => line > last) ?? candidates[0];
				if (place !== undefined) {
					places.set(symbol, place);
					taken.add(place);
				}
			}
			last = places.get(symbol) ?? last;
		}
	}

	const kept = new Map(old.filter(symbol => !known.has(symbol) && places.has(symbol)).map(symbol => [symbol, places.get(symbol)!]));
	if (!kept.size) {
		return file;
	}
	// What was a method can look like a function now.
	const keptLines = new Set(kept.values());
	const matched = new Set(known.values());
	const symbols = new Map<RawSymbol, RawSymbol>(file.symbols.filter(symbol => matched.has(symbol) || !keptLines.has(headLine(symbol))).map(symbol => [symbol, symbol]));
	for (const [symbol, place] of kept) {
		const startLine = Math.max(1, place - (symbol.headOffset ?? 0));
		const next = Math.min(...old.filter(other => !contains(symbol, other) && (places.get(other) ?? 0) > place).map(other => places.get(other)! - (other.headOffset ?? 0)));
		const endLine = Math.max(place, Math.min(startLine + symbol.endLine - symbol.startLine, next - 1, lines.length));
		symbols.set(symbol, { ...symbol, startLine, endLine, isKept: true });
	}
	// What comes before can seem to reach over what is kept.
	for (const [symbol, now] of known) {
		const next = Math.min(...[...kept].filter(([other, place]) => other.startLine > symbol.endLine && place > headLine(now!)).map(([other, place]) => place - (other.headOffset ?? 0)));
		if (next <= now!.endLine) {
			// Then its signature and its calls can be those of that code, too.
			symbols.set(now!, { ...now!, endLine: next - 1, signature: symbol.signature, calls: symbol.calls });
		}
	}
	// A class reaches at least as far as what is in it.
	for (const outer of [...old].reverse().filter(({ kind }) => kind === 'class')) {
		const key = known.get(outer) ?? outer;
		const now = symbols.get(key);
		if (now) {
			const inside = old.filter(other => contains(outer, other)).map(other => symbols.get(known.get(other) ?? other)?.endLine ?? 0);
			symbols.set(key, { ...now, endLine: Math.max(now.endLine, ...inside) });
		}
	}
	// The calls in code that is hidden look like calls outside of everything.
	return { ...file, calls: before.calls, symbols: [...symbols.values()].sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine) };
}
