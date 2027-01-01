/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Places the blocks of the diagram so that they fill the window: in the order of the calls, each where little space
// stays empty, so that a call mostly goes to the right or down. Blocks stay where they were as far as that is possible.

import { horizontalGap, ILayout, ILayoutEdge, ILayoutNode, IPlacedNode, IRoute, layoutBlocks, liftEdges } from './coreViewLayout.js';

/** Between the blocks. The lines go here. */
export const flowGap = { x: 56, y: 44 };
/** Blocks in layers have less between them. */
const leastGap = horizontalGap;
/** The space of an open block around the blocks in it, with room for a few lines. */
export const flowInset = { top: 48, side: 28, bottom: 28 };
/** How wide open blocks may be compared to their height. */
const innerShapes = [0.5, 0.8, 1.2, 1.8, 2.7];
/** How many widths are tried for a block, and for one with so many blocks in it that this takes long. */
const widths = 24;
const widthsOfMany = 4;
const many = 150;
/** So many ways to arrange an open block are tried in the one around it. */
const maxShapes = 10;
/** Blocks stay in their places until the diagram is this many times as long as it has to be. */
const tolerance = 1.5;
/** What it is worth that a block does not move, in length of the diagram. */
const stayWeight = 0.5;

/** The space to fill. What does not fit into it goes on below. */
export interface IFlowWindow {
	readonly width: number;
	readonly height: number;
}

/** A way to arrange blocks. */
interface IShape {
	readonly width: number;
	readonly height: number;
	readonly nodes: readonly IPlacedNode[];
	/** The arrangements in the open ones of these. */
	readonly inner: ReadonlyMap<string, IShape>;
	/** In layers, with everything in it: calls go only to the right. */
	readonly isLayered: boolean;
	/** How many calls go to the left and up. */
	readonly backward: number;
}

/** What was found for each open block the last time, or for the whole diagram. It is taken again while nothing in the block is different. */
export class FlowCache {
	readonly shapes = new Map<string | undefined, { readonly key: string; readonly version: number; readonly shapes: readonly IShape[] }>();
	readonly routes = new Map<string | undefined, { readonly key: string; readonly x: number; readonly y: number; readonly routes: readonly IRoute[] }>();

	clear(): void {
		this.shapes.clear();
		this.routes.clear();
	}
}

