/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Places the blocks of the diagram: connected blocks in layers from the top down or from the left to the right, separate groups next to each other, and
// blocks in blocks. Finds the ways of the lines between them.

import { groupByMap } from '../../../../base/common/collections.js';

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

/** Where the blocks are that a block calls. */
export type Direction = 'down' | 'right';

export const horizontalGap = 32;
export const verticalGap = 56;
/** Between layers next to each other: the numbers of the lines are in it. */
export const columnGap = 72;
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

/** Exchanges the axes. Everything here is made for `down`. */
const turnNode = ({ id, width, height }: ILayoutNode): ILayoutNode => ({ id, width: height, height: width });
const turnPlaced = (node: IPlacedNode): IPlacedNode => ({ ...turnNode(node), x: node.y, y: node.x });
const turnPoint = ([x, y]: Point): Point => [y, x];

/** `preferredSize` is the width, or with `right` the height. */
export function layoutBlocks(nodes: readonly ILayoutNode[], edges: readonly ILayoutEdge[], preferredSize: number, direction: Direction = 'down'): ILayout {
	if (direction === 'down') {
		return layoutDown(nodes, edges, preferredSize, 1.6, verticalGap);
	}
	const { nodes: placed, width, height } = layoutDown(nodes.map(turnNode), edges, preferredSize, 1 / 1.6, columnGap);
	return { nodes: new Map([...placed].map(([id, node]) => [id, turnPlaced(node)])), width: height, height: width };
}

