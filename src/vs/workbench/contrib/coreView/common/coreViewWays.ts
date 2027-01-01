/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Finds ways for the lines of a diagram whose blocks are not in layers: around the blocks, through the gaps between
// them. Lines in the same gap are put next to each other.

import { FlowCache, flowGap, flowInset } from './coreViewFlow.js';
import { ILayoutEdge, IPlacedNode, IRoute, liftEdges, Point } from './coreViewLayout.js';

type Side = 'top' | 'bottom' | 'left' | 'right';

/** Where a line starts or ends: at a side of a block, `at` along that side. */
export interface IWayEnd {
	readonly place: IPlacedNode;
	readonly side: Side;
	readonly at: number;
}

export interface IArea {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
}

/** Between the ends of lines at the same side of a block. */
const endGap = 20;
/** So much stays free next to a block. */
const clearance = 6;
/** Between lines in the same gap. */
const lineGap = 8;
/** How far a line may move to make room for others. */
const maxShift = 24;
/** What a turn costs, as length. */
const turnCost = 40;
/** With more blocks than these the search would take too long. Then lines go straight on, below the blocks. */
const maxObstacles = 300;

const isUpright = (side: Side) => side === 'left' || side === 'right';
const outwards = (side: Side) => side === 'left' || side === 'top' ? -1 : 1;
const edgeOf = ({ x, y, width, height }: IPlacedNode, side: Side) => side === 'left' ? x : side === 'right' ? x + width : side === 'top' ? y : y + height;
const pointOf = (end: IWayEnd, away = 0): Point => {
	const across = edgeOf(end.place, end.side) + outwards(end.side) * away;
	return isUpright(end.side) ? [across, end.at] : [end.at, across];
};

/** The ways of the lines between blocks. Each line connects two blocks in the same open block. */
export function routeFlow(lines: readonly ILayoutEdge[], places: ReadonlyMap<string, IPlacedNode>, tops: readonly string[], childrenOf: (id: string) => readonly string[] | undefined, cache?: FlowCache): IRoute[] {
	const routes = new Map<ILayoutEdge, IRoute>();
	const byEnds = new Map<string, ILayoutEdge[]>();
	for (const line of lines) {
		const key = `${line.from}\n${line.to}`;
		byEnds.set(key, [...byEnds.get(key) ?? [], line]);
	}
	const findRoutes = (own: readonly ILayoutEdge[], siblings: readonly IPlacedNode[], box: IPlacedNode | undefined): IRoute[] => {
		const area = box ? { left: box.x + flowInset.side / 2, top: box.y + flowInset.top - 8, right: box.x + box.width - flowInset.side / 2, bottom: box.y + box.height - flowInset.bottom / 2 } : areaAround(siblings, 16);
		const ends = spreadEnds(own.map(({ from, to }) => [places.get(from)!, places.get(to)!]));
		return findWays(ends, siblings, area, undefined, true).map((points, index) => {
			const [x, y] = points[points.length - 1];
			const { side } = ends[index][1];
			const away = outwards(side) * 18;
			return { points, label: isUpright(side) ? [x + away, y] : [x, y + away] };
		});
	};
	const route = (ids: readonly string[], around: string | undefined) => {
		const own = [...new Set((inside.get(around) ?? []).map(({ from, to }) => `${from}\n${to}`))].flatMap(key => byEnds.get(key) ?? []);
		const box = around === undefined ? undefined : places.get(around)!;
		const siblings = ids.map(id => places.get(id)!);
		const [left, top] = [box?.x ?? 0, box?.y ?? 0];
		const key = cache ? JSON.stringify([left % 1, top % 1, box?.width, box?.height, siblings.map(({ id, x, y, width, height }) => [id, x - left, y - top, width, height]), own.map(({ from, to }) => [from, to])]) : '';
		const last = cache?.routes.get(around);
		const found = last?.key === key ? moved(last.routes, left - last.x, top - last.y) : findRoutes(own, siblings, box);
		cache?.routes.set(around, { key, x: left, y: top, routes: found });
		found.forEach((route, index) => routes.set(own[index], route));
		ids.forEach(id => {
			const children = childrenOf(id);
			if (children?.length) {
				route(children, id);
			}
		});
	};
	const inside = liftEdges(tops, childrenOf, lines);
	route(tops, undefined);
	return lines.map(line => routes.get(line)!);
}