/** Places blocks that can have blocks in them, like `layoutNested`. Those that are in `before` stay in their places if there is not too much empty space then. */
export function layoutFlow(tops: readonly string[], childrenOf: (id: string) => readonly string[] | undefined, sizeOf: (id: string) => { width: number; height: number }, edges: readonly ILayoutEdge[], window: IFlowWindow, before?: ReadonlyMap<string, IPlacedNode>, cache?: FlowCache): ILayout {
	const edgesIn = liftEdges(tops, childrenOf, edges);

	const nodesWith = (ids: readonly string[], inner: ReadonlyMap<string, IShape>): ILayoutNode[] => ids.map(id => {
		const shape = inner.get(id);
		const own = sizeOf(id);
		return shape ? { id, width: Math.max(own.width, shape.width + 2 * flowInset.side), height: shape.height + flowInset.top + flowInset.bottom } : { id, ...own };
	});
	const known = new Map<string | undefined, readonly IShape[]>();
	/** `space` is the width inside of `around`. */
	const shapesOf = (ids: readonly string[], around: string | undefined, space: number): readonly IShape[] => {
		let shapes = known.get(around);
		if (!shapes) {
			known.set(around, shapes = findShapes(ids, around, space));
		}
		return shapes;
	};
	const findShapes = (ids: readonly string[], around: string | undefined, space: number): readonly IShape[] => {
		const innerSpace = space - 2 * flowInset.side;
		const lines = edgesIn.get(around) ?? [];
		const open = new Map<string, readonly IShape[]>();
		for (const id of ids) {
			const children = childrenOf(id);
			if (children?.length) {
				open.set(id, shapesOf(children, id, innerSpace));
			}
		}
		const last = cache?.shapes.get(around);
		const key = cache ? JSON.stringify([space, ids.map(id => [id, sizeOf(id).width, sizeOf(id).height, open.has(id) ? cache.shapes.get(id)!.version : 0]), lines.map(({ from, to }) => [from, to])]) : '';
		if (last?.key === key) {
			return last.shapes;
		}
		const layeredInner = new Map([...open].map(([id, shapes]) => [id, shapes.find(shape => shape.isLayered)!]));
		const layered = layoutBlocks(nodesWith(ids, layeredInner), lines, 0, 'right');
		const found: IShape[] = [{ width: layered.width, height: layered.height, nodes: [...layered.nodes.values()], inner: layeredInner, isLayered: true, backward: 0 }];

		const callers = new Map<string, string[]>();
		const linked = new Set<string>();
		for (const { from, to } of lines) {
			callers.set(to, [...callers.get(to) ?? [], from]);
			linked.add(from).add(to);
		}
		for (const ratio of open.size ? innerShapes : [1]) {
			const inner = new Map([...open].map(([id, shapes]) => [id, nearest(shapes, ratio, innerSpace)]));
			const nodes = nodesWith(ids, inner);
			const order = open.size ? layoutBlocks(nodes, lines, 0, 'right').nodes : layered.nodes;
			// What calls comes before what is called. Blocks without calls fill the space after them.
			nodes.sort((a, b) => Number(linked.has(b.id)) - Number(linked.has(a.id)) || order.get(a.id)!.x - order.get(b.id)!.x || order.get(a.id)!.y - order.get(b.id)!.y);
			const least = Math.max(...nodes.map(node => node.width));
			const most = nodes.reduce((sum, node) => sum + node.width + flowGap.x, -flowGap.x);
			const steps = nodes.length > many ? widthsOfMany : widths;
			const tried = new Set(Array.from({ length: steps }, (_, index) => Math.round(least * Math.pow(most / least, index / (steps - 1)))));
			if (space > least && space < most) {
				tried.add(Math.floor(space));
			}
			for (const width of tried) {
				found.push({ ...fill(nodes, callers, width), inner, isLayered: false });
			}
		}
		const shapes = around === undefined ? found : withoutWorse(found);
		cache?.shapes.set(around, { key, version: (last?.version ?? 0) + 1, shapes });
		return shapes;
	};

	const shapes = tops.length ? shapesOf(tops, undefined, window.width) : [];
	if (!shapes.length) {
		return { nodes: new Map(), width: 0, height: 0 };
	}
	/** How many times as long as the window it is. What is too wide is worse than anything else. */
	const excess = ({ width, height }: IShape) => width <= window.width + 1 ? Math.max(1, height / window.height) : 1e6 * width / window.width;
	const least = Math.min(...shapes.map(excess));

	/** Leaves the blocks where they were. What was opened since then gets a shape near `ratio`. */
	const keep = (ids: readonly string[], around: string | undefined, width: number, ratio: number): IShape => {
		const corner = around === undefined ? { x: 0, y: 0 } : before!.get(around)!;
		const [x, y] = around === undefined ? [0, 0] : [corner.x + flowInset.side, corner.y + flowInset.top];
		const inner = new Map<string, IShape>();
		for (const id of ids) {
			const children = childrenOf(id);
			if (children?.length) {
				inner.set(id, children.some(child => before!.has(child)) ? keep(children, id, width - 2 * flowInset.side, ratio)
					: nearest(shapesOf(children, id, width - 2 * flowInset.side), ratio, width - 2 * flowInset.side));
			}
		}
		const places = new Map(ids.flatMap(id => {
			const place = before!.get(id);
			return place ? [[id, { ...place, x: place.x - x, y: place.y - y }] as const] : [];
		}));
		return { ...stay(nodesWith(ids, inner), places, width), inner, isLayered: false, backward: 0 };
	};
	let best: IShape | undefined;
	if (before && tops.some(id => before.has(id))) {
		let leastCost = Infinity;
		const isOpened = [...known.keys()].some(id => id !== undefined && !childrenOf(id)!.some(child => before.has(child)));
		for (const ratio of isOpened ? innerShapes : [1]) {
			const shape = keep(tops, undefined, window.width, ratio);
			const cost = shape.height + stayWeight * meanMovement(placesOf(shape), before, childrenOf);
			if (excess(shape) <= tolerance * least && cost < leastCost) {
				[best, leastCost] = [shape, cost];
			}
		}
	}
	if (!best) {
		const good = shapes.filter(shape => excess(shape) <= 1.03 * least);
		// Where there is space enough, layers show best what calls what.
		best = good.find(shape => shape.isLayered) ?? good.reduce((a, b) => (b.backward - a.backward || excess(b) - excess(a)) < 0 ? b : a);
	}
	return { nodes: placesOf(best), width: best.width, height: best.height };
}

