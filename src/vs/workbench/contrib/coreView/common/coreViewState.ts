/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CoreGraph } from './symbolMap.js';

// Which blocks of the diagram are open.

/** A class that is shown while the classes between it and the next shown one above are not. */
export interface IElision {
	readonly from: string;
	readonly to: string;
	/** What is left out, from the top. */
	readonly hidden: readonly string[];
}

/** How many classes the first step shows. Each further step shows three times as many. */
const firstStep = 5;
const stepFactor = 3;

/** The numbers of blocks that the steps from the most folded to the fully open state show. */
export function stepsOf(count: number): number[] {
	const steps: number[] = [];
	for (let step = firstStep; step < count; step *= stepFactor) {
		steps.push(step);
	}
	return [...steps, count];
}

/** The blocks of `file` and those next to them. Without any, the most important ones. */
export function around(graph: CoreGraph, file: string | undefined): Set<string> {
	const own = file ? graph.inFile(file) : [];
	if (!own.length) {
		return new Set(graph.ranked.slice(0, firstStep));
	}
	const open = new Set<string>();
	for (const { id } of own) {
		open.add(id);
		graph.above(id).forEach(edge => open.add(edge.from));
		graph.below(id).forEach(edge => open.add(edge.to));
	}
	return open;
}

/** The next step with more blocks than `open`. What was open stays open. */
export function openMore(graph: CoreGraph, open: ReadonlySet<string>): Set<string> {
	const count = stepsOf(graph.nodes.size).find(step => step > open.size) ?? graph.nodes.size;
	return new Set([...open, ...graph.ranked.slice(0, count)]);
}

/** The next step with fewer blocks than `open`: only the most important ones stay. */
export function openLess(graph: CoreGraph, open: ReadonlySet<string>): Set<string> {
	const steps = stepsOf(graph.nodes.size);
	const count = steps.findLast(step => step < open.size) ?? steps[0];
	return new Set(graph.ranked.slice(0, count));
}

/** Closes what is below `id`, except what a block that stays open leads to as well. */
export function closeBelow(graph: CoreGraph, open: ReadonlySet<string>, id: string): Set<string> {
	const closing = graph.descendants(id);
	const keep = [...closing].filter(other => open.has(other) && graph.above(other).some(({ from }) => from !== id && open.has(from) && !closing.has(from)));
	while (keep.length) {
		const kept = keep.pop()!;
		if (closing.delete(kept)) {
			keep.push(...graph.below(kept).map(edge => edge.to).filter(to => closing.has(to) && open.has(to)));
		}
	}
	return new Set([...open].filter(other => !closing.has(other)));
}

/**
 * For each shown block without a shown one directly above it: the shortest way up to a shown block.
 * A way goes only through blocks that are not shown.
 */
export function elisions(graph: CoreGraph, shown: ReadonlySet<string>): IElision[] {
	const result: IElision[] = [];
	for (const id of shown) {
		if (graph.above(id).some(({ from }) => shown.has(from) && from !== id)) {
			continue;
		}
		const below = new Map<string, string>();
		let level = [id];
		let top: string | undefined;
		while (level.length && !top) {
			const next: string[] = [];
			for (const lower of level) {
				for (const { from } of graph.above(lower)) {
					if (from === id || below.has(from)) {
						continue;
					}
					below.set(from, lower);
					if (shown.has(from)) {
						top ??= from;
					} else {
						next.push(from);
					}
				}
			}
			level = next;
		}
		if (top) {
			const hidden: string[] = [];
			for (let step = below.get(top)!; step !== id; step = below.get(step)!) {
				hidden.push(step);
			}
			result.push({ from: top, to: id, hidden });
		}
	}
	return result;
}
