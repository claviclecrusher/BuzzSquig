/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { IRoute, Point } from '../common/coreViewLayout.js';
import { StructureChange } from '../common/symbolMap.js';

const maxLabelLength = 28;
const svgNamespace = 'http://www.w3.org/2000/svg';

/** The blocks of a depth are over the lines between them, and those are over the blocks around them. Lines of relations cross all of these. */
export const relationDepth = -1;
const relationLayer = 1000;
export const blockLayer = 1001;
const selectionLayer = 1002;

export interface IBox {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface ILine {
	readonly kind: 'call' | 'has' | 'inherits';
	readonly route: IRoute;
	readonly label: string;
	readonly change?: StructureChange;
	/** The blocks at this depth hide the line, those around them do not. */
	readonly depth: number;
}

/** A single call of what is selected. */
export interface ISelectedLine {
	readonly points: readonly Point[];
	readonly change?: StructureChange;
}

/** The lines between the blocks of the structure view. */
export class CoreViewLines {

	/** The lines between the blocks at each depth, from the outside. */
	private readonly _svgs: SVGSVGElement[] = [];
	/** The lines of what is selected, over the blocks. */
	private readonly _selectionSvg: SVGSVGElement;
	private _width = 0;
	private _height = 0;

	/** `margin` is the space around the blocks. */
	constructor(private readonly _parent: HTMLElement, private readonly _margin: number) {
		this._selectionSvg = this._createSvg(selectionLayer);
		this._selectionSvg.append(this._marker('core-view-call', 'M3 1L13 6L3 11Z', 12), this._marker('core-view-has', 'M1 6L7 2L13 6L7 10Z'), this._marker('core-view-inherits', 'M1 6L12 1L12 11Z'));
		this._selectionSvg.append(...['selected-call', 'added', 'removed'].map(kind => this._marker(`core-view-${kind}`, 'M3 1L13 6L3 11Z', 12)));
		this._selectionSvg.classList.add('of-selection');
	}

	setSize(width: number, height: number): void {
		this._width = width;
		this._height = height;
		for (const svg of [...this._svgs, this._selectionSvg]) {
			this._applySize(svg);
		}
	}

	private _applySize(svg: SVGSVGElement): void {
		svg.setAttribute('width', String(this._width));
		svg.setAttribute('height', String(this._height));
	}

	private _createSvg(layer: number): SVGSVGElement {
		const svg = this._parent.appendChild(this._parent.ownerDocument.createElementNS(svgNamespace, 'svg'));
		svg.classList.add('core-view-lines');
		svg.style.zIndex = String(layer);
		svg.setAttribute('aria-hidden', 'true');
		this._applySize(svg);
		return svg;
	}

	/** `end` is the place in the shape that is at the end of the line. */
	private _marker(id: string, path: string, end = 1): SVGMarkerElement {
		const marker = this._parent.ownerDocument.createElementNS(svgNamespace, 'marker');
		for (const [name, value] of Object.entries({ id, viewBox: '0 0 14 12', refX: String(end), refY: '6', markerWidth: '14', markerHeight: '12', orient: 'auto', markerUnits: 'userSpaceOnUse' })) {
			marker.setAttribute(name, value);
		}
		const shape = this._parent.ownerDocument.createElementNS(svgNamespace, 'path');
		shape.setAttribute('d', path);
		marker.append(shape);
		return marker;
	}

	/** Draws the lines that are visible. */
	draw(lines: readonly ILine[], selectedLines: readonly ISelectedLine[], isVisible: (box: IBox) => boolean): void {
		const depth = Math.max(0, ...lines.map(line => line.depth));
		while (this._svgs.length <= depth + 1) {
			this._svgs.push(this._createSvg(this._svgs.length ? 2 * this._svgs.length - 1 : relationLayer));
		}
		for (const child of [...this._svgs, this._selectionSvg].flatMap(svg => [...svg.children])) {
			if (child.localName !== 'marker') {
				child.remove();
			}
		}
		const create = (parent: Element, name: string, attributes: Record<string, string | number>) => {
			const element = parent.appendChild(this._parent.ownerDocument.createElementNS(svgNamespace, name));
			for (const [key, value] of Object.entries(attributes)) {
				element.setAttribute(key, String(value));
			}
			return element;
		};
		const draw = (svg: SVGSVGElement, points: readonly Point[], attributes: Record<string, string>) => {
			const xs = points.map(point => point[0]);
			const ys = points.map(point => point[1]);
			const box = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs) + 1, height: Math.max(...ys) - Math.min(...ys) + 1 };
			if (!isVisible(box)) {
				return false;
			}
			create(svg, 'path', { d: points.map(([x, y], index) => `${index ? 'L' : 'M'}${x + this._margin} ${y + this._margin}`).join(''), ...attributes });
			return true;
		};
		for (const { kind, route, label, depth, change } of lines) {
			const svg = this._svgs[depth + 1];
			if (!draw(svg, route.points, { class: `core-line ${kind} ${change ?? ''}`, [kind === 'call' ? 'marker-end' : 'marker-start']: `url(#core-view-${change ?? kind})` }) || !label) {
				continue;
			}
			const [x, y] = [route.label[0] + this._margin, route.label[1] + this._margin];
			if (kind === 'call') {
				const width = 10 + 6.5 * label.length;
				create(svg, 'rect', { class: `count ${change ?? ''}`, x: x - width / 2, y: y - 8, width, height: 16, rx: 8 });
				create(svg, 'text', { class: `count ${change ?? ''}`, x, y: y + 4 }).textContent = label;
			} else {
				create(svg, 'text', { x: x + 6, y }).textContent = label.length > maxLabelLength ? `${label.slice(0, maxLabelLength - 1)}…` : label;
			}
		}
		for (const { points, change } of selectedLines) {
			draw(this._selectionSvg, points, { class: `core-line ${change ?? ''}`, 'marker-end': `url(#core-view-${change ?? 'selected-call'})` });
		}
	}
}