const distance = ({ width, height }: IShape, ratio: number) => Math.abs(Math.log(width / height / ratio));

/** The shape with about `ratio` of those that are not wider than `space`, or else the narrowest: a block that is too wide makes the whole diagram too wide. */
function nearest(shapes: readonly IShape[], ratio: number, space: number): IShape {
	const fitting = shapes.filter(shape => shape.width <= space + 1);
	return fitting.length ? fitting.reduce((best, shape) => distance(shape, ratio) < distance(best, ratio) ? shape : best) : shapes.reduce((best, shape) => shape.width < best.width ? shape : best);
}

/** Leaves out what is both wider and higher than another one. The one in layers stays. */
function withoutWorse(shapes: readonly IShape[]): IShape[] {
	const sorted = shapes.filter(shape => !shape.isLayered).sort((a, b) => a.width - b.width || a.height - b.height);
	const kept: IShape[] = [];
	for (const shape of sorted) {
		if (!kept.length || shape.height < kept[kept.length - 1].height) {
			kept.push(shape);
		}
	}
	const step = Math.ceil(kept.length / maxShapes);
	return [shapes.find(shape => shape.isLayered)!, ...kept.filter((_, index) => index % step === 0)];
}

function placesOf(shape: IShape): Map<string, IPlacedNode> {
	const places = new Map<string, IPlacedNode>();
	const put = ({ nodes, inner }: IShape, x: number, y: number) => {
		for (const node of nodes) {
			places.set(node.id, { ...node, x: node.x + x, y: node.y + y });
			const shape = inner.get(node.id);
			if (shape) {
				put(shape, node.x + x + flowInset.side, node.y + y + flowInset.top);
			}
		}
	};
	put(shape, 0, 0);
	return places;
}

/** How far the blocks move. */
function meanMovement(places: ReadonlyMap<string, IPlacedNode>, before: ReadonlyMap<string, IPlacedNode>, childrenOf: (id: string) => readonly string[] | undefined): number {
	const moves = [...places].flatMap(([id, { x, y }]) => {
		const place = childrenOf(id)?.length ? undefined : before.get(id);
		return place ? [Math.hypot(x - place.x, y - place.y)] : [];
	});
	return moves.reduce((sum, move) => sum + move, 0) / (moves.length || 1);
}

/** Leaves blocks at `places`, which are those of before, and makes room below blocks that are larger now. What is new comes where most space is free. */
function stay(nodes: readonly ILayoutNode[], places: ReadonlyMap<string, IPlacedNode>, width: number): Pick<IShape, 'nodes' | 'width' | 'height'> {
	const placed = new Map<string, IPlacedNode>();
	const touches = (a: { readonly x: number; readonly width: number }, b: { readonly x: number; readonly width: number }) => a.x < b.x + b.width && b.x < a.x + a.width;
	const old = nodes.flatMap(node => {
		const place = places.get(node.id);
		return place ? [{ node, place, grows: node.width > place.width || node.height > place.height }] : [];
	});
	// A block that was opened stays, those next to it give way.
	const top = ({ place, grows }: typeof old[number]) => grows ? place.y - flowGap.y : place.y;
	old.sort((a, b) => top(a) - top(b) || a.place.x - b.place.x);
	const put = (node: ILayoutNode, x: number, least: number) => {
		const near = [...placed.values()].filter(other => touches({ x: x - leastGap + 1, width: node.width + 2 * leastGap - 2 }, other)).sort((a, b) => a.y - b.y);
		let y = least;
		for (const other of near) {
			if (y < other.y + other.height + leastGap && other.y < y + node.height + leastGap) {
				y = other.y + other.height + flowGap.y;
			}
		}
		return y;
	};
	// Many blocks are in the same column: each place is tried once.
	const placesFor = (node: ILayoutNode, first: number, others: readonly number[]) => new Set([first, ...others.filter(x => x + node.width <= width)]);
	const rightOfPlaced = () => [...placed.values()].map(other => other.x + other.width + flowGap.x);
	for (const { node, place } of old) {
		const x = Math.max(0, Math.min(place.x, Math.max(0, width - node.width)));
		// It comes up when those above it are smaller now, as near to them as before.
		const above = old.filter(other => other.place !== place && placed.has(other.node.id) && other.place.y + other.place.height <= place.y && touches(other.place, place));
		const still = above.filter(other => touches(placed.get(other.node.id)!, { x, width: node.width }));
		const space = still.length === above.length ? place.y - Math.max(...above.map(({ place }) => place.y + place.height)) : flowGap.y;
		const y = still.length ? Math.max(...still.map(({ node }) => placed.get(node.id)!.y + placed.get(node.id)!.height)) + space : above.length ? 0 : place.y;
		// Where it is in the way of another one it goes below or to the right of that, whichever is nearer.
		let [toX, toY, least] = [x, 0, Infinity];
		for (const at of placesFor(node, x, rightOfPlaced())) {
			const aside = Math.abs(at - x);
			if (aside + y < least) {
				const down = put(node, at, y);
				if (aside + down < least) {
					[toX, toY, least] = [at, down, aside + down];
				}
			}
		}
		placed.set(node.id, { ...node, x: toX, y: toY });
	}
	for (const node of nodes) {
		if (!placed.has(node.id)) {
			const columns = [...placed.values()].map(other => other.x);
			const [x, y] = [...placesFor(node, 0, [...columns, ...rightOfPlaced()])].map((x): [number, number] => [x, put(node, x, 0)]).reduce((best, at) => at[1] < best[1] ? at : best);
			placed.set(node.id, { ...node, x, y });
		}
	}
	const all = [...placed.values()];
	return { nodes: all, width: Math.max(...all.map(node => node.x + node.width)), height: Math.max(...all.map(node => node.y + node.height)) };
}

