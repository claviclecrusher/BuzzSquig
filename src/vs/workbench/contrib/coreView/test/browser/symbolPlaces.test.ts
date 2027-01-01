/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { observableValue } from '../../../../../base/common/observable.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { EditSources } from '../../../../../editor/common/textModelEditSource.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { symbolPlacesOf } from '../../browser/symbolPlaces.js';
import { ICoreSymbolMapService } from '../../common/coreView.js';
import { ISymbolEntry } from '../../common/symbolMap.js';

suite('SymbolPlaces', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('all who ask share the places, which move with the text', () => {
		const model = store.add(createTextModel('class A:\n  def one():\n    pass\n\ndef two():\n  pass'));
		const symbol = (name: string, kind: string, startLine: number, endLine: number) => ({ name, kind, startLine, endLine }) as ISymbolEntry;
		const files = observableValue<ReadonlyMap<string, readonly ISymbolEntry[]>>('files', new Map([[model.uri.toString(), [symbol('A', 'class', 1, 3), symbol('one', 'method', 2, 3), symbol('two', 'function', 5, 6)]]]));
		const service = { files } as Partial<ICoreSymbolMapService> as ICoreSymbolMapService;
		const first = symbolPlacesOf(model, service);
		const second = symbolPlacesOf(model, service);
		const shown = (line: number, isWanted = (_: ISymbolEntry) => true) => {
			const found = second.object.innermostAt(line, isWanted);
			return found && `${found.symbol.name} ${found.startLine}-${found.endLine}`;
		};
		const states: (string | number | boolean | undefined)[][] = [[first.object === second.object, model.getAllDecorations().length], [shown(2), shown(2, ({ kind }) => kind === 'class'), shown(4), shown(6)]];
		first.dispose();
		model.applyEdits([{ range: new Range(1, 1, 1, 1), text: '# new\n' }]);
		states.push([shown(2), shown(3), shown(7)]);
		files.set(new Map([[model.uri.toString(), [symbol('two', 'function', 6, 7)]]]), undefined);
		states.push([shown(3), shown(6), model.getAllDecorations().length]);
		second.dispose();
		assert.deepStrictEqual([...states, model.getAllDecorations().length], [[true, 3], ['one 2-3', 'A 1-3', undefined, 'two 5-6'], ['A 2-4', 'one 3-4', 'two 6-7'], [undefined, 'two 6-7', 1], 0]);
	});

	test('a file that changed on the disk, with its symbol map before or after its text', () => {
		const symbol = (name: string, startLine: number, endLine: number) => ({ name, kind: 'class', startLine, endLine }) as ISymbolEntry;
		const placesAfter = (order: readonly ('map' | 'text' | 'edit')[]) => {
			const model = createTextModel('class B:\n  b = 1\n  c = 2');
			const files = observableValue<ReadonlyMap<string, readonly ISymbolEntry[]>>('files', new Map([[model.uri.toString(), [symbol('B', 1, 3)]]]));
			const places = symbolPlacesOf(model, { files } as Partial<ICoreSymbolMapService> as ICoreSymbolMapService);
			const steps = {
				map: () => files.set(new Map([[model.uri.toString(), [symbol('A', 1, 2), symbol('B', 3, 5)]]]), undefined),
				text: () => model.pushEditOperations(null, [{ range: new Range(1, 1, 1, 1), text: 'class A:\n  a = 0\n' }], () => null, undefined, EditSources.reloadFromDisk()),
				edit: () => model.applyEdits([{ range: new Range(1, 1, 1, 1), text: '# mine\n' }]),
			};
			order.forEach(step => steps[step]());
			const { symbol: { name }, startLine, endLine } = places.object.innermostAt(4, () => true)!;
			places.dispose();
			model.dispose();
			return `${name} ${startLine}-${endLine}`;
		};
		assert.deepStrictEqual([placesAfter(['text', 'map']), placesAfter(['map', 'text']), placesAfter(['edit', 'text'])], ['B 3-5', 'B 3-5', 'B 4-6']);
	});
});
