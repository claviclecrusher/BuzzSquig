/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { URI } from '../../../../../base/common/uri.js';
import { EditOperation } from '../../../../../editor/common/core/editOperation.js';
import { Position } from '../../../../../editor/common/core/position.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { IDocumentDiffProviderOptions } from '../../../../../editor/common/diff/documentDiffProvider.js';
import { linesDiffComputers } from '../../../../../editor/common/diff/linesDiffComputers.js';
import { EndOfLineSequence, ITextModel, TrackedRangeStickiness } from '../../../../../editor/common/model.js';
import { IEditorWorkerService } from '../../../../../editor/common/services/editorWorker.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { EditSources } from '../../../../../editor/common/textModelEditSource.js';
import { AiReviewFile, ILostChanges } from '../../browser/aiReviewFile.js';

suite('AiReviewFile', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const base = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].join('\n');

	function create(text = base, isNew = false, original = text) {
		const modifiedModel = store.add(createTextModel(text, undefined, undefined, URI.parse('test:///file')));
		const originalModel = store.add(createTextModel(original, undefined, undefined, URI.parse('test:///original')));
		const models = new Map<string, ITextModel>([[modifiedModel.uri.toString(), modifiedModel], [originalModel.uri.toString(), originalModel]]);
		const worker = new class extends mock<IEditorWorkerService>() {
			override async computeDiff(original: URI, modified: URI, options: IDocumentDiffProviderOptions) {
				const result = linesDiffComputers.getDefault().computeDiff(models.get(original.toString())!.getLinesContent(), models.get(modified.toString())!.getLinesContent(), options);
				return { identical: !result.changes.length, quitEarly: result.hitTimeout, changes: result.changes, moves: result.moves };
			}
		};
		const file = store.add(new AiReviewFile(originalModel, modifiedModel, isNew, 'AI', undefined, worker));
		return { file, model: modifiedModel };
	}

	/** Replaces the only occurrence of `find`, as the AI does. */
	async function aiEdit(file: AiReviewFile, find: string, replace: string, reason?: string) {
		const offset = file.modified.getValue().indexOf(find);
		assert.ok(offset >= 0, find);
		const range = Range.fromPositions(file.modified.getPositionAt(offset), file.modified.getPositionAt(offset + find.length));
		file.applyAiEdit(range, replace, 'AI', reason);
		await file.settled();
	}

	/** Types as the user does, as an undo step of its own. */
	async function type(file: AiReviewFile, line: number, column: number, text: string) {
		file.modified.pushStackElement();
		file.modified.pushEditOperations(null, [EditOperation.insert(new Position(line, column), text)], () => null);
		file.modified.pushStackElement();
		await file.settled();
	}

	async function undo(file: AiReviewFile) {
		await file.modified.undo();
		await file.settled();
	}

	async function redo(file: AiReviewFile) {
		await file.modified.redo();
		await file.settled();
	}

	/** The waiting changes as `removed -> added`, lines joined with `|`. */
	function changes(file: AiReviewFile) {
		return file.hunks.get().map(hunk =>
			`${hunk.original.mapToLineArray(line => file.original.getLineContent(line)).join('|')} -> ${hunk.modified.mapToLineArray(line => file.modified.getLineContent(line)).join('|')}`);
	}

	/** The waiting changes with why the AI made them. */
	function reasons(file: AiReviewFile) {
		return changes(file).map((change, index) => `${change}: ${file.reasonsOf(file.hunks.get()[index]).join(' + ') || 'none'}`);
	}

	test('each change has the reason of its edit until it is decided or the reason is closed', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO', 'second');
		// The line before is only there to say where the change is.
		await aiEdit(file, 'TWO\nthree\nfour\n', 'TWO\nthree\n', 'fourth');
		await aiEdit(file, 'six\nseven', 'SIX\nseven\nSEVEN AND A HALF', 'last');
		const all = reasons(file);
		await type(file, 1, 1, 'mine\n');
		file.dismissReasons(file.hunks.get()[2]);
		const closed = reasons(file);
		file.acceptHunk(file.hunks.get()[0]);
		await file.settled();
		file.rejectHunk(file.hunks.get()[0]);
		await file.settled();
		const decided = reasons(file);
		await undo(file);
		assert.deepStrictEqual({ all, closed, decided, undone: reasons(file) }, {
			all: ['two -> TWO: second', 'four -> : fourth', 'six -> SIX: last', ' -> SEVEN AND A HALF: last'],
			closed: ['two -> TWO: second', 'four -> : fourth', 'six -> SIX: none', ' -> SEVEN AND A HALF: last'],
			decided: ['six -> SIX: none', ' -> SEVEN AND A HALF: last'],
			undone: ['four -> : fourth', 'six -> SIX: none', ' -> SEVEN AND A HALF: last'],
		});
	});

	test('an edit of a change that waits brings its own reason', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO', 'first');
		file.dismissReasons(file.hunks.get()[0]);
		await aiEdit(file, 'TWO', 'Two', 'second');
		const again = reasons(file);
		await aiEdit(file, 'three', 'THREE', 'third');
		const joined = reasons(file);
		await aiEdit(file, 'THREE', 'Three');
		assert.deepStrictEqual({ again, joined, without: reasons(file) }, {
			again: ['two -> Two: second'],
			joined: ['two|three -> Two|THREE: second + third'],
			without: ['two|three -> Two|Three: second'],
		});
	});

	test('a change that comes from several edits has the reasons of all of them', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO', 'second');
		await aiEdit(file, '\nfour', '', 'not needed');
		const apart = reasons(file);
		await aiEdit(file, 'three', 'THREE', 'third');
		const joined = reasons(file);
		await aiEdit(file, 'five\n', '', 'nor this');
		const removed = reasons(file);
		file.rejectHunk(file.hunks.get()[0]);
		await file.settled();
		const rejected = reasons(file);
		await undo(file);
		const undone = reasons(file);
		file.acceptHunk(file.hunks.get()[0]);
		await file.settled();
		await aiEdit(file, 'THREE', 'Three', 'again');
		assert.deepStrictEqual({ apart, joined, removed, rejected, undone, later: reasons(file) }, {
			apart: ['two -> TWO: second', 'four -> : not needed'],
			joined: ['two|three|four -> TWO|THREE: second + third + not needed'],
			removed: ['two|three|four|five -> TWO|THREE: second + third + not needed + nor this'],
			rejected: [],
			undone: ['two|three|four|five -> TWO|THREE: second + third + not needed + nor this'],
			later: ['THREE -> Three: again'],
		});
	});

	test('the lines that an edit takes away at its end have its reason', async () => {
		const { file } = create();
		await aiEdit(file, 'two\nthree\nfour', 'TWO\nthree', 'shorter');
		assert.deepStrictEqual(reasons(file), ['two -> TWO: shorter', 'four -> : shorter']);
	});

	test('a change among equal lines has its reason wherever the diff sees it', async () => {
		const { file } = create('a\nsame\nsame\nsame\nb');
		await aiEdit(file, 'a\nsame\nsame\n', 'a\nsame\n', 'one is enough');
		assert.deepStrictEqual(file.hunks.get().map(hunk => file.reasonsOf(hunk).join(' + ')), ['one is enough']);
	});

	test('an edit that spans many lines becomes one change for each place that differs', async () => {
		const { file } = create();
		await aiEdit(file, base, base.replace('two', 'TWO').replace('six\n', ''));
		assert.deepStrictEqual(changes(file), ['two -> TWO', 'six -> ']);
	});

	test('accepting and rejecting one change leaves the others', async () => {
		const { file, model } = create();
		await aiEdit(file, 'two', 'TWO');
		await aiEdit(file, 'five', 'FIVE\nfive and a half');
		await aiEdit(file, '\neight', '');
		const all = changes(file);

		assert.strictEqual(file.acceptHunk(file.hunks.get()[0]), true);
		await file.settled();
		const afterAccept = changes(file);

		assert.strictEqual(file.rejectHunk(file.hunks.get()[1]), true);
		await file.settled();

		assert.deepStrictEqual({ all, afterAccept, afterReject: changes(file), text: model.getValue() }, {
			all: ['two -> TWO', 'five -> FIVE|five and a half', 'eight -> '],
			afterAccept: ['five -> FIVE|five and a half', 'eight -> '],
			afterReject: ['five -> FIVE|five and a half'],
			text: base.replace('two', 'TWO').replace('five', 'FIVE\nfive and a half'),
		});
	});

	test('rejecting everything keeps what the user wrote elsewhere', async () => {
		const { file, model } = create();
		await aiEdit(file, 'two', 'TWO\nTWO');
		await type(file, 1, 1, 'mine ');
		await type(file, 9, 6, ' mine');
		assert.deepStrictEqual(changes(file), ['two -> TWO|TWO']);
		file.rejectAll();
		await file.settled();
		assert.deepStrictEqual({ text: model.getValue(), pending: file.pending.get() }, { text: base.replace('one', 'mine one').replace('eight', 'eight mine'), pending: false });
	});

	test('what the user writes inside a change belongs to it', async () => {
		const { file, model } = create();
		await aiEdit(file, 'two', 'alpha\nbeta');
		await type(file, 2, 3, 'XX');
		assert.deepStrictEqual(changes(file), ['two -> alXXpha|beta']);
		file.rejectAll();
		await file.settled();
		assert.strictEqual(model.getValue(), base);
	});

	test('what the user types in the lines of a change leaves the replaced text as it was', async () => {
		const lines = ['a', 'return base * min(1.0, step / warmup)', 'b'].join('\n');
		const replaced = ['if step < warmup:', '  return base * step / warmup', 'return base'].join('\n');
		const results: string[] = [];
		for (const [line, column, text] of [[3, 30, '  # mine'], [2, 1, 'mine '], [4, 12, ' mine'], [4, 12, '\nmine'], [2, 1, 'mine\n'], [1, 2, ' mine'], [5, 1, 'mine ']] as const) {
			const { file, model } = create(lines);
			await aiEdit(file, 'return base * min(1.0, step / warmup)', replaced);
			await type(file, line, column, text);
			file.rejectAll();
			await file.settled();
			results.push(model.getValue().replace('return base * min(1.0, step / warmup)', 'OLD'));
		}
		assert.deepStrictEqual(results, ['a\nOLD\nb', 'a\nOLD\nb', 'a\nOLD\nb', 'a\nOLD\nmine\nb', 'a\nmine\nOLD\nb', 'a mine\nOLD\nb', 'a\nOLD\nmine b']);
	});

	test('what the user types in added lines at the end of the file goes with them', async () => {
		const results: string[] = [];
		for (const [line, column, text] of [[1, 2, ' mine'], [2, 1, 'mine '], [2, 4, ' mine'], [2, 4, '\nmine']] as const) {
			const { file, model } = create('a');
			await aiEdit(file, 'a', 'a\nnew');
			await type(file, line, column, text);
			file.rejectAll();
			await file.settled();
			results.push(model.getValue());
		}
		assert.deepStrictEqual(results, ['a mine', 'a', 'a', 'a\nmine']);
	});

	test('what the user types next to removed lines is no part of the removal', async () => {
		const results: string[] = [];
		for (const [text, find, line, column, typed] of [
			['a\nOLD\nb', 'OLD\n', 2, 1, '# '], ['a\nOLD\nb', 'OLD\n', 2, 1, 'mine\n'], ['a\nOLD\n\nb', 'OLD\n', 2, 1, 'mine'], ['OLD\nb', 'OLD\n', 1, 1, 'mine '],
			['a\nOLD', '\nOLD', 1, 2, ' mine'], ['a\nOLD', '\nOLD', 1, 2, '\nmine'], ['a\r\nOLD\r\nb', 'OLD\r\n', 2, 1, '# '],
		] as const) {
			const { file, model } = create(text);
			await aiEdit(file, find, '');
			await type(file, line, column, typed);
			file.rejectAll();
			await file.settled();
			results.push(model.getValue());
		}
		assert.deepStrictEqual(results, ['a\nOLD\n# b', 'a\nOLD\nmine\nb', 'a\nOLD\nmine\nb', 'OLD\nmine b', 'a mine\nOLD', 'a\nmine\nOLD', 'a\r\nOLD\r\n# b']);
	});

	test('lines that the user deletes next to a change are no part of it', async () => {
		const results: string[] = [];
		for (const [text, range] of [
			['a\nmine\nOLD\nb', new Range(2, 1, 3, 1)], ['mine\n\nOLD\nb', new Range(1, 1, 3, 1)], ['a\nOLD\nmine\nb', new Range(3, 1, 4, 1)], ['a\r\nmine\r\nOLD\r\nb', new Range(2, 1, 3, 1)],
			// This joins the line with the one above it.
			['mine\nOLD\nb', new Range(1, 3, 2, 1)],
		] as const) {
			const { file, model } = create(text);
			await aiEdit(file, 'OLD', 'NEW');
			model.pushEditOperations(null, [{ range, text: '' }], () => null);
			await file.settled();
			const waiting = changes(file);
			file.rejectAll();
			await file.settled();
			results.push(...waiting, model.getValue());
		}
		assert.deepStrictEqual(results, ['OLD -> NEW', 'a\nOLD\nb', 'OLD -> NEW', 'OLD\nb', 'OLD -> NEW', 'a\nOLD\nb', 'OLD -> NEW', 'a\r\nOLD\r\nb', 'mine|OLD -> miNEW', 'mine\nOLD\nb']);
	});

	test('what the user types in an empty line of a change is not joined with a line of the original', async () => {
		const results: string[] = [];
		for (const [replace, line] of [['new\n', 3], ['\nnew', 2]] as const) {
			const { file, model } = create('a\nOLD');
			await aiEdit(file, 'OLD', replace);
			await type(file, line, 1, 'mine');
			const waiting = changes(file);
			file.rejectAll();
			await file.settled();
			results.push(...waiting, model.getValue());
		}
		assert.deepStrictEqual(results, ['OLD -> new|mine', 'a\nOLD', 'OLD -> mine|new', 'a\nOLD']);
	});

	test('a change that the user edited and then took away waits again after undo', async () => {
		const { file, model } = create();
		await aiEdit(file, 'two\n', 'two\nnew\n');
		await type(file, 3, 4, ' mine');
		model.pushStackElement();
		model.pushEditOperations(null, [EditOperation.delete(new Range(3, 1, 4, 1))], () => null);
		model.pushStackElement();
		await file.settled();
		const without = changes(file);
		await undo(file);
		const undone = changes(file);
		await redo(file);
		assert.deepStrictEqual({ without, undone, redone: changes(file) }, { without: [], undone: [' -> new mine'], redone: [] });
	});

	test('the user can type before the diff of an edit is known', async () => {
		const { file, model } = create();
		file.applyAiEdit(new Range(4, 1, 4, 5), 'FOUR', 'AI');
		model.pushEditOperations(null, [EditOperation.insert(new Position(1, 1), 'mine ')], () => null);
		await file.settled();
		assert.deepStrictEqual(changes(file), ['four -> FOUR']);
	});

	test('undo and redo of an AI edit take the change away and bring it back', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO');
		await undo(file);
		const undone = changes(file);
		await redo(file);
		assert.deepStrictEqual({ undone, redone: changes(file) }, { undone: [], redone: ['two -> TWO'] });
	});

	test('a range that others follow is the same lines after a rejection, undo and redo', async () => {
		const { file, model } = create();
		const [id] = model.deltaDecorations([], [{ range: new Range(2, 1, 3, 6), options: { description: 'test', stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } }]);
		const lines = () => {
			const range = model.getDecorationRange(id)!;
			return `${range.startLineNumber}-${range.endLineNumber}`;
		};
		await aiEdit(file, 'two\nthree\n', 'two!\nthree!\n');
		const all = [lines()];
		file.rejectAll();
		await file.settled();
		all.push(lines());
		for (const again of [undo, redo]) {
			await again(file);
			all.push(lines());
		}
		assert.deepStrictEqual({ all, text: model.getValue() }, { all: ['2-3', '2-3', '2-3', '2-3'], text: base });
	});

	test('emoji that share a code unit are replaced as a whole', async () => {
		const { file, model } = create('a \u{1F600} b\n\u{1F600}');
		await aiEdit(file, 'a \u{1F600} b\n\u{1F600}', 'a \u{1F601} b\n\u{1FA00}');
		const edited = model.getValue();
		file.rejectAll();
		await file.settled();
		assert.deepStrictEqual({ edited, rejected: model.getValue() }, { edited: 'a \u{1F601} b\n\u{1FA00}', rejected: 'a \u{1F600} b\n\u{1F600}' });
	});

	test('undoing a rejection brings the change back for review', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO');
		file.rejectAll();
		await file.settled();
		await type(file, 8, 1, 'later ');
		await undo(file);
		await undo(file);
		const undone = changes(file);
		await redo(file);
		assert.deepStrictEqual({ undone, redone: changes(file) }, { undone: ['two -> TWO'], redone: [] });
	});

	test('undoing a rejection does not bring back what was accepted since', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO');
		await aiEdit(file, 'six', 'SIX');
		file.rejectHunk(file.hunks.get()[1]);
		await file.settled();
		file.acceptAll();
		await file.settled();
		await undo(file);
		assert.deepStrictEqual(changes(file), ['six -> SIX']);
	});

	test('undo after accepting one change leaves the others waiting', async () => {
		const { file } = create();
		await aiEdit(file, 'four\nfive', 'FOUR\nFIVE\nmore');
		await aiEdit(file, 'one\n', 'one\nimport\n');
		const seen = [changes(file)];
		file.acceptHunk(file.hunks.get()[0]);
		await file.settled();
		seen.push(changes(file));
		await undo(file);
		seen.push([...changes(file), file.modified.getValue().replaceAll('\n', '|')]);
		assert.deepStrictEqual(seen, [
			[' -> import', 'four|five -> FOUR|FIVE|more'],
			['four|five -> FOUR|FIVE|more'],
			['four|five -> FOUR|FIVE|more', 'one|two|three|FOUR|FIVE|more|six|seven|eight'],
		]);
	});

	test('an earlier version of an accepted change waits again when undo brings it back', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO');
		await aiEdit(file, 'TWO', 'Two\nand a half');
		await aiEdit(file, 'six', 'SIX');
		file.acceptHunk(file.hunks.get()[0]);
		await file.settled();
		const seen = [changes(file)];
		for (const step of [undo, undo, redo, redo]) {
			await step(file);
			seen.push(changes(file));
		}
		// The same when all is accepted, and the later version comes from the user.
		await type(file, 7, 4, ' mine');
		file.modified.pushStackElement();
		await type(file, 7, 9, ' too');
		file.acceptAll();
		await file.settled();
		for (const step of [undo, undo, redo, redo]) {
			await step(file);
			seen.push(changes(file));
		}
		assert.deepStrictEqual(seen, [['six -> SIX'], [], ['two -> TWO'], [], ['six -> SIX'], ['six -> SIX mine'], ['six -> SIX'], ['six -> SIX mine'], []]);
	});

	test('nothing is left to reject after accepting, also when the user goes on', async () => {
		const { file, model } = create();
		await aiEdit(file, 'two', 'TWO');
		file.acceptAll();
		await file.settled();
		await type(file, 1, 1, 'mine ');
		file.rejectAll();
		await aiEdit(file, 'six', 'SIX');
		assert.deepStrictEqual({ changes: changes(file), text: model.getValue() }, {
			changes: ['six -> SIX'],
			text: base.replace('one', 'mine one').replace('two', 'TWO').replace('six', 'SIX'),
		});
	});

	test('a change computed for an older text is not carried out', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO');
		const old = file.hunks.get()[0];
		await aiEdit(file, 'one', 'ONE');
		assert.deepStrictEqual({ accept: file.acceptHunk(old), reject: file.rejectHunk(old) }, { accept: false, reject: false });
	});

	test('files with CRLF keep it', async () => {
		const text = base.replace(/\n/g, '\r\n');
		const { file, model } = create(text);
		await aiEdit(file, 'two\r\nthree', 'TWO\nthree\nmore');
		const pending = changes(file);
		file.rejectHunk(file.hunks.get()[0]);
		await file.settled();
		assert.deepStrictEqual({ pending, eol: model.getEndOfLineSequence(), text: model.getValue(), left: changes(file) }, {
			pending: ['two -> TWO', ' -> more'],
			eol: EndOfLineSequence.CRLF,
			text: text.replace('three', 'three\r\nmore'),
			left: [' -> more'],
		});
	});

	test('a new file waits as a whole until it is accepted', async () => {
		const { file } = create('a\nb', true, '');
		await file.settled();
		const before = file.pending.get();
		file.acceptAll();
		await file.settled();
		assert.deepStrictEqual({ before, after: file.pending.get(), isNew: file.isNew.get() }, { before: true, after: false, isNew: false });
	});

	test('changes kept from an earlier session are found again', async () => {
		const { file } = create(base.replace('two', 'TWO'), false, base);
		await file.settled();
		assert.deepStrictEqual(changes(file), ['two -> TWO']);
	});

	test('restoring an earlier state brings back its text and what waited in it', async () => {
		const { file, model } = create();
		await aiEdit(file, 'two', 'TWO');
		const earlier = { text: model.getValue(), original: file.original.getValue() };
		await aiEdit(file, 'six', 'SIX');
		file.acceptAll();
		await file.settled();
		await type(file, 1, 1, 'user ');

		file.restore(earlier.text, earlier.original, false);
		await file.settled();
		const restored = { text: model.getValue(), changes: changes(file) };
		await undo(file);
		assert.deepStrictEqual({ restored, undone: { text: model.getValue(), changes: changes(file) } }, {
			restored: { text: base.replace('two', 'TWO'), changes: ['two -> TWO'] },
			undone: { text: `user ${base.replace('two', 'TWO').replace('six', 'SIX')}`, changes: [] },
		});
	});

	test('redo brings an AI edit back for review also after another one was accepted', async () => {
		const { file } = create();
		await aiEdit(file, 'two', 'TWO');
		await aiEdit(file, 'five', 'FIVE');
		await undo(file);
		file.acceptHunk(file.hunks.get()[0]);
		await file.settled();
		await redo(file);
		const redone = changes(file);
		file.acceptAll();
		await undo(file);
		await redo(file);
		assert.deepStrictEqual({ redone, accepted: changes(file) }, { redone: ['five -> FIVE'], accepted: [] });
	});

	test('a change cannot be decided by its old place while the text is another one', async () => {
		const { file, model } = create();
		await aiEdit(file, 'five', 'FIVE');
		await aiEdit(file, 'seven', 'SEVEN');
		const [hunk] = file.hunks.get();
		model.pushEditOperations(null, [EditOperation.insert(new Position(1, 1), 'mine\n')], () => null);
		const text = model.getValue();
		const decided = [file.rejectHunk(hunk), file.acceptHunk(hunk)];
		await file.settled();
		assert.deepStrictEqual({ decided, text: model.getValue(), changes: changes(file) }, { decided: [false, false], text, changes: ['five -> FIVE', 'seven -> SEVEN'] });
	});

	test('after any sequence of edits, decisions, undo and redo the original is the text without what waits', async () => {
		// Each AI edit marks a word with `<`, and the user with `+`. A word of the original never has a `<` that was
		// not accepted, and what the user wrote elsewhere is always in it.
		const failures: string[] = [];
		for (let seed = 1; seed <= 150; seed++) {
			let state = seed;
			const random = (count: number) => {
				state = (state * 1103515245 + 12345) & 0x7fffffff;
				return (state >> 8) % count;
			};
			const { file, model } = create();
			const accepted = new Set<string>();
			const steps: string[] = [];
			for (let step = 0; step < 12; step++) {
				const line = 1 + random(model.getLineCount());
				switch (random(6)) {
					case 0:
					case 1: {
						const mark = `<${step}`;
						steps.push(`ai ${line}`);
						file.applyAiEdit(new Range(line, model.getLineMaxColumn(line), line, model.getLineMaxColumn(line)), mark, 'AI');
						break;
					}
					case 2:
						steps.push(`user ${line}`);
						await type(file, line, 1, '+');
						break;
					case 3: {
						const hunk = file.hunks.get()[0];
						if (hunk) {
							steps.push('accept');
							const lines = hunk.modified.mapToLineArray(line => model.getLineContent(line)).join();
							if (file.acceptHunk(hunk)) {
								lines.match(/<\d+/g)?.forEach(mark => accepted.add(mark));
							}
						}
						break;
					}
					case 4: {
						const hunk = file.hunks.get()[0];
						if (hunk) {
							steps.push('reject');
							file.rejectHunk(hunk);
						}
						break;
					}
					case 5:
						steps.push('undo, redo');
						await undo(file);
						if (random(2)) {
							await redo(file);
						}
						break;
				}
				await file.settled();
				const wrong = file.original.getValue().match(/<\d+/g)?.filter(mark => !accepted.has(mark)) ?? [];
				if (wrong.length) {
					failures.push(`${seed}: ${steps.join('; ')}: ${wrong} accepted without a decision`);
					break;
				}
			}
		}
		assert.deepStrictEqual(failures, []);
	});

	suite('another program writes the file', () => {

		/** As a file is read again: one change from the first to the last difference. */
		async function write(file: AiReviewFile, text: string) {
			const { modified } = file;
			const old = modified.getValue();
			let start = 0;
			while (start < Math.min(old.length, text.length) && old[start] === text[start]) {
				start++;
			}
			let end = 0;
			while (end < Math.min(old.length, text.length) - start && old[old.length - 1 - end] === text[text.length - 1 - end]) {
				end++;
			}
			const range = Range.fromPositions(modified.getPositionAt(start), modified.getPositionAt(old.length - end));
			modified.pushStackElement();
			modified.pushEditOperations([], [EditOperation.replace(range, text.substring(start, text.length - end))], () => [], undefined, EditSources.reloadFromDisk());
			modified.pushStackElement();
			await file.settled();
		}

		function createWithLost(text = base) {
			const { file, model } = create(text);
			let lost: ILostChanges[] = [];
			store.add(file.onDidLose(changes => lost.push(changes)));
			const bringBack = async () => {
				lost = lost.flatMap(changes => file.bringBack(changes) ?? []);
				await file.settled();
			};
			return { file, model, bringBack, lost: () => lost.length };
		}

		test('changes wait again when they are back, with their reasons and without those of the user', async () => {
			const { file, model, bringBack, lost } = createWithLost();
			await type(file, 1, 4, ', mine');
			await aiEdit(file, 'three', 'THREE', 'third');
			await type(file, 5, 5, ', mine');
			await aiEdit(file, 'seven\n', '', 'seventh');
			const text = model.getValue();
			await write(file, base);
			const without = { changes: reasons(file), lost: lost() };
			await bringBack();
			const stillWithout = reasons(file);
			await write(file, text);
			await bringBack();
			const back = { changes: reasons(file), lost: lost() };
			file.rejectAll();
			await file.settled();
			assert.deepStrictEqual({ without, stillWithout, back, text: model.getValue() }, {
				without: { changes: [], lost: 1 },
				stillWithout: [],
				back: { changes: ['three -> THREE: third', 'seven -> : seventh'], lost: 0 },
				text: base.replace('one', 'one, mine').replace('five', 'five, mine'),
			});
		});

		test('changes that stay keep their reasons when the lines around them are changed, and when that is undone', async () => {
			const { file, model } = createWithLost();
			await aiEdit(file, 'three', 'THREE', 'third');
			await aiEdit(file, 'five\n', '', 'fifth');
			await aiEdit(file, 'seven', 'SEVEN', 'seventh');
			file.dismissReasons(file.hunks.get()[2]);
			await write(file, model.getValue().replace('one', 'zero\none').replace('eight', 'EIGHT'));
			const written = reasons(file);
			await undo(file);
			const undone = reasons(file);
			await redo(file);
			const expected = ['three -> THREE: third', 'five -> : fifth', 'seven -> SEVEN: none'];
			assert.deepStrictEqual({ written, undone, redone: reasons(file) }, { written: expected, undone: expected, redone: expected });
		});

		test('changes wait again in a text that is another one by now, those that are not in it do not', async () => {
			const { file, model, bringBack, lost } = createWithLost();
			await aiEdit(file, 'two', 'TWO', 'second');
			await aiEdit(file, 'five', 'five\nand a half', 'fifth');
			await write(file, base);
			await write(file, base.replace('one', 'zero\none\nand a bit').replace('five', 'five\nand a half').replace('eight', 'EIGHT'));
			await bringBack();
			const first = { changes: reasons(file), lost: lost() };
			file.acceptAll();
			await write(file, model.getValue().replace('two', 'TWO'));
			await bringBack();
			assert.deepStrictEqual({ first, second: { changes: reasons(file), lost: lost() } }, {
				first: { changes: [' -> and a half: fifth'], lost: 1 },
				second: { changes: ['two -> TWO: second'], lost: 0 },
			});
		});

		test('a line like the one that the AI added is not taken for it', async () => {
			const { file, bringBack } = createWithLost('a\nend\nb\nend\nc');
			await aiEdit(file, 'b\nend', 'b\nend\nend');
			await write(file, 'a\nend\nb\nend\nc');
			await write(file, 'new\na\nend\nb\nend\nc');
			await bringBack();
			const without = changes(file);
			await write(file, 'a\nend\nb\nend\nend\nc');
			await bringBack();
			assert.deepStrictEqual({ without, back: changes(file) }, { without: [], back: [' -> end'] });
		});

		test('a change that another program formats goes on waiting', async () => {
			const { file, model } = create();
			await aiEdit(file, 'three', 'x=3');
			await write(file, model.getValue().replace('x=3', 'x = 3').replace('one', '1'));
			assert.deepStrictEqual(changes(file), ['three -> x = 3']);
		});

		test('a change goes on waiting when another program writes in the middle of it or takes a part of it out', async () => {
			const { file, model } = create();
			await aiEdit(file, 'three', 'three\nfirst\nsecond');
			await write(file, model.getValue().replace('first\n', 'first\n\n'));
			const inside = changes(file);
			await aiEdit(file, 'three', 'THREE');
			await write(file, model.getValue().replace('THREE', 'three'));
			assert.deepStrictEqual({ inside, part: changes(file) }, { inside: [' -> first||second'], part: [' -> first||second'] });
		});
	});
});