/** Puts the blocks one after the other into a space of `width` that goes on below, each where it costs least. */
function fill(nodes: readonly ILayoutNode[], callers: ReadonlyMap<string, readonly string[]>, width: number): Pick<IShape, 'nodes' | 'width' | 'height' | 'backward'> {
	/** The free space below what is placed: pieces from the left to the right. */
	let edge = [{ x: 0, end: width + flowGap.x, y: 0 }];
	const placed = new Map<string, IPlacedNode>();
	let backward = 0;
	let bottom = 0;
	for (const node of nodes) {
		const [w, h] = [node.width + flowGap.x, node.height + flowGap.y];
		const above = (callers.get(node.id) ?? []).flatMap(id => placed.get(id) ?? []);
		let best: { cost: number; x: number; y: number; back: number } | undefined;
		for (let index = 0; index < 2 * edge.length; index++) {
			const piece = edge[index >> 1];
			const x = index % 2 ? piece.end - w : piece.x;
			if (x < 0 || x + w > width + flowGap.x + 1) {
				continue;
			}
			// The pieces are in order, so those under the block are next to this one.
			let [first, last] = [index >> 1, index >> 1];
			while (first > 0 && edge[first - 1].end > x) {
				first--;
			}
			while (last < edge.length - 1 && edge[last + 1].x < x + w) {
				last++;
			}
			const under = edge.slice(first, last + 1);
			const y = under.reduce((max, piece) => Math.max(max, piece.y), 0);
			const lost = under.reduce((sum, piece) => sum + (y - piece.y) * (Math.min(piece.end, x + w) - Math.max(piece.x, x)), 0);
			const back = above.filter(caller => x < caller.x + caller.width && y < caller.y + caller.height).length;
			const away = above.reduce((sum, caller) => sum + Math.abs(caller.x - x) / 2 + Math.abs(caller.y - y), 0) / (above.length || 1);
			const cost = 3 * Math.max(0, y + h - bottom) + y + 1.5 * lost / w + 250 * back + 0.35 * away;
			if (!best || cost < best.cost) {
				best = { cost, x, y, back };
			}
		}
		const { x, y, back } = best!;
		backward += back;
		bottom = Math.max(bottom, y + h);
		placed.set(node.id, { ...node, x, y });
		edge = [
			...edge.flatMap(piece => [{ ...piece, end: Math.min(piece.end, x) }, { ...piece, x: Math.max(piece.x, x + w) }]),
			{ x, end: x + w, y: y + h },
		].filter(piece => piece.end - piece.x > 0.5).sort((a, b) => a.x - b.x);
	}
	const all = [...placed.values()];
	return { nodes: all, width: all.reduce((max, node) => Math.max(max, node.x + node.width), 0), height: bottom - flowGap.y, backward };
}