function layoutDown(nodes: readonly ILayoutNode[], edges: readonly ILayoutEdge[], preferredWidth: number, shape: number, layerGap: number): ILayout {
	const byId = new Map(nodes.map(node => [node.id, node]));
	const down = new Map<string, string[]>(nodes.map(node => [node.id, []]));
	const up = new Map<string, string[]>(nodes.map(node => [node.id, []]));
	for (const { from, to } of edges) {
		if (from !== to && byId.has(from) && byId.has(to) && !down.get(from)!.includes(to)) {
			down.get(from)!.push(to);
			up.get(to)!.push(from);
		}
	}
	// The order of the lines depends on which file was read last. The places must not.
	const position = new Map(nodes.map((node, index) => [node.id, index]));
	for (const ids of [...down.values(), ...up.values()]) {
		ids.sort((a, b) => position.get(a)! - position.get(b)!);
	}

	const placed = new Map<string, IPlacedNode>();
	const groups = connectedGroups(nodes, down, up)
		.map(group => layoutGroup(group.sort((a, b) => position.get(a.id)! - position.get(b.id)!), down, up, layerGap));
	// Groups with connections first; what stands alone fills the rows after them.
	const ordered = [...groups.filter(group => group.boxes.length > 1), ...groups.filter(group => group.boxes.length === 1)];
	const area = ordered.reduce((sum, group) => sum + (group.width + groupGap) * (group.height + groupGap), 0);
	const limit = Math.max(preferredWidth, Math.sqrt(area * shape), ...ordered.map(group => group.width));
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

/** The space of an open block around the blocks in it. */
export const inset = { top: 40, side: 16, bottom: 16 };

/** The lines between the blocks in each open block, and with `undefined` between the outermost ones. A line between blocks in two open blocks connects those two for the layout around them. */
export function liftEdges(tops: readonly string[], childrenOf: (id: string) => readonly string[] | undefined, edges: readonly ILayoutEdge[]): Map<string | undefined, ILayoutEdge[]> {
	const parents = new Map<string, string>();
	const register = (ids: readonly string[]) => ids.forEach(id => {
		const children = childrenOf(id);
		children?.forEach(child => parents.set(child, id));
		register(children ?? []);
	});
	register(tops);
	const lifted = new Map<string | undefined, ILayoutEdge[]>();
	for (const { from, to } of edges) {
		const path = (id: string) => {
			const ids = [id];
			for (let parent = parents.get(id); parent !== undefined; parent = parents.get(parent)) {
				ids.push(parent);
			}
			return ids.reverse();
		};
		const [a, b] = [path(from), path(to)];
		const split = a.findIndex((id, index) => id !== b[index]);
		if (split >= 0 && split < b.length) {
			const around = split ? a[split - 1] : undefined;
			const known = lifted.get(around);
			const edge = { from: a[split], to: b[split] };
			if (known) {
				known.push(edge);
			} else {
				lifted.set(around, [edge]);
			}
		}
	}
	return lifted;
}

/** Places blocks that can have blocks in them. All positions count from the corner of the diagram. `edges` are between blocks at any depth. */
export function layoutNested(tops: readonly string[], childrenOf: (id: string) => readonly string[] | undefined, sizeOf: (id: string) => { width: number; height: number }, edges: readonly ILayoutEdge[], preferredSize: number, direction: Direction = 'down'): ILayout {
	const lifted = liftEdges(tops, childrenOf, edges);
	const inner = new Map<string, ILayout>();
	const arrange = (ids: readonly string[], around: string | undefined, size: number): ILayout => layoutBlocks(ids.map(id => {
		const children = childrenOf(id);
		const own = sizeOf(id);
		if (!children) {
			return { id, ...own };
		}
		const layout = arrange(children, id, 0);
		inner.set(id, layout);
		return { id, width: Math.max(own.width, layout.width + 2 * inset.side), height: inset.top + layout.height + inset.bottom };
	}), lifted.get(around) ?? [], size, direction);
	const outer = arrange(tops, undefined, preferredSize);
	const nodes = new Map<string, IPlacedNode>();
	const put = (layout: ILayout, x: number, y: number) => {
		for (const node of layout.nodes.values()) {
			nodes.set(node.id, { ...node, x: node.x + x, y: node.y + y });
			const children = inner.get(node.id);
			if (children) {
				put(children, node.x + x + inset.side, node.y + y + inset.top);
			}
		}
	};
	put(outer, 0, 0);
	return { nodes, width: outer.width, height: outer.height };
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

function layoutGroup(group: readonly ILayoutNode[], down: Map<string, string[]>, up: Map<string, string[]>, layerGap: number): { boxes: IBox[]; width: number; height: number } {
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
		y += Math.max(...row.map(box => box.height)) + layerGap;
	}
	const all = [...boxes.values()];
	const left = all.reduce((min, box) => Math.min(min, box.x - box.width / 2), Infinity);
	const right = all.reduce((max, box) => Math.max(max, box.x + box.width / 2), -Infinity);
	all.forEach(box => box.x -= left);
	return { boxes: all, width: right - left, height: y - layerGap };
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

// --- lines

export type Point = readonly [x: number, y: number];

export interface IRoute {
	readonly points: readonly Point[];
	/** Where the number or the name of the line goes, next to its end. */
	readonly label: Point;
}

type Side = 'top' | 'bottom' | 'left' | 'right';
const portGap = 26;

/** The ways of lines between blocks. The ends at one side of a block are spread over it, so that lines do not cover each other. */
export function routeLines(lines: readonly ILayoutEdge[], places: ReadonlyMap<string, IPlacedNode>, direction: Direction = 'down'): IRoute[] {
	if (direction === 'right') {
		return routeLines(lines, new Map([...places].map(([id, place]) => [id, turnPlaced(place)]))).map(({ points, label }) => ({ points: points.map(turnPoint), label: turnPoint(label) }));
	}
	interface IEnd { readonly place: IPlacedNode; readonly side: Side; readonly other: IPlacedNode; at: number }
	const sides = new Map<string, IEnd[]>();
	const end = (place: IPlacedNode, side: Side, other: IPlacedNode): IEnd => {
		const added: IEnd = { place, side, other, at: 0 };
		const key = `${place.id}\n${side}`;
		const known = sides.get(key);
		if (known) {
			known.push(added);
		} else {
			sides.set(key, [added]);
		}
		return added;
	};
	const ends = lines.map(line => {
		const from = places.get(line.from)!;
		const to = places.get(line.to)!;
		const [out, into]: [Side, Side] = to.y >= from.y + from.height ? ['bottom', 'top']
			: to.y + to.height <= from.y ? ['top', 'bottom']
				: to.x >= from.x + from.width ? ['right', 'left'] : ['left', 'right'];
		return [end(from, out, to), end(to, into, from)];
	});
	for (const group of sides.values()) {
		const { place, side } = group[0];
		const isWide = side === 'top' || side === 'bottom';
		const middle = (one: IPlacedNode) => isWide ? one.x + one.width / 2 : one.y + one.height / 2;
		group.sort((a, b) => middle(a.other) - middle(b.other));
		const gap = Math.min(portGap, (isWide ? place.width : place.height) / (group.length + 1));
		group.forEach((one, index) => one.at = middle(place) + (index - (group.length - 1) / 2) * gap);
	}
	const rows = groupByMap([...places.values()], place => place.y);
	/** Where the lowest block next to `place` ends, above `limit`. */
	const endOfRow = (place: IPlacedNode, limit: number) => rows.get(place.y)!.reduce((end, { y, height }) => y + height <= limit ? Math.max(end, y + height) : end, place.y + place.height);
	return ends.map(([from, to], index): IRoute => {
		const point = ({ place, side, at }: IEnd): Point => side === 'top' ? [at, place.y] : side === 'bottom' ? [at, place.y + place.height] : side === 'left' ? [place.x, at] : [place.x + place.width, at];
		const start = point(from);
		const stop = point(to);
		// Lines that turn at the same height would look like one.
		const shift = (index % 5 - 2) * 4;
		if (to.side === 'top' || to.side === 'bottom') {
			const sign = to.side === 'top' ? 1 : -1;
			// It turns between the rows, also when a block next to its own is higher.
			const [first, last] = sign > 0 ? [endOfRow(from.place, to.place.y), stop[1]] : [start[1], endOfRow(to.place, from.place.y)];
			const space = Math.abs(last - first);
			const turn = space <= verticalGap * 1.5 ? (first + last) / 2 + (space > 50 ? shift : 0) : first + sign * (verticalGap / 3) + shift;
			return {
				points: Math.abs(start[0] - stop[0]) < 2 ? [start, [start[0], stop[1]]] : [start, [start[0], turn], [stop[0], turn], stop],
				label: [stop[0], stop[1] - sign * 18],
			};
		}
		const turn = (start[0] + stop[0]) / 2;
		return {
			points: Math.abs(start[1] - stop[1]) < 2 ? [start, [stop[0], start[1]]] : [start, [turn, start[1]], [turn, stop[1]], stop],
			label: [stop[0] + (to.side === 'left' ? -18 : 18), stop[1]],
		};
	});
}

/** The way from a row of a block to one of another, or of the same, along the sides of the blocks and between their layers. */
export function routeRows(from: IPlacedNode, fromY: number, to: IPlacedNode, toY: number, index: number): Point[] {
	const gap = 12 + index % 4 * 4;
	const start = from.y + fromY;
	const stop = to.y + toY;
	const isRight = to.x >= from.x + from.width;
	const isLeft = to.x + to.width <= from.x;
	// Out at the side where the other block is, and into the side that is towards this one.
	const outSide = isRight || !isLeft && to.x + to.width / 2 >= from.x + from.width / 2 ? 1 : -1;
	const inSide = isRight ? -1 : isLeft ? 1 : outSide;
	const out = outSide > 0 ? from.x + from.width : from.x;
	const into = inSide > 0 ? to.x + to.width : to.x;
	const between = to.y > from.y + from.height ? to.y - gap : to.y + to.height < from.y ? to.y + to.height + gap : undefined;
	return between === undefined ? [[out, start], [into + inSide * gap, start], [into + inSide * gap, stop], [into, stop]]
		: [[out, start], [out + outSide * gap, start], [out + outSide * gap, between], [into + inSide * gap, between], [into + inSide * gap, stop], [into, stop]];
}

/** The same for blocks that are placed to the right. Columns in between are crossed where none of `obstacles` is, if there is such a place. */
export function routeAcross(from: IPlacedNode, fromY: number, to: IPlacedNode, toY: number, index: number, obstacles: readonly IPlacedNode[]): Point[] {
	const gap = 14 + index % 4 * 5;
	const [start, stop] = [from.y + fromY, to.y + toY];
	const isRight = to.x >= from.x + from.width;
	const isLeft = to.x + to.width <= from.x;
	if (!isRight && !isLeft) {
		// In the same column: around its side.
		const side = Math.max(from.x + from.width, to.x + to.width) + gap;
		return [[from.x + from.width, start], [side, start], [side, stop], [to.x + to.width, stop]];
	}
	const [out, into] = isRight ? [from.x + from.width, to.x] : [from.x, to.x + to.width];
	const sign = isRight ? 1 : -1;
	const [a, b] = [out + sign * gap, into - sign * gap];
	const [left, right] = [Math.min(a, b), Math.max(a, b)];
	const between = obstacles.filter(box => box !== from && box !== to && box.x < right && box.x + box.width > left);
	const isFree = (y: number) => !between.some(box => box.y - 4 < y && y < box.y + box.height + 4);
	const away = 8 + index % 4 * 4;
	const cost = (y: number) => Math.abs(y - start) + Math.abs(y - stop);
	const across = [stop, start, ...between.flatMap(box => [box.y - away, box.y + box.height + away])].filter(isFree).sort((x, y) => cost(x) - cost(y))[0] ?? stop;
	const points: Point[] = [[out, start], [a, start], [a, across], [b, across], [b, stop], [into, stop]];
	return points.filter((point, at) => !at || point[0] !== points[at - 1][0] || point[1] !== points[at - 1][1]);
}
