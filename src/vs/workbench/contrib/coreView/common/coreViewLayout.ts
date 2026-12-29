/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Places the blocks of the diagram: connected blocks in layers from the top down, separate groups next to each other.

export interface ILayoutNode {
	readonly id: string;
	readonly width: number;
	readonly height: number;
}

export interface ILayoutEdge {
	readonly from: string;
	readonly to: string;
}

export interface IPlacedNode extends ILayoutNode {
	readonly x: number;
	readonly y: number;
}

export interface ILayout {
	readonly nodes: ReadonlyMap<string, IPlacedNode>;
	readonly width: number;
	readonly height: number;
}

export const horizontalGap = 32;
export const verticalGap = 56;
const groupGap = 48;
/** A layer wider than this goes on in a further row. */
const maxRowWidth = 3200;
const sweeps = 6;

interface IBox {
	readonly id: string;
	readonly width: number;
	readonly height: number;
	/** The centre. */
	x: number;
	y: number;
}

export function layoutBlocks(nodes: readonly ILayoutNode[], edges: readonly ILayoutEdge[], preferredWidth: number): ILayout {
	const byId = new Map(nodes.map(node => [node.id, node]));
	const down = new Map<string, string[]>(nodes.map(node => [node.id, []]));
	const up = new Map<string, string[]>(nodes.map(node => [node.id, []]));
	for (const { from, to } of edges) {
		if (from !== to && byId.has(from) && byId.has(to) && !down.get(from)!.includes(to)) {
			down.get(from)!.push(to);
			up.get(to)!.push(from);
		}
	}

	const placed = new Map<string, IPlacedNode>();
	const groups = connectedGroups(nodes, down, up).map(group => layoutGroup(group, down, up));
	// Groups with connections first; what stands alone fills the rows after them.
	const ordered = [...groups.filter(group => group.boxes.length > 1), ...groups.filter(group => group.boxes.length === 1)];
	const area = ordered.reduce((sum, group) => sum + (group.width + groupGap) * (group.height + groupGap), 0);
	const limit = Math.max(preferredWidth, Math.sqrt(area * 1.6), ...ordered.map(group => group.width));
	let x = 0;
	let y = 0;
	let rowHeight = 0;
	let width = 0;
	for (const group of ordered) {
		if (x > 0 && x + group.width > limit) {
			x = 0;
			y += rowHeight + groupGap;
			rowHeight = 0;
		}
		for (const box of group.boxes) {
			placed.set(box.id, { ...byId.get(box.id)!, x: Math.round(x + box.x - box.width / 2), y: Math.round(y + box.y) });
		}
		x += group.width + groupGap;
		width = Math.max(width, x - groupGap);
		rowHeight = Math.max(rowHeight, group.height);
	}
	return { nodes: placed, width, height: y + rowHeight };
}

function connectedGroups(nodes: readonly ILayoutNode[], down: Map<string, string[]>, up: Map<string, string[]>): ILayoutNode[][] {
	const byId = new Map(nodes.map(node => [node.id, node]));
	const seen = new Set<string>();
	const groups: ILayoutNode[][] = [];
	for (const { id } of nodes) {
		if (seen.has(id)) {
			continue;
		}
		seen.add(id);
		const group: ILayoutNode[] = [];
		const open = [id];
		while (open.length) {
			const current = open.pop()!;
			group.push(byId.get(current)!);
			for (const other of [...down.get(current)!, ...up.get(current)!]) {
				if (!seen.has(other)) {
					seen.add(other);
					open.push(other);
				}
			}
		}
		groups.push(group);
	}
	return groups;
}

/** The layer of each block: one below the lowest block above it. Lines that would close a circle do not count. */
function layersOf(group: readonly ILayoutNode[], down: Map<string, string[]>, up: Map<string, string[]>): Map<string, number> {
	const order: string[] = [];
	const state = new Map<string, 'open' | 'done'>();
	const backward = new Set<string>();
	const roots = [...group].sort((a, b) => up.get(a.id)!.length - up.get(b.id)!.length);
	for (const root of roots) {
		if (state.has(root.id)) {
			continue;
		}
		state.set(root.id, 'open');
		const stack = [{ id: root.id, next: 0 }];
		while (stack.length) {
			const top = stack[stack.length - 1];
			const child = down.get(top.id)![top.next++];
			if (child === undefined) {
				state.set(top.id, 'done');
				order.push(top.id);
				stack.pop();
			} else if (!state.has(child)) {
				state.set(child, 'open');
				stack.push({ id: child, next: 0 });
			} else if (state.get(child) === 'open') {
				backward.add(`${top.id}\n${child}`);
			}
		}
	}
	const layers = new Map<string, number>();
	for (const id of order.reverse()) {
		const layer = layers.get(id) ?? 0;
		layers.set(id, layer);
		for (const child of down.get(id)!) {
			if (!backward.has(`${id}\n${child}`)) {
				layers.set(child, Math.max(layers.get(child) ?? 0, layer + 1));
			}
		}
	}
	return layers;
}