function moved(routes: readonly IRoute[], x: number, y: number): readonly IRoute[] {
	const move = (point: Point): Point => [point[0] + x, point[1] + y];
	return x || y ? routes.map(({ points, label }) => ({ points: points.map(move), label: move(label) })) : routes;
}

export function areaAround(places: readonly IPlacedNode[], space: number): IArea {
	return places.reduce((area, { x, y, width, height }) => ({
		left: Math.min(area.left, x - space), top: Math.min(area.top, y - space), right: Math.max(area.right, x + width + space), bottom: Math.max(area.bottom, y + height + space),
	}), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
}

/** The sides that face each other, and on each of them the ends next to each other. */
function spreadEnds(lines: readonly (readonly [IPlacedNode, IPlacedNode])[]): [IWayEnd, IWayEnd][] {
	const groups = new Map<string, { readonly place: IPlacedNode; readonly side: Side; readonly other: IPlacedNode; at: number }[]>();
	const add = (place: IPlacedNode, side: Side, other: IPlacedNode) => {
		const end = { place, side, other, at: 0 };
		const key = `${side} ${place.id}`;
		const group = groups.get(key);
		if (group) {
			group.push(end);
		} else {
			groups.set(key, [end]);
		}
		return end;
	};
	const ends = lines.map(([from, to]): [IWayEnd, IWayEnd] => {
		const spaces: readonly (readonly [Side, Side, number])[] = [
			['right', 'left', to.x - from.x - from.width],
			['bottom', 'top', to.y - from.y - from.height],
			['left', 'right', from.x - to.x - to.width],
			['top', 'bottom', from.y - to.y - to.height],
		];
		const [out, into] = spaces.reduce((best, space) => space[2] > best[2] ? space : best);
		return [add(from, out, to), add(to, into, from)];
	});
	for (const group of groups.values()) {
		const { place, side } = group[0];
		const middle = ({ x, y, width, height }: IPlacedNode) => isUpright(side) ? y + height / 2 : x + width / 2;
		group.sort((a, b) => middle(a.other) - middle(b.other));
		const gap = Math.min(endGap, (isUpright(side) ? place.height : place.width) / (group.length + 1));
		group.forEach((end, index) => end.at = Math.round(middle(place) + (index - (group.length - 1) / 2) * gap));
	}
	return ends;
}

/** Finds a way from the first to the second end of each line that touches none of `obstacles`. `away` is how far from the blocks the lines go where they are alone. With `canShift` the ends may be a little beside their places if a line is straight then. */
export function findWays(lines: readonly (readonly [IWayEnd, IWayEnd])[], obstacles: readonly IPlacedNode[], area: IArea, away: { readonly x: number; readonly y: number } = { x: flowGap.x / 2, y: flowGap.y / 2 }, canShift = false): Point[][] {
	if (!lines.length) {
		return [];
	}
	const isFree = (points: readonly Point[]) => points.every((point, index) => !index || !obstacles.some(box => crosses(points[index - 1], point, box)));
	const search = obstacles.length <= maxObstacles ? new Search(obstacles, area, away) : undefined;
	const ways = lines.map(([from, to]) => {
		const simple = simpleWays(from, to);
		return simple.find(isFree) ?? search?.find(from, to) ?? simple[0];
	});
	makeRoom(ways, obstacles, area);
	if (canShift) {
		ways.forEach((points, index) => {
			const [from, to] = lines[index];
			straighten(points, from.place);
			points.reverse();
			straighten(points, to.place);
			points.reverse();
		});
	}
	return ways;
}

/** Moves the start of a line along the side of its block if the line would only take a small step aside there. */
function straighten(points: Point[], { x, y, width, height }: IPlacedNode): void {
	if (points.length < 4) {
		return;
	}
	const [start, first, second] = points;
	const axis = start[0] === first[0] ? 0 : 1;
	const [low, size] = axis ? [y, height] : [x, width];
	const step = Math.abs(second[axis] - first[axis]);
	if (step > 0 && step < endGap / 2 && second[axis] > low + clearance && second[axis] < low + size - clearance) {
		points.splice(0, 3, axis ? [start[0], second[1]] : [second[0], start[1]]);
	}
}

/** Whether a line gets into a block, or along its side. */
function crosses([x1, y1]: Point, [x2, y2]: Point, { x, y, width, height }: IPlacedNode): boolean {
	return Math.max(x1, x2) > x && Math.min(x1, x2) < x + width && Math.max(y1, y2) > y && Math.min(y1, y2) < y + height;
}

/** Ways with at most two turns. */
function simpleWays(from: IWayEnd, to: IWayEnd): Point[][] {
	const [start, stop] = [pointOf(from), pointOf(to)];
	if (isUpright(from.side) !== isUpright(to.side)) {
		return [[start, isUpright(from.side) ? [stop[0], start[1]] : [start[0], stop[1]], stop]];
	}
	if (from.side === to.side) {
		const turn = outwards(from.side) * Math.max(outwards(from.side) * edgeOf(from.place, from.side), outwards(to.side) * edgeOf(to.place, to.side)) + outwards(from.side) * 20;
		return [isUpright(from.side) ? [start, [turn, start[1]], [turn, stop[1]], stop] : [start, [start[0], turn], [stop[0], turn], stop]];
	}
	const [a, b] = [edgeOf(from.place, from.side), edgeOf(to.place, to.side)];
	return [(a + b) / 2, a + (b - a) / 4, b - (b - a) / 4].map(value => {
		const turn = Math.round(value);
		return isUpright(from.side)
			? start[1] === stop[1] ? [start, stop] : [start, [turn, start[1]], [turn, stop[1]], stop]
			: start[0] === stop[0] ? [start, stop] : [start, [start[0], turn], [stop[0], turn], stop];
	});
}

/** Searches on the lines in the middle of the gaps between the blocks. */
class Search {
	private readonly _xs: readonly number[];
	private readonly _ys: readonly number[];
	/** For each crossing: whether the way to the next one, to the right and down, is blocked. */
	private readonly _blocked: readonly [Uint8Array, Uint8Array];
	/** How many lines go there already. */
	private readonly _used: readonly [Uint8Array, Uint8Array];
	/** For each crossing, once for lines that come from the side and once for those from above or below. */
	private readonly _costs: Float64Array;
	private readonly _previous: Int32Array;

	constructor(obstacles: readonly IPlacedNode[], private readonly _area: IArea, private readonly _away: { readonly x: number; readonly y: number }) {
		const sorted = (values: readonly number[]) => [...new Set(values)].sort((a, b) => a - b);
		this._xs = sorted(obstacles.flatMap(place => [this._beside(place, 'left'), this._beside(place, 'right')]));
		this._ys = sorted(obstacles.flatMap(place => [this._beside(place, 'top'), this._beside(place, 'bottom')]));
		const size = this._xs.length * this._ys.length;
		this._blocked = [new Uint8Array(size), new Uint8Array(size)];
		this._used = [new Uint8Array(size), new Uint8Array(size)];
		this._costs = new Float64Array(2 * size);
		this._previous = new Int32Array(2 * size);
		const [xs, ys] = [this._xs, this._ys];
		for (const { x, y, width, height } of obstacles) {
			const [left, right, top, bottom] = [x - clearance, x + width + clearance, y - clearance, y + height + clearance];
			for (let i = Math.max(0, lastUpTo(xs, left)); i < xs.length && xs[i] < right; i++) {
				for (let j = Math.max(0, lastUpTo(ys, top)); j < ys.length && ys[j] < bottom; j++) {
					const at = i * ys.length + j;
					if (ys[j] > top && xs[i + 1] > left) {
						this._blocked[0][at] = 1;
					}
					if (xs[i] > left && ys[j + 1] > top) {
						this._blocked[1][at] = 1;
					}
				}
			}
		}
	}

	/** The line in the gap at a side of a block. */
	private _beside(place: IPlacedNode, side: Side): number {
		const { left, top, right, bottom } = this._area;
		const value = Math.round(edgeOf(place, side) + outwards(side) * (isUpright(side) ? this._away.x : this._away.y));
		return isUpright(side) ? Math.max(left, Math.min(right, value)) : Math.max(top, Math.min(bottom, value));
	}

	/** The crossings next to where a line leaves its block, and how far they are. */
	private _next(end: IWayEnd): { readonly at: number; readonly distance: number }[] {
		const [xs, ys] = [this._xs, this._ys];
		const line = this._beside(end.place, end.side);
		const along = isUpright(end.side) ? ys : xs;
		const index = (isUpright(end.side) ? xs : ys).indexOf(line);
		const at = (other: number) => isUpright(end.side) ? index * ys.length + other : other * ys.length + index;
		const before = lastUpTo(along, end.at);
		if (before >= 0 && along[before] !== end.at && this._blocked[isUpright(end.side) ? 1 : 0][at(before)]) {
			return [];
		}
		return [before, before + 1].filter(other => other >= 0 && other < along.length).map(other => ({ at: at(other), distance: Math.abs(along[other] - end.at) }));
	}

	find(from: IWayEnd, to: IWayEnd): Point[] | undefined {
		const [xs, ys] = [this._xs, this._ys];
		const rows = ys.length;
		const [costs, previous] = [this._costs, this._previous];
		costs.fill(Infinity);
		const goals = new Map(this._next(to).map(({ at, distance }) => [at, distance]));
		const goal = pointOf(to);
		const open = new Heap();
		const reach = (state: number, cost: number, before: number) => {
			if (cost < costs[state]) {
				costs[state] = cost;
				previous[state] = before;
				const at = state >> 1;
				open.push(cost + Math.abs(xs[Math.floor(at / rows)] - goal[0]) + Math.abs(ys[at % rows] - goal[1]), state);
			}
		};
		for (const { at, distance } of this._next(from)) {
			reach(2 * at + (isUpright(from.side) ? 1 : 0), distance, -1);
		}
		let best: { readonly state: number; readonly cost: number } | undefined;
		const lastDirection = isUpright(to.side) ? 1 : 0;
		for (let state = open.pop(); state !== undefined; state = open.pop()) {
			const at = state >> 1;
			const direction = state & 1;
			const cost = costs[state];
			if (best && cost >= best.cost) {
				continue;
			}
			const rest = goals.get(at);
			if (rest !== undefined) {
				const whole = cost + rest + (direction === lastDirection ? 0 : turnCost);
				if (!best || whole < best.cost) {
					best = { state, cost: whole };
				}
			}
			const [i, j] = [Math.floor(at / rows), at % rows];
			const step = (next: number, edge: number, nextDirection: 0 | 1, length: number) => {
				if (!this._blocked[nextDirection][edge]) {
					reach(2 * next + nextDirection, cost + length * (1 + 0.25 * Math.min(8, this._used[nextDirection][edge])) + (nextDirection === direction ? 0 : turnCost), state);
				}
			};
			if (i + 1 < xs.length) {
				step(at + rows, at, 0, xs[i + 1] - xs[i]);
			}
			if (i > 0) {
				step(at - rows, at - rows, 0, xs[i] - xs[i - 1]);
			}
			if (j + 1 < rows) {
				step(at + 1, at, 1, ys[j + 1] - ys[j]);
			}
			if (j > 0) {
				step(at - 1, at - 1, 1, ys[j] - ys[j - 1]);
			}
		}
		if (!best) {
			return undefined;
		}
		const crossings: number[] = [];
		for (let state = best.state; state >= 0; state = previous[state]) {
			crossings.push(state >> 1);
		}
		crossings.reverse();
		crossings.forEach((at, index) => {
			if (index) {
				const before = crossings[index - 1];
				const direction = Math.abs(at - before) === 1 && Math.floor(at / rows) === Math.floor(before / rows) ? 1 : 0;
				const edge = Math.min(at, before);
				this._used[direction][edge] = Math.min(255, this._used[direction][edge] + 1);
			}
		});
		const leave = (end: IWayEnd): Point => {
			const line = this._beside(end.place, end.side);
			return isUpright(end.side) ? [line, end.at] : [end.at, line];
		};
		return withoutNeedless([pointOf(from), leave(from), ...crossings.map((at): Point => [xs[Math.floor(at / rows)], ys[at % rows]]), leave(to), goal]);
	}
}

/** The index of the last of the sorted values that is not more than `value`, or -1. */
function lastUpTo(values: readonly number[], value: number): number {
	let [low, high] = [0, values.length];
	while (low < high) {
		const middle = (low + high) >> 1;
		if (values[middle] <= value) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	return low - 1;
}

/** Leaves out points where the line does not turn, also where it would go back on itself. */
function withoutNeedless(points: readonly Point[]): Point[] {
	const kept: Point[] = [];
	for (const point of points) {
		while (kept.length > 1 && (kept.at(-1)![0] === point[0] && kept.at(-2)![0] === point[0] || kept.at(-1)![1] === point[1] && kept.at(-2)![1] === point[1])) {
			kept.pop();
		}
		if (!kept.length || kept.at(-1)![0] !== point[0] || kept.at(-1)![1] !== point[1]) {
			kept.push(point);
		}
	}
	return kept;
}

class Heap {
	private readonly _items: { readonly cost: number; readonly value: number }[] = [];

	push(cost: number, value: number): void {
		const items = this._items;
		let index = items.length;
		items.push({ cost, value });
		while (index) {
			const parent = (index - 1) >> 1;
			if (items[parent].cost <= cost) {
				break;
			}
			items[index] = items[parent];
			index = parent;
		}
		items[index] = { cost, value };
	}

	pop(): number | undefined {
		const items = this._items;
		const first = items[0];
		const last = items.pop();
		if (last && items.length) {
			let index = 0;
			for (; ;) {
				let child = 2 * index + 1;
				if (child + 1 < items.length && items[child + 1].cost < items[child].cost) {
					child++;
				}
				if (child >= items.length || items[child].cost >= last.cost) {
					break;
				}
				items[index] = items[child];
				index = child;
			}
			items[index] = last;
		}
		return first?.value;
	}
}

/** Moves the parts of lines that lie on each other apart, as far as the gap allows. The parts at the blocks stay. */
function makeRoom(ways: Point[][], obstacles: readonly IPlacedNode[], area: IArea): void {
	interface IPart { readonly way: number; readonly index: number; readonly at: number; readonly start: number; readonly end: number; readonly order: number; min: number; max: number; track: number }
	// First what goes up and down, then what goes across: `axis` is the one that does not change along the part.
	for (const axis of [0, 1] as const) {
		const along = 1 - axis;
		const parts: IPart[] = [];
		ways.forEach((points, way) => {
			for (let index = 1; index + 2 < points.length; index++) {
				const [a, b] = [points[index], points[index + 1]];
				if (a[axis] === b[axis]) {
					const [at, start, end] = [a[axis], Math.min(a[along], b[along]), Math.max(a[along], b[along])];
					const part: IPart = { way, index, at, start, end, order: points[index - 1][axis] + points[index + 2][axis], min: Math.max(at - maxShift, axis ? area.top : area.left), max: Math.min(at + maxShift, axis ? area.bottom : area.right), track: 0 };
					for (const { x, y, width, height } of obstacles) {
						const [from, size, low, length] = axis ? [y, height, x, width] : [x, width, y, height];
						if (low < end + clearance && low + length > start - clearance) {
							if (from + size <= at) {
								part.min = Math.max(part.min, from + size + clearance);
							} else if (from >= at) {
								part.max = Math.min(part.max, from - clearance);
							}
						}
					}
					parts.push(part);
				}
			}
		});
		parts.sort((a, b) => a.at - b.at || a.order - b.order);
		const seen = new Set<IPart>();
		const isNear = (a: IPart, b: IPart) => Math.abs(a.at - b.at) < lineGap && a.start < b.end + lineGap && b.start < a.end + lineGap;
		for (const first of parts) {
			if (seen.has(first)) {
				continue;
			}
			seen.add(first);
			const group = [first];
			for (let index = 0; index < group.length; index++) {
				for (const other of parts) {
					if (!seen.has(other) && isNear(group[index], other)) {
						seen.add(other);
						group.push(other);
					}
				}
			}
			if (group.length === 1) {
				continue;
			}
			group.sort((a, b) => a.order - b.order);
			const tracks: IPart[][] = [];
			for (const part of group) {
				let track = tracks.findIndex(others => !others.some(other => part.start < other.end + lineGap && other.start < part.end + lineGap));
				if (track < 0) {
					track = tracks.push([]) - 1;
				}
				tracks[track].push(part);
				part.track = track;
			}
			const min = Math.max(...group.map(part => part.min));
			const max = Math.min(...group.map(part => part.max));
			if (tracks.length === 1 || max <= min) {
				continue;
			}
			const step = Math.min(lineGap, (max - min) / (tracks.length - 1));
			const half = step * (tracks.length - 1) / 2;
			const middle = Math.max(min + half, Math.min(max - half, group.reduce((sum, part) => sum + part.at, 0) / group.length));
			for (const { way, index, track } of group) {
				const at = middle - half + track * step;
				for (const corner of [index, index + 1]) {
					const point = ways[way][corner];
					ways[way][corner] = axis ? [point[0], at] : [at, point[1]];
				}
			}
		}
	}
}