function layoutGroup(group: readonly ILayoutNode[], down: Map<string, string[]>, up: Map<string, string[]>): { boxes: IBox[]; width: number; height: number } {
	const layerOf = layersOf(group, down, up);
	const layers: IBox[][] = [];
	for (const node of group) {
		(layers[layerOf.get(node.id)!] ??= []).push({ ...node, x: 0, y: 0 });
	}
	const boxes = new Map(layers.flat().map(box => [box.id, box]));
	const neighbours = (id: string, side: Map<string, string[]>) => side.get(id)!.map(other => boxes.get(other)!);

	// Order within the layers: each block near the middle of what it is connected to.
	layers.forEach(spread);
	for (let sweep = 0; sweep < sweeps; sweep++) {
		const goesDown = sweep % 2 === 0;
		for (const layer of goesDown ? layers : [...layers].reverse()) {
			const wanted = new Map(layer.map(box => [box, mean(neighbours(box.id, goesDown ? up : down)) ?? box.x]));
			layer.sort((a, b) => wanted.get(a)! - wanted.get(b)!);
			spread(layer);
		}
	}

	const rows = layers.flatMap(splitIntoRows);
	for (let sweep = 0; sweep < sweeps; sweep++) {
		for (const row of sweep % 2 === 0 ? rows : [...rows].reverse()) {
			place(row, row.map(box => mean([...neighbours(box.id, up), ...neighbours(box.id, down)]) ?? box.x));
		}
	}

	let y = 0;
	for (const row of rows) {
		row.forEach(box => box.y = y);
		y += Math.max(...row.map(box => box.height)) + verticalGap;
	}
	const all = [...boxes.values()];
	const left = all.reduce((min, box) => Math.min(min, box.x - box.width / 2), Infinity);
	const right = all.reduce((max, box) => Math.max(max, box.x + box.width / 2), -Infinity);
	all.forEach(box => box.x -= left);
	return { boxes: all, width: right - left, height: y - verticalGap };
}

function mean(boxes: readonly IBox[]): number | undefined {
	return boxes.length ? boxes.reduce((sum, box) => sum + box.x, 0) / boxes.length : undefined;
}

/** Puts the blocks of a layer next to each other, around 0. */
function spread(layer: readonly IBox[]): void {
	const total = layer.reduce((sum, box) => sum + box.width + horizontalGap, -horizontalGap);
	let x = -total / 2;
	for (const box of layer) {
		box.x = x + box.width / 2;
		x += box.width + horizontalGap;
	}
}

function splitIntoRows(layer: readonly IBox[]): IBox[][] {
	const rows: IBox[][] = [];
	let width = Infinity;
	for (const box of layer) {
		if (width + box.width > maxRowWidth) {
			rows.push([]);
			width = 0;
		}
		rows[rows.length - 1].push(box);
		width += box.width + horizontalGap;
	}
	if (rows.length > 1) {
		rows.forEach(spread);
	}
	return rows;
}

/** Moves each block as near as possible to where it should be, without changing the order or letting blocks overlap. */
function place(row: readonly IBox[], wanted: readonly number[]): void {
	// Without the space the blocks need, this is a regression to a sequence that never falls.
	const offsets: number[] = [];
	let offset = 0;
	row.forEach((box, index) => {
		if (index) {
			offset += (row[index - 1].width + box.width) / 2 + horizontalGap;
		}
		offsets.push(offset);
	});
	const pools: { sum: number; count: number }[] = [];
	wanted.forEach((x, index) => {
		let pool = { sum: x - offsets[index], count: 1 };
		while (pools.length && pools[pools.length - 1].sum / pools[pools.length - 1].count > pool.sum / pool.count) {
			const before = pools.pop()!;
			pool = { sum: before.sum + pool.sum, count: before.count + pool.count };
		}
		pools.push(pool);
	});
	let index = 0;
	for (const { sum, count } of pools) {
		for (let i = 0; i < count; i++, index++) {
			row[index].x = sum / count + offsets[index];
		}
	}
}
