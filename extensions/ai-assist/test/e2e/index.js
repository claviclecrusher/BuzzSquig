/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// Runs in the extension host (see run.mjs). Drives AI Assist through its commands against the
// mock model server and checks what happens to the files.

const assert = require('assert');
const { execFileSync } = require('child_process');
const { symlinkSync } = require('fs');
const vscode = require('vscode');

const mock = /** @type {string} */ (process.env.AI_ASSIST_E2E_MOCK);

/** @param {string} path */
async function log(path) {
	const response = await fetch(`${mock}${path}`);
	return response.json();
}

/** @param {string} relative */
function file(relative) {
	return vscode.Uri.joinPath(/** @type {readonly vscode.WorkspaceFolder[]} */(vscode.workspace.workspaceFolders)[0].uri, relative);
}

/** @param {string} relative */
async function text(relative) {
	return (await vscode.workspace.openTextDocument(file(relative))).getText();
}

/** @param {vscode.Uri} uri */
async function exists(uri) {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

/** @param {string} relative */
async function onDisk(relative) {
	/** @type {Uint8Array | undefined} */
	let bytes;
	// On Windows a file cannot be read at the moment in which a command writes it.
	await until(async () => {
		bytes = await vscode.workspace.fs.readFile(file(relative)).then(undefined, error => {
			if (!/EBUSY/.test(String(error))) {
				throw error;
			}
			return undefined;
		});
		return !!bytes;
	});
	return new TextDecoder().decode(bytes);
}

/** What waits for review, one line for each file. */
async function pending() {
	const files = /** @type {any[]} */ (await vscode.commands.executeCommand('_aiReview.summary'));
	return files.map(entry => `${vscode.workspace.asRelativePath(vscode.Uri.from(entry.uri))}: ${entry.isNew ? 'new' : entry.isDeleted ? `deleted ${entry.linesRemoved}` : `${entry.hunks} changes +${entry.linesAdded} -${entry.linesRemoved}`}`);
}

/** @param {() => Thenable<boolean | undefined>} condition */
async function until(condition) {
	for (const end = Date.now() + 30_000; Date.now() < end;) {
		if (await condition()) {
			return;
		}
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	assert.fail(`Timed out waiting for ${condition}`);
}

const original = `function greet(name) {\n\treturn 'Hello ' + name;\n}\n\nmodule.exports = { greet };\n`;

async function claudeEdit() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Rename greet to hello and add a notes file.', 'edit', 'claude:claude-opus-5-6');
	const requests = await log('/log/claude');
	const first = requests[0];
	const results = requests.flatMap((/** @type {any} */ request) => request.messages)
		.filter((/** @type {any} */ message) => Array.isArray(message.content))
		.flatMap((/** @type {any} */ message) => message.content)
		.filter((/** @type {any} */ block) => block.type === 'tool_result')
		.map((/** @type {any} */ block) => ({ text: String(block.content).split('\n')[0], error: !!block.is_error }));
	assert.deepStrictEqual({
		edited: await text('src/app.js'),
		created: await text('NOTES.md'),
		rounds: requests.length,
		model: first.model,
		effort: first.output_config,
		fallbacks: first.fallbacks,
		beta: first.beta,
		thinking: first.thinking,
		rules: [...first.system[1].text.matchAll(/<rules file="([^"]*)">/g)].map(match => match[1]),
		progressReturned: requests[1].messages[1].content[0].thinking,
		tools: first.tools.map((/** @type {any} */ tool) => `${tool.name}:${tool.eager_input_streaming}`),
		workspaceListed: first.system[1].text.includes('src/') && first.system[1].text.includes('README.md'),
		userTurn: first.messages[0].content.startsWith('[Mode: edit]'),
		results: [...new Map(results.map((/** @type {any} */ r) => [r.text, r])).values()],
	}, {
		edited: original.replace('function greet(name)', 'function hello(name)').replace('{ greet }', '{ hello }'),
		created: '# Notes\n',
		rounds: 4,
		model: 'claude-opus-5-6',
		effort: { effort: 'medium' },
		fallbacks: 'default',
		beta: 'server-side-fallback-2026-07-01,thinking-display-updates-2026-08-18',
		thinking: { type: 'adaptive', display: 'updates' },
		rules: ['AGENTS.md', '.cursor/rules/always.mdc'],
		progressReturned: 'I look at the file first.',
		tools: ['list_files:true', 'read_file:true', 'search:true', 'find_symbols:true', 'get_problems:true', 'propose_edit:true', 'create_file:true', 'mark_important:true', 'check_command:true', 'record_decisions:true'],
		workspaceListed: true,
		userTurn: true,
		results: [
			{ text: 'src/app.js — lines 1-6 of 6', error: false },
			{ text: 'find was not found in the file. Read the file again and copy the text exactly, without line numbers.', error: true },
			{ text: 'Applied to src/app.js (now lines 1-1). It waits for the user to accept or reject it.', error: false },
			{ text: 'Applied to src/app.js (now lines 5-5). It waits for the user to accept or reject it.', error: false },
			{ text: 'Created NOTES.md. It waits for the user to accept or reject it.', error: false },
		],
	});

	assert.deepStrictEqual({ pending: await pending(), onDisk: await onDisk('src/app.js') }, {
		pending: ['src/app.js: 2 changes +2 -2', 'NOTES.md: new'],
		// Saved, so that a build or a test run sees the edits.
		onDisk: await text('src/app.js'),
	});
}

async function closedTabs() {
	// Closing the editors decides nothing.
	await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	assert.deepStrictEqual(await pending(), ['src/app.js: 2 changes +2 -2', 'NOTES.md: new']);
}

async function decideOneByOne() {
	// From another file, Go to Next Change opens the first file with changes.
	await vscode.commands.executeCommand('aiReview.nextChange');
	await until(async () => vscode.window.activeTextEditor?.document.uri.path.endsWith('/src/app.js'));
	await vscode.commands.executeCommand('aiReview.acceptChange');
	const afterAccept = await pending();
	await vscode.commands.executeCommand('aiReview.rejectChange');
	const afterReject = { pending: await pending(), app: await onDisk('src/app.js') };
	// The focus is still in the chat, where the message was sent.
	await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
	await vscode.commands.executeCommand('undo');
	await until(async () => (await pending()).length === 2);
	const afterUndo = await pending();
	assert.deepStrictEqual({ afterAccept, afterReject, afterUndo }, {
		afterAccept: ['src/app.js: 1 changes +1 -1', 'NOTES.md: new'],
		afterReject: { pending: ['NOTES.md: new'], app: original.replace('function greet(name)', 'function hello(name)') },
		afterUndo: ['src/app.js: 1 changes +1 -1', 'NOTES.md: new'],
	});
}

async function rejectFileAndAll() {
	await vscode.commands.executeCommand('aiReview.rejectFile');
	const afterFile = { pending: await pending(), notes: await exists(file('NOTES.md')) };
	// Reject All covers every file, whichever is active: the created file is deleted.
	await vscode.commands.executeCommand('aiReview.rejectAll');
	assert.deepStrictEqual({ afterFile, pending: await pending(), notes: await exists(file('NOTES.md')) }, {
		afterFile: { pending: ['NOTES.md: new'], notes: true },
		pending: [],
		notes: false,
	});
	// Back to the start for the next steps.
	const document = await vscode.workspace.openTextDocument(file('src/app.js'));
	const edit = new vscode.WorkspaceEdit();
	edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), original);
	await vscode.workspace.applyEdit(edit);
	await document.save();
}

/** The results of the tool calls of the last request, and the text that came with them. @param {any[]} requests */
function lastResults(requests) {
	const content = requests[requests.length - 1].messages.findLast((/** @type {any} */ message) => Array.isArray(message.content) && message.content.some((/** @type {any} */ block) => block.type === 'tool_result')).content;
	return content.map((/** @type {any} */ block) => block.type === 'tool_result' ? block.content : `USER ${block.text}`);
}

async function lookingAround() {
	// The first line with its line break: the cursor is in the second one then.
	await vscode.window.showTextDocument(file('src/app.js'), { selection: new vscode.Range(0, 0, 1, 0) });
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.addFileToChat', vscode.workspace.workspaceFolders?.[0].uri);
	await vscode.commands.executeCommand('aiAssist.ask', 'Look around', 'ask');
	const sent = JSON.stringify((await log('/log/claude')).at(-1).messages);
	assert.deepStrictEqual([sent.includes('lines 1-1 selected</editor>'), /<folder [^>]*>[^<]*src\/app\.js/.test(sent)], [true, true]);
	assert.deepStrictEqual(lastResults(await log('/log/claude')), [
		'src/app.js:1: function greet(name) {\nsrc/app.js:5: module.exports = { greet };',
		'src/app.js:1: function greet(name) {',
		// Not in `generated`, which the project ignores.
		'src/app.js:1: function greet(name) {',
		['.cursor/rules/always.mdc', '.cursor/rules/some.mdc', '.gitignore', '.vscode/settings.json', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'analysis.ipynb', 'src/app.js'].join('\n'),
		'Tool failed: The path is outside the workspace.',
		'Tool failed: The path is outside the workspace.',
	]);
}

/** The map of classes: with the message, by the tool, in `.nazar` and for the structure view. */
async function symbolMap() {
	const write = (/** @type {string} */ relative, /** @type {string} */ content) => vscode.workspace.fs.writeFile(file(relative), new TextEncoder().encode(content));
	const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: file('').fsPath, encoding: 'utf8' });
	await write('shapes/base.py', 'class Shape:\n    def area(self): pass\n');
	await write('shapes/round.py', 'from .base import Shape\nclass Circle(Shape):\n    def __init__(self):\n        self.inner = Shape()\n');
	await write('generated/made.py', 'class Made: pass\n');
	// The watcher of files takes a moment to tell.
	await new Promise(resolve => setTimeout(resolve, 2000));
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Use the map', 'read', 'claude:claude-opus-5-6');
	const requests = await log('/log/claude');
	const map = /<symbol_map>[\s\S]*<\/symbol_map>/.exec(requests[requests.length - 1].system[1].text)?.[0] ?? '';
	assert.deepStrictEqual({ map: map.split('\n').filter(line => /^(?:### shapes|- class)/.test(line)), results: lastResults(requests) }, {
		map: ['### shapes/base.py', '- class **Shape** :1-2', '### shapes/round.py', '- class **Circle** extends Shape (shapes/base.py), has inner: Shape (shapes/base.py) :2-4'],
		results: [
			'shapes/base.py:1-2 class **Shape**\n  extended by: Circle (shapes/round.py:2)\n  held by: Circle (shapes/round.py:2)\nshapes/base.py:2 `Shape.area(self)`',
			'shapes/base.py:1-2 class **Shape**\nshapes/base.py:2 `Shape.area(self)`\nshapes/round.py:2-4 class **Circle** extends Shape (shapes/base.py), has inner: Shape (shapes/base.py)\nshapes/round.py:3-4 `Circle.__init__(self)`',
			'Give a query, a path or both.',
		],
	});

	await until(() => exists(file('.nazar/symbols/shapes.md')).then(async found => found && (await onDisk('.nazar/symbols/shapes.md')).includes('c0 <|-- c1')));
	assert.deepStrictEqual({
		folder: (await vscode.workspace.fs.readDirectory(file('.nazar'))).map(([name]) => name).sort(),
		// Nothing of it is offered for a commit, but what else is put there is.
		status: git('status', '--porcelain', '--untracked-files=all').includes('.nazar'),
		core: (await write('.nazar/view/algorithm.json', '{}'), git('status', '--porcelain', '--untracked-files=all').includes('.nazar/view/algorithm.json')),
	}, { folder: ['.gitignore', 'symbols', 'view'], status: false, core: true });

	/** @type {any[]} */
	const told = [];
	const view = vscode.commands.registerCommand('_coreView.symbolMapChanged', entries => { told.push(...entries); });
	try {
		const all = /** @type {any} */ (await vscode.commands.executeCommand('_aiAssist.symbolMap'));
		const round = all.files.find((/** @type {any} */ entry) => entry.uri.path.endsWith('/shapes/round.py'));
		assert.deepStrictEqual({ circle: round.symbols[0], ignored: all.files.some((/** @type {any} */ entry) => entry.uri.path.includes('/generated/')) }, {
			circle: {
				id: 'shapes/round.py#Circle', name: 'Circle', kind: 'class', startLine: 2, endLine: 4,
				bases: [{ name: 'Shape', target: 'shapes/base.py#Shape' }],
				has: [{ attribute: 'inner', name: 'Shape', target: 'shapes/base.py#Shape' }],
			},
			ignored: false,
		});
		// The file that names the class is told, too.
		await write('shapes/base.py', 'class Form:\n    pass\n');
		await until(async () => told.length >= 2);
		assert.deepStrictEqual(told.map(({ uri, symbols }) => `${vscode.workspace.asRelativePath(uri)} ${symbols[0].name} ${symbols[0].bases?.[0].target}`).sort(), ['shapes/base.py Form undefined', 'shapes/round.py Circle undefined']);
		await until(async () => (await onDisk('.nazar/symbols/shapes.md')).includes('**Form**'));
		told.length = 0;
		// A folder with another name has the same code.
		await vscode.workspace.fs.rename(file('shapes'), file('figures'));
		await until(async () => told.filter(({ uri, symbols }) => symbols && uri.path.includes('/figures/')).length >= 2 && await exists(file('.nazar/symbols/figures.md')));
		told.length = 0;
		await vscode.workspace.fs.delete(file('figures'), { recursive: true });
		await until(async () => told.length >= 2 && !await exists(file('.nazar/symbols/figures.md')));
		assert.deepStrictEqual(told.map(({ symbols }) => symbols), [undefined, undefined]);
	} finally {
		view.dispose();
		await vscode.workspace.fs.delete(file('.nazar'), { recursive: true });
	}
}

/** Summaries in the map: written with the button, and by themselves for what changed much. */
async function codeSummaries() {
	const write = (/** @type {string} */ content) => vscode.workspace.fs.writeFile(file('summed/a.py'), new TextEncoder().encode(content));
	const body = (/** @type {string[]} */ ...first) => `def long(x):\n${[...first, ...Array.from({ length: 12 - first.length }, (_, index) => `x += ${index + first.length}`)].map(line => `    ${line}\n`).join('')}`;
	const other = 'class Other:\n    def f(self): pass\n';
	const map = async () => (await onDisk('.nazar/symbols/summed.md')).split('\n').filter(line => /^\s*- /.test(line));
	// While the editor writes the file it can be empty or half there for a moment.
	const firstLine = async () => {
		const lines = await map();
		return lines.length === 3 ? lines[0] : undefined;
	};
	const asked = async (/** @type {number} */ from) => (await log('/log/openai')).slice(from).map((/** @type {any} */ { messages }) => messages.at(-1).content.match(/(?<=^\d+\. \(\w+ )\S+(?=\)$)/gm).join(' '));
	const config = vscode.workspace.getConfiguration('aiAssist');
	await write(body() + other);
	// A repository inside of the folder is a project of its own: its code is left out.
	await vscode.workspace.fs.writeFile(file('cloned/b.py'), new TextEncoder().encode('def apart():\n    pass\n'));
	execFileSync('git', ['init', '-q'], { cwd: file('cloned').fsPath });
	await new Promise(resolve => setTimeout(resolve, 2000));
	const before = (await log('/log/openai')).length;
	try {
		await config.update('summary.model', 'local:mock-local', vscode.ConfigurationTarget.Global);
		await vscode.commands.executeCommand('aiAssist.summarizeCode');
		await until(async () => await exists(file('.nazar/symbols/summed.md')) && (await firstLine())?.includes('Summary') === true);
		const first = (await map()).map(line => line.replace(/Summary \d+/, 'Summary'));
		// The file comes after what is in it, of which the model gets the summaries.
		const ofFile = (await log('/log/openai')).slice(before).map((/** @type {any} */ { messages }) => messages.at(-1).content).find((/** @type {string} */ text) => text.includes('(file summed/a.py#)'));
		const heading = async () => (await onDisk('.nazar/symbols/summed.md')).split('\n').find(line => line.startsWith('### '))?.replace(/Summary \d+/, 'Summary');
		await until(async () => (await heading())?.includes('Summary') === true);
		const requests = (await log('/log/openai')).length;
		const ofOther = (await asked(before)).some((/** @type {string} */ ids) => ids.includes('cloned/'));

		// Off: what changed has no summary until the button is pressed again.
		await write(body('x -= 1') + other);
		await until(async () => (await firstLine())?.includes('Summary') === false);
		assert.deepStrictEqual({ first, ofOther, ofFile: /`long\(x\)` :1-13 — Summary \d+ of long\./.test(ofFile), heading: await heading(), other: (await map())[1].includes('Summary'), requests: (await log('/log/openai')).length - requests }, {
			first: ['- `long(x)` :1-13 — Summary of long.', '- class **Other** :14-15 — Summary of Other.', '  - `f(self)` :15 — Summary of Other.f.'],
			ofOther: false, ofFile: true, heading: '### summed/a.py — Summary of summed/a.py.', other: true, requests: 0,
		});

		// On: a small change keeps the summary, a large one brings a new one of that function only.
		await vscode.commands.executeCommand('aiAssist.turnOnSummaryUpdates');
		await until(async () => (await firstLine())?.includes('Summary') === true);
		assert.deepStrictEqual(await asked(requests), []);
		await write(body('x -= 1', 'x -= 2', 'x -= 3', 'x -= 4') + other);
		await until(async () => (await asked(requests)).length > 0);
		await until(async () => (await firstLine())?.includes(`Summary ${requests + 1} of long.`) === true);
		assert.deepStrictEqual({ asked: await asked(requests), isFirst: before === requests }, { asked: ['summed/a.py#long'], isFirst: false });
	} finally {
		await config.update('summary.autoUpdate', undefined, vscode.ConfigurationTarget.Global);
		await config.update('summary.model', undefined, vscode.ConfigurationTarget.Global);
		await vscode.workspace.fs.delete(file('summed'), { recursive: true });
		await vscode.workspace.fs.delete(file('cloned'), { recursive: true });
		await vscode.workspace.fs.delete(file('.nazar'), { recursive: true });
	}
}

/** Answers the next command that asks for approval. @param {'run' | 'skip'} answer */
async function answerCommand(answer) {
	await until(() => vscode.commands.executeCommand(`aiAssist.${answer}WaitingCommand`));
}

/** Answers the next question of a plan. @param {string} answer */
async function answerQuestion(answer) {
	await until(() => vscode.commands.executeCommand('_aiAssist.answerQuestion', answer));
}

/** Sends a message and waits until the model has it. @param {string} text @param {string} [mode] */
async function sendAndArrive(text, mode = 'edit') {
	const before = (await log('/log/claude')).length;
	const done = vscode.commands.executeCommand('aiAssist.ask', text, mode);
	await until(async () => (await log('/log/claude')).length > before);
	return { done };
}

async function commands() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Run the tests', 'run');
	await answerCommand('run');
	await answerCommand('skip');
	await answerCommand('run');
	await done;
	const requests = await log('/log/claude');
	const results = lastResults(requests.slice(0, -1));
	assert.deepStrictEqual({ results, skipped: await exists(file('skipped')), timedOut: lastResults(requests) }, {
		results: [
			`Exit code 3.\nout clean\nerr\n${file('').fsPath.replace(/[\\/]$/, '').replace(/^[a-z]:/, drive => drive.toUpperCase())}`,
			'The user did not let this command run. Go on without it, or say what you need it for.',
			'There is no folder gone. Paths start at the workspace folder.',
		],
		skipped: false,
		timedOut: ['Ended: it took too long. The output so far:\n(no output)'],
	});
}

async function protectedFiles() {
	const isWindows = process.platform === 'win32';
	const config = await onDisk('.git/config');
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Change protected files');
	await answerCommand('skip');
	await answerCommand('run');
	if (!isWindows) {
		await answerCommand('skip');
	}
	await done;
	const refused = 'The user did not let this file be changed. Go on without it, or say what you need it for.';
	const applied = (/** @type {string} */ name) => `Applied to ${name} (now lines 2-2). It waits for the user to accept or reject it.`;
	const results = lastResults(await log('/log/claude'));
	const changed = await pending();
	await vscode.commands.executeCommand('aiReview.rejectAll');
	assert.deepStrictEqual({
		results: isWindows ? results.slice(0, 2) : results,
		changed,
		config: await onDisk('.git/config') === config,
		outside: await onDisk('../outside.txt'),
		// The settings of a project have no say in where the key goes.
		baseUrl: vscode.workspace.getConfiguration('aiAssist').get('local.baseUrl'),
	}, {
		results: [refused, 'Created .vscode/tasks.json. It waits for the user to accept or reject it.', ...(isWindows ? [] : [refused, applied('generated/inside.txt')])],
		changed: ['.vscode/tasks.json: new', ...(isWindows ? [] : ['generated/inside.txt: 1 changes +1 -1'])],
		config: true,
		outside: 'outside\n',
		baseUrl: `${mock}/v1`,
	});
}

/** The file is not as it was when the assistant looked for the place of its edit. */
async function changedMeanwhile() {
	await vscode.workspace.fs.writeFile(file('.vscode/typed.txt'), new TextEncoder().encode('alpha\nbeta\n'));
	const document = await vscode.workspace.openTextDocument(file('.vscode/typed.txt'));
	await vscode.commands.executeCommand('aiAssist.newChat');
	const typed = await sendAndArrive('Edit while I type');
	// It is asked about first.
	await new Promise(resolve => setTimeout(resolve, 1000));
	const edit = new vscode.WorkspaceEdit();
	edit.insert(document.uri, new vscode.Position(0, 0), 'typed\n');
	await vscode.workspace.applyEdit(edit);
	await answerCommand('run');
	await typed.done;

	await vscode.workspace.fs.writeFile(file('formatted.txt'), new TextEncoder().encode('one\ntwo\n'));
	await vscode.workspace.fs.writeFile(file('format.js'), new TextEncoder().encode(`require('fs').writeFileSync('formatted.txt', 'one\\ntwo formatted\\n');`));
	const formatted = await vscode.window.showTextDocument(file('formatted.txt'));
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Format and edit', 'auto');
	const results = lastResults(await log('/log/claude')).slice(1);
	assert.deepStrictEqual({ typed: document.getText(), results, isDirty: formatted.document.isDirty, onDisk: await onDisk('formatted.txt') }, {
		typed: 'typed\nalpha\nBETA\n',
		results: ['formatted.txt — lines 1-3 of 3\n1\tone\n2\ttwo formatted\n3\t', 'Applied to formatted.txt (now lines 1-1). It waits for the user to accept or reject it.'],
		isDirty: false,
		onDisk: 'ONE\ntwo formatted\n',
	});
	await vscode.commands.executeCommand('aiReview.rejectAll');
	await document.save();
	await vscode.workspace.fs.delete(file('.vscode/typed.txt'));
	await vscode.workspace.fs.delete(file('formatted.txt'));
	await vscode.workspace.fs.delete(file('format.js'));
}

/** There is no text to find in it, and it cannot be created either. */
async function emptyFile() {
	await vscode.workspace.fs.writeFile(file('empty.py'), new Uint8Array());
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Fill the empty file', 'edit');
	const results = lastResults(await log('/log/claude'));
	const filled = await onDisk('empty.py');
	await vscode.commands.executeCommand('aiReview.rejectAll');
	const hint = 'The file exists and is empty. Fill it by propose_edit with an empty find.';
	assert.deepStrictEqual({ results, filled, rejected: await onDisk('empty.py') }, {
		results: [hint, hint, 'Applied to empty.py (now lines 1-2). It waits for the user to accept or reject it.'],
		// An empty file has the line ends of the system
		filled: process.platform === 'win32' ? 'a = 1\r\n' : 'a = 1\n',
		rejected: '',
	});
	await vscode.workspace.fs.delete(file('empty.py'));
}

async function messageWhileWorking() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Take your time', 'run');
	await vscode.commands.executeCommand('aiAssist.ask', 'Do it differently');
	await answerCommand('run');
	await done;
	const requests = await log('/log/claude');
	// It came with the result, and the next message holds the conversation in its order.
	const results = lastResults(requests);
	await vscode.commands.executeCommand('aiAssist.ask', 'And now?');
	const turns = (await log('/log/claude')).at(-1).messages.map((/** @type {any} */ message) => `${message.role}: ${message.content.replace(/<editor.*\n/, '').replace(/<background_commands>[^]*?<\/background_commands>\n/g, '')}`);
	assert.deepStrictEqual({ results, turns }, {
		results: ['Exit code 0.\n(no output)', 'USER [Mode: run]\n\nDo it differently'],
		turns: [
			'user: [Mode: run]\n\nTake your time\n\n[Mode: run]\n<your_work_so_far>\nRan `sleep 1`: exit code 0\n</your_work_so_far>\n\nDo it differently',
			'assistant: Changed course.',
			'user: [Mode: run]\n\nAnd now?',
		],
	});
}

/** Without what is different each time. @param {string} text */
function steady(text) {
	return text.replace(/\d+[smh]( \d+[smh])?/g, 'T').replace(/\r/g, '').replace(/The whole output is in .*[\\/]background[\\/].*[\\/]output\.log\n/, 'LOG\n');
}

async function backgroundCommands() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Start the training', 'run');
	await answerCommand('run');
	await answerCommand('run');
	// The answer ends although the command goes on.
	await done;
	const command = JSON.parse(JSON.stringify((await log('/log/claude')).at(-1).messages.at(-2).content.find((/** @type {any} */ block) => block.type === 'tool_use').input.command));
	const started = lastResults(await log('/log/claude')).map(steady);
	const alive = await onDisk('alive');
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'How is it going?', 'ask');
	const asked = steady((await log('/log/claude')).at(-1).messages[0].content);
	const checked = lastResults(await log('/log/claude')).map(steady);
	await until(async () => await onDisk('alive') !== alive);

	// Another message than the one that started it: the user is asked.
	const { done: stopped } = await sendAndArrive('Stop the training', 'run');
	await answerCommand('skip');
	await answerCommand('run');
	await stopped;
	const requests = await log('/log/claude');
	const kept = lastResults(requests.slice(0, -1)).map(steady);
	const ended = lastResults(requests).map(steady);
	const last = await onDisk('alive');
	await new Promise(resolve => setTimeout(resolve, 1000));
	/** What the command writes waits for review each time. @param {string} kind */
	const changed = kind => `\nFiles that changed while this command ran. They wait for the user to accept or reject them: alive (${kind})`;
	const waiting = await pending();
	assert.deepStrictEqual({ waiting, started, asked: asked.slice(asked.indexOf('<background')), checked, kept, ended, isGone: await onDisk('alive') === last }, {
		waiting: ['alive: new'],
		started: [
			`Background command 1: running for T.\nCommand: ${command}\nLOG\nThe last lines of it (at most 50):\nepoch 1${changed('created')}`,
			'Background command 2: ended T ago with exit code 3. It ran for T.\nCommand: echo "no such data"; exit 3\nLOG\nThe last lines of it (at most 50):\nno such data' + changed('changed'),
		],
		asked: `<background_commands>\nBackground command 1: running for T. Command: ${command}\nBackground command 2: ended T ago with exit code 3. It ran for T. Command: echo "no such data"; exit 3\n</background_commands>\n\nHow is it going?`,
		checked: [
			`Background command 1: running for T.\nCommand: ${command}\nLOG\nThe last lines of it (at most 50):\nepoch 1${changed('changed')}`,
			'There is no background command 7. There are: 1, 2.',
		],
		kept: ['The user wants this command to go on.'],
		ended: [`Background command 1: stopped by request T ago. It ran for T.\nCommand: ${command}\nLOG\nThe last lines of it (at most 20):\nepoch 1${changed('changed')}`],
		isGone: true,
	});
	await vscode.commands.executeCommand('aiReview.rejectAll');
	assert.strictEqual(await exists(file('alive')), false);
}

/** What a command changes, creates and deletes waits for review, next to what waited before. */
async function commandChanges() {
	const names = ['one.txt', 'two.txt', 'gone.txt', 'mine.txt', 'made.txt'];
	const write = (/** @type {string} */ name, /** @type {string} */ content) => vscode.workspace.fs.writeFile(file(name), new TextEncoder().encode(content));
	await write('one.txt', 'a\nb\nc\nd\ne\n');
	await Promise.all(['two.txt', 'gone.txt', 'mine.txt'].map(name => write(name, `${name}\n`)));
	await write('change.js', `const fs = require('fs');
const wait = setInterval(() => {
	if (fs.existsSync('.nazar/tmp/go')) {
		clearInterval(wait);
		fs.writeFileSync('one.txt', fs.readFileSync('one.txt', 'utf8').replace('e\\n', 'E\\n'));
		fs.writeFileSync('two.txt', 'changed\\n');
		fs.writeFileSync('made.txt', 'made\\n');
		fs.rmSync('gone.txt');
	}
}, 50);`);
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Change files by a script', 'auto');
	// The command waits. What the user saves now is not its work.
	await until(async () => (await log('/log/claude')).at(-1).messages.at(-1).content.length === 1);
	const mine = await vscode.workspace.openTextDocument(file('mine.txt'));
	await new Promise(resolve => setTimeout(resolve, 1500));
	const edit = new vscode.WorkspaceEdit();
	edit.insert(mine.uri, new vscode.Position(0, 0), 'typed ');
	await vscode.workspace.applyEdit(edit);
	await mine.save();
	await write('.nazar/tmp/go', '');
	await done;
	const told = lastResults(await log('/log/claude')).at(-1);
	const waiting = await pending();
	await vscode.commands.executeCommand('aiReview.rejectFile', file('gone.txt'));
	const isBack = await onDisk('gone.txt');
	await vscode.commands.executeCommand('_aiAssist.restore', 0);
	assert.deepStrictEqual({ told, waiting, isBack, after: { pending: await pending(), files: await Promise.all(names.map(async name => await exists(file(name)) ? onDisk(name) : undefined)) } }, {
		told: 'Exit code 0.\n(no output)\nFiles that changed while this command ran. They wait for the user to accept or reject them: gone.txt (deleted), made.txt (created), one.txt (changed), two.txt (changed)',
		waiting: ['one.txt: 2 changes +2 -2', 'gone.txt: deleted 1', 'made.txt: new', 'two.txt: 1 changes +1 -1'],
		isBack: 'gone.txt\n',
		// What a command created stays when the user goes back, and goes on waiting.
		after: { pending: ['made.txt: new'], files: ['a\nb\nc\nd\ne\n', 'two.txt\n', 'gone.txt\n', 'typed mine.txt\n', 'made\n'] },
	});
	await vscode.commands.executeCommand('aiReview.rejectAll');
	await Promise.all(['one.txt', 'two.txt', 'gone.txt', 'mine.txt', 'change.js', '.nazar/tmp/go'].map(name => vscode.workspace.fs.delete(file(name))));
}

async function stop() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Never ends');
	await vscode.commands.executeCommand('aiAssist.stop');
	await done;
}

async function goBack() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'First change', 'edit');
	await vscode.commands.executeCommand('aiAssist.ask', 'Second change', 'edit');
	await vscode.commands.executeCommand('aiReview.acceptAll');
	const changed = { app: await onDisk('src/app.js'), extra: await exists(file('extra.txt')) };
	// The second message is the third entry: a question and an answer are before it.
	await vscode.commands.executeCommand('_aiAssist.restore', 2);
	const second = { app: await onDisk('src/app.js'), extra: await exists(file('extra.txt')), pending: await pending() };
	await vscode.commands.executeCommand('_aiAssist.restore', 0);
	assert.deepStrictEqual({ changed, second, first: { app: await onDisk('src/app.js'), pending: await pending() } }, {
		changed: { app: original.replace('Hello', 'Second'), extra: true },
		// The first change waited for review at that time, and does so again.
		second: { app: original.replace('Hello', 'First'), extra: false, pending: ['src/app.js: 1 changes +1 -1'] },
		first: { app: original, pending: [] },
	});

	// A file that was renamed after the edit goes back under the name that it has now.
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'First change', 'edit');
	await vscode.commands.executeCommand('aiReview.acceptAll');
	const rename = async (from, to) => {
		const edit = new vscode.WorkspaceEdit();
		edit.renameFile(file(from), file(to));
		assert.ok(await vscode.workspace.applyEdit(edit));
	};
	await rename('src/app.js', 'src/main.js');
	await vscode.commands.executeCommand('_aiAssist.restore', 0);
	const renamed = { old: await exists(file('src/app.js')), now: await onDisk('src/main.js') };
	await rename('src/main.js', 'src/app.js');
	assert.deepStrictEqual(renamed, { old: false, now: original });

	// An edit that was refused leaves nothing to go back to: what the user does in the file afterwards stays.
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Change nothing', 'edit');
	const before = await onDisk('README.md');
	await vscode.workspace.fs.writeFile(file('README.md'), new TextEncoder().encode('# Mine\n'));
	await until(async () => await text('README.md') === '# Mine\n');
	await vscode.commands.executeCommand('_aiAssist.restore', 0);
	const after = await onDisk('README.md');
	await vscode.workspace.fs.writeFile(file('README.md'), new TextEncoder().encode(before));
	await until(async () => await text('README.md') === before);
	assert.strictEqual(after, '# Mine\n');
}

/** Notebooks are read as the text of their file, and neither changed nor created. */
async function notebook() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	const before = await onDisk('analysis.ipynb');
	await vscode.commands.executeCommand('aiAssist.ask', 'Change the notebook', 'edit');
	const requests = await log('/log/claude');
	const [read] = lastResults(requests.slice(0, -1));
	const refusal = 'Notebooks (.ipynb) can be read here, but not changed or created. Tell the user what to change in the notebook.';
	assert.deepStrictEqual({
		read: read.split('\n').slice(0, 5),
		results: lastResults(requests),
		pending: await pending(),
		isUnchanged: await onDisk('analysis.ipynb') === before,
		isCreated: await exists(file('new.ipynb')),
	}, {
		read: [`analysis.ipynb — lines 1-${before.split('\n').length} of ${before.split('\n').length}`, '1\t{', '2\t "cells": [', '3\t  {', '4\t   "cell_type": "markdown",'],
		results: [refusal, refusal],
		pending: [],
		isUnchanged: true,
		isCreated: false,
	});

	// The box of the inline edit does not open in a cell, and nothing is sent.
	await vscode.window.showNotebookDocument(await vscode.workspace.openNotebookDocument(file('analysis.ipynb')));
	await vscode.commands.executeCommand('notebook.cell.edit');
	await until(async () => vscode.window.activeTextEditor?.document.uri.scheme === 'vscode-notebook-cell');
	const sent = (await log('/log/claude')).length;
	await vscode.commands.executeCommand('aiAssist.inlineEdit', 'Change it');
	assert.deepStrictEqual({ sent: (await log('/log/claude')).length - sent, pending: await pending() }, { sent: 0, pending: [] });
	await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

async function completion() {
	const config = vscode.workspace.getConfiguration('aiAssist');
	const requestsBefore = (await log('/log/claude')).length;
	const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file('README.md')));
	const end = editor.document.lineAt(editor.document.lineCount - 1).range.end;
	editor.selection = new vscode.Selection(end, end);
	await vscode.commands.executeCommand('type', { text: 'const ' });
	await new Promise(resolve => setTimeout(resolve, 1000));
	const requestsWhileOff = (await log('/log/claude')).length - requestsBefore;

	await config.update('completion.enabled', true, vscode.ConfigurationTarget.Global);
	await vscode.commands.executeCommand('type', { text: 'sum' });
	await until(async () => (await log('/log/claude')).length > requestsBefore);
	const request = (await log('/log/claude')).at(-1);
	await until(async () => {
		await vscode.commands.executeCommand('editor.action.inlineSuggest.commit');
		return editor.document.getText().includes('= a + b;');
	});
	await config.update('completion.enabled', undefined, vscode.ConfigurationTarget.Global);
	assert.deepStrictEqual({
		requestsWhileOff,
		text: editor.document.getText(),
		model: request.model,
		thinking: request.thinking,
		asked: request.messages[0].content,
	}, {
		requestsWhileOff: 0,
		text: '# Scratch project\nconst sum = a + b;',
		model: 'claude-haiku-5-5',
		thinking: { type: 'disabled' },
		asked: 'File: README.md (markdown)\n<before># Scratch project\nconst sum</before>\n<after></after>\nText to insert between them:',
	});
	await vscode.commands.executeCommand('workbench.action.files.revert');
}

async function localSearch() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Where is greet defined?', 'search', 'local:mock-local');
	const requests = await log('/log/openai');
	const results = requests[requests.length - 1].messages.filter((/** @type {any} */ message) => message.role === 'tool').map((/** @type {any} */ message) => message.content);
	assert.deepStrictEqual({
		rounds: requests.length,
		tools: requests[0].tools.map((/** @type {any} */ tool) => tool.function.name),
		system: requests[0].messages[0].role,
		userTurn: requests[0].messages[1].content.startsWith('[Mode: ask]'),
		results,
	}, {
		rounds: 3,
		tools: ['list_files', 'read_file', 'search', 'find_symbols', 'get_problems', 'mark', 'mark_important', 'check_command', 'record_decisions'],
		system: 'system',
		userTurn: true,
		results: [
			'src/app.js:1: function greet(name) {\nsrc/app.js:5: module.exports = { greet };',
			'Marked src/app.js:1-3.',
		],
	});

	// While that server does not answer, nothing goes to a provider that costs money and that the user did not choose.
	const config = vscode.workspace.getConfiguration('aiAssist');
	const before = (await log('/log/claude')).length;
	await config.update('local.baseUrl', 'http://127.0.0.1:9/v1', vscode.ConfigurationTarget.Global);
	await vscode.commands.executeCommand('aiAssist.ask', 'And who calls it?');
	await config.update('local.baseUrl', `${mock}/v1`, vscode.ConfigurationTarget.Global);
	assert.strictEqual((await log('/log/claude')).length, before);
}

const unknown = (/** @type {string} */ name) => `Unknown tool: ${name}`;

/** The mode the user picked last holds for the answer that is being written, for what waits, and for going on. */
async function modeOfEachMessage() {
	const modes = async () => (await log('/log/claude')).at(-1).messages.filter((/** @type {any} */ message) => typeof message.content === 'string' && message.role === 'user')
		.map((/** @type {any} */ { content }) => `${/^\[Mode: (\w+)\]/.exec(content)?.[1]}: ${content.split('\n').at(-1)}`);
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Take your time', 'run');
	await vscode.commands.executeCommand('aiAssist.ask', 'Tell me why', 'ask');
	await vscode.commands.executeCommand('aiAssist.ask', 'Then do it', 'auto');
	await answerCommand('run');
	await done;
	const joined = { results: lastResults(await log('/log/claude')), tools: (await log('/log/claude')).at(-1).tools.some((/** @type {any} */ tool) => tool.name === 'propose_edit') };

	await vscode.commands.executeCommand('aiAssist.newChat');
	const continued = [];
	for (const mode of ['auto', 'edit']) {
		const { done } = await sendAndArrive('Never ends', 'auto');
		// Goes back to the input box with the stop, and leaves its mode there.
		await vscode.commands.executeCommand('aiAssist.ask', 'Wait', mode);
		await vscode.commands.executeCommand('aiAssist.stop');
		await done;
		await vscode.commands.executeCommand('_aiAssist.continue');
		continued.push((await modes()).at(-1));
	}
	assert.deepStrictEqual({ joined, continued }, { joined: { results: ['Exit code 0.\n(no output)', 'USER [Mode: auto]\n\nTell me why\n\nThen do it'], tools: true }, continued: ['auto: Continue from where you stopped.', 'edit: Continue from where you stopped.'] });
}

/** The user is typing in the file that the AI changes: when to save is up to them, and the model learns that commands do not see its change yet. */
async function unsavedFile() {
	const document = await vscode.workspace.openTextDocument(file('src/app.js'));
	const editor = await vscode.window.showTextDocument(document);
	await editor.edit(edit => edit.insert(new vscode.Position(document.lineCount - 1, 0), '// mine\n'));
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Carry out the plan', 'auto');
	await answerCommand('skip');
	await done;
	const results = (await log('/log/claude')).slice(-3, -1).flatMap((/** @type {any} */ request) => lastResults([request]));
	const isDirty = document.isDirty;
	await vscode.commands.executeCommand('aiReview.rejectAll');
	await vscode.window.showTextDocument(document);
	await vscode.commands.executeCommand('workbench.action.files.revert');
	assert.deepStrictEqual({ results, isDirty, app: await text('src/app.js') }, {
		results: [
			'Applied to src/app.js (now lines 2-2). It waits for the user to accept or reject it. The user has unsaved changes in this file, so it is not saved: commands do not see the change until the user saves it.',
			'Exit code 0.\nHello 1',
		],
		isDirty: true,
		app: original,
	});
}

/** A file without text, such as most __init__.py, has nothing that an edit could replace. */
async function askMode() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Where is it', 'ask', 'claude:claude-opus-5-6');
	assert.deepStrictEqual({ results: lastResults(await log('/log/claude')), pending: await pending() }, { results: ['Marked src/app.js:1-3.', unknown('propose_edit'), unknown('run_command')], pending: [] });
}

async function planMode() {
	const files = async () => (await vscode.workspace.fs.readDirectory(file('.nazar/tmp'))).map(([name]) => name).sort();
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Plan the greeting', 'plan');
	await answerQuestion('Hi');
	await answerQuestion('Only my friends');
	await done;
	const requests = await log('/log/claude');
	const plan = `.nazar/tmp/${(await files())[1]}`;
	const second = plan.replace('.md', '_2.md');
	const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: file('').fsPath, encoding: 'utf8' });
	assert.deepStrictEqual({
		tools: requests.at(-1).tools.map((/** @type {any} */ tool) => tool.name).slice(5),
		answers: lastResults(requests.slice(0, -3)).slice(1),
		saved: requests.slice(-3).flatMap((/** @type {any} */ request) => lastResults([request])),
		name: /^\.nazar\/tmp\/plan_\d{4}-\d\d-\d\d\.md$/.test(plan),
		plan: await onDisk(plan),
		second: await onDisk(second),
		pending: await pending(),
		sneaky: await exists(file('sneaky.js')),
		status: status.includes('.nazar/tmp'),
	}, {
		tools: ['ask_user', 'save_plan', 'check_command', 'record_decisions'],
		answers: ['The user\'s answer: Hi', 'The user\'s answer: Only my friends', 'Invalid input: "options" must be a list of objects with the texts "label", "detail"', unknown('create_file')],
		saved: [`Saved as ${plan}.`, `Saved as ${plan}.`, `Saved as ${second}.`],
		name: true,
		plan: '# Plan\n\nSay Hi to all.\n',
		second: '# Other\n',
		pending: [],
		sneaky: false,
		status: false,
	});

	// Auto in the same conversation: it knows the plan and what was decided, changes and runs without a question, and asks before it pushes.
	const { done: carriedOut } = await sendAndArrive('Carry out the plan', 'auto');
	await answerCommand('skip');
	await carriedOut;
	const auto = await log('/log/claude');
	assert.deepStrictEqual({
		told: auto.at(-1).messages.findLast((/** @type {any} */ message) => String(message.content).startsWith('[Mode: auto]')).content.match(/<your_work_so_far>[^]*<\/your_work_so_far>/)[0],
		ran: lastResults(auto.slice(0, -1)),
		pushed: lastResults(auto),
		pending: await pending(),
	}, {
		told: `<your_work_so_far>\nRead: src/app.js\nAsked: Which greeting? The user decided: Hi\nAsked: For whom? The user decided: Only my friends\nSaved the plan in ${plan}\nSaved the plan in ${plan}\nSaved the plan in ${second}\n</your_work_so_far>`,
		ran: ['Exit code 0.\nHi 1'],
		pushed: ['The user did not let this command run. Go on without it, or say what you need it for.'],
		pending: ['src/app.js: 1 changes +1 -1'],
	});

	// What the user wrote into the plan stays: the next one goes into a file of its own.
	await vscode.workspace.fs.writeFile(file(second), new TextEncoder().encode('# Mine\n'));
	await (await sendAndArrive('Change the plan', 'plan')).done;
	const third = plan.replace('.md', '_3.md');
	assert.deepStrictEqual({
		isTold: lastResults(await log('/log/claude'))[0].startsWith(`Saved as ${third}. ${second} can have edits of the user`),
		second: await onDisk(second),
		third: await onDisk(third),
	}, { isTold: true, second: '# Mine\n', third: '# Changed\n' });
	await vscode.workspace.fs.delete(file(second));

	// Going back takes the plans away, too.
	await vscode.commands.executeCommand('_aiAssist.restore', 0);
	assert.deepStrictEqual({ files: await files(), app: await onDisk('src/app.js') }, { files: ['.gitignore'], app: original });

	// A message in place of an answer goes along, in the mode it was sent in.
	await vscode.commands.executeCommand('aiAssist.newChat');
	const seen = [];
	for (const mode of ['plan', 'ask']) {
		const { done } = await sendAndArrive('Ask me something', 'plan');
		await until(() => vscode.commands.executeCommand('_aiAssist.isAsking'));
		await vscode.commands.executeCommand('aiAssist.ask', 'Where is it', mode);
		await done;
		seen.push(lastResults(await log('/log/claude')).at(-1));
	}
	assert.deepStrictEqual(seen, ['USER [Mode: plan]\n\nWhere is it', 'USER [Mode: ask]\n\nWhere is it']);
}

async function runMode() {
	const isWindows = process.platform === 'win32';
	await vscode.workspace.fs.createDirectory(file('.nazar/tmp'));
	if (!isWindows) {
		symlinkSync('../../src', file('.nazar/tmp/linked').fsPath);
	}
	await vscode.commands.executeCommand('aiAssist.newChat');
	const { done } = await sendAndArrive('Try a script', 'run');
	await answerCommand('run');
	await done;
	const results = lastResults(await log('/log/claude'));
	const app = await onDisk('src/app.js');
	assert.deepStrictEqual({ results: results.filter((_, /** @type {number} */ index) => !isWindows || index !== 2), app, pending: await pending() }, {
		results: [
			'Wrote .nazar/tmp/try.js.',
			'name has to be a file within .nazar/tmp. This tool writes no other files.',
			...(isWindows ? [] : ['Tool failed: .nazar/tmp/linked/app.js cannot be written: it leads elsewhere through a symbolic link, or it is a settings file.']),
			unknown('propose_edit'),
			'Exit code 0.\ntried',
		],
		app: original,
		pending: [],
	});
	// In Auto such a file is written and used without a question, and does not wait for review either.
	await (await sendAndArrive('Try it by yourself', 'auto')).done;
	assert.deepStrictEqual({ results: lastResults(await log('/log/claude')), pending: await pending() }, { results: ['Wrote .nazar/tmp/try.js.', 'Exit code 0.\ntried'], pending: [] });
	await vscode.workspace.fs.delete(file('.nazar'), { recursive: true });
}

async function inlineEdit() {
	const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file('src/app.js')));
	editor.selection = new vscode.Selection(1, 0, 1, 5);
	await vscode.commands.executeCommand('aiAssist.inlineEdit', 'Say Hi instead of Hello');
	const after = editor.document.getText();
	const requests = await log('/log/claude');
	const sent = requests[requests.length - 1];
	await vscode.commands.executeCommand('aiReview.acceptAll');
	const accepted = editor.document.getText();
	// Typing after an accepted edit must leave nothing to reject.
	await vscode.commands.executeCommand('aiReview.rejectAll');
	assert.deepStrictEqual({
		after,
		accepted,
		kept: editor.document.getText(),
		selection: /<selection>\n(?<body>[\s\S]*?)\n<\/selection>/.exec(sent.messages[0].content)?.groups?.body,
		instruction: sent.messages[0].content.endsWith('Instruction: Say Hi instead of Hello'),
		tools: sent.tools,
	}, {
		after: original.replace(`'Hello '`, `'Hi '`),
		accepted: original.replace(`'Hello '`, `'Hi '`),
		kept: original.replace(`'Hello '`, `'Hi '`),
		selection: `\treturn 'Hello ' + name;`,
		instruction: true,
		tools: undefined,
	});

	// With another change above it in the file, the editor stays at the one that was asked for.
	editor.selection = new vscode.Selection(1, 0, 1, 0);
	await vscode.commands.executeCommand('_aiReview.applyEdit', file('src/app.js'), { range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 }, oldText: '', newText: '\t// Above\n', by: 'test' });
	editor.selection = new vscode.Selection(5, 0, 5, 0);
	await vscode.commands.executeCommand('aiAssist.inlineEdit', 'Say Hi here');
	const line = editor.selection.active.line;
	await vscode.commands.executeCommand('aiReview.rejectAll');
	assert.deepStrictEqual({ line, text: editor.document.getText() }, { line: 5, text: original.replace(`'Hello '`, `'Hi '`) });
}

async function rules() {
	const config = vscode.workspace.getConfiguration('aiAssist');
	const rulesFile = file('.nazar/rules.md');
	const sent = async () => {
		await vscode.commands.executeCommand('aiAssist.newChat');
		await vscode.commands.executeCommand('aiAssist.ask', 'Follow the rules', 'ask', 'claude:claude-opus-5-6');
		const requests = await log('/log/claude');
		const system = requests[requests.length - 1].system[1].text;
		return [...system.matchAll(/<(?:rules file="(?<file>[^"]*)"|global_rules)>\n(?<text>[\s\S]*?)\n<\/(?:global_)?rules>/g)].map(match => `${match.groups?.file ?? 'global'}: ${match.groups?.text.trim()}`);
	};
	const others = ['AGENTS.md: Use tabs.', '.cursor/rules/always.mdc: ---\nalwaysApply: true\n---\nNo semicolon wars.'];

	await vscode.commands.executeCommand('aiAssist.openProjectRules');
	const opened = vscode.window.activeTextEditor?.document.uri.toString();
	const onlyComment = await sent();
	const made = new TextDecoder().decode(await vscode.workspace.fs.readFile(rulesFile));
	await vscode.workspace.fs.writeFile(rulesFile, new TextEncoder().encode(`${made}Use spaces.\n`));
	await config.update('rules', 'Answer in Korean.\nBe short.', vscode.ConfigurationTarget.Global);
	const both = await sent();
	// The button does not write over what is there.
	await vscode.commands.executeCommand('aiAssist.openProjectRules');
	const kept = new TextDecoder().decode(await vscode.workspace.fs.readFile(rulesFile)).endsWith('Use spaces.\n');
	const ofProject = await Promise.resolve(config.update('rules', 'x', vscode.ConfigurationTarget.Workspace)).then(() => 'written', () => 'refused');
	await config.update('rules', undefined, vscode.ConfigurationTarget.Global);
	await vscode.workspace.fs.delete(rulesFile);
	await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

	assert.deepStrictEqual({ opened, onlyComment, both, kept, ofProject }, {
		opened: rulesFile.toString(),
		onlyComment: others,
		both: ['.nazar/rules.md: Use spaces.', ...others, 'global: Answer in Korean.\nBe short.'],
		kept: true,
		ofProject: 'refused',
	});
}

async function commitMessage() {
	const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: file('.').fsPath });
	const api = (await vscode.extensions.getExtension('vscode.git')?.activate()).getAPI(1);
	await until(async () => api.repositories.length > 0);
	const { inputBox } = api.repositories[0];
	const sent = async () => {
		const requests = await log('/log/claude');
		return requests[requests.length - 1].messages[0].content;
	};
	const part = (/** @type {string} */ content, /** @type {string} */ name) => new RegExp(`<${name}>\\n(?<body>[\\s\\S]*?)\\n?</${name}>`).exec(content)?.groups?.body;

	// Nothing is staged and there is no commit: all changes, and no example to follow.
	await vscode.commands.executeCommand('aiAssist.generateCommitMessage');
	const first = await sent();

	git('add', 'README.md');
	git('commit', '-q', '-m', 'docs: start');
	await vscode.workspace.fs.writeFile(file('README.md'), new TextEncoder().encode('# Staged\n'));
	git('add', 'README.md');
	await vscode.workspace.fs.writeFile(file('README.md'), new TextEncoder().encode('# Not staged\n'));
	const generated = inputBox.value;
	await vscode.commands.executeCommand('aiAssist.generateCommitMessage', api.repositories[0].rootUri);
	const second = await sent();

	// Notes of the user are for the model; what they write meanwhile stays.
	inputBox.value = 'closes #7';
	const source = new vscode.CancellationTokenSource();
	const running = vscode.commands.executeCommand('aiAssist.generateCommitMessage', api.repositories[0].rootUri, [], source.token);
	const requests = (await log('/log/claude')).length;
	await until(async () => (await log('/log/claude')).length > requests);
	source.cancel();
	await running;

	assert.deepStrictEqual({
		allChanges: part(first, 'files')?.split('\n').includes('src/app.js (new, not in the diff)'),
		noExample: part(first, 'message'),
		generated,
		files: part(second, 'files'),
		example: part(second, 'message'),
		diff: part(second, 'diff')?.split('\n').filter((/** @type {string} */ line) => /^[+-]/.test(line)),
		rules: second.includes('Use tabs.'),
		notesOfOwn: part(second, 'notes'),
		notes: part(await sent(), 'notes'),
		afterStop: inputBox.value,
	}, {
		allChanges: true,
		noExample: undefined,
		generated: 'Add a greeting\n\nIt says hi.',
		files: 'README.md',
		example: 'docs: start',
		diff: ['--- a/README.md', '+++ b/README.md', '-# Scratch project', '+# Staged'],
		rules: true,
		notesOfOwn: undefined,
		notes: 'closes #7',
		afterStop: 'closes #7',
	});
}

exports.run = async () => {
	const extension = vscode.extensions.getExtension('vscode.ai-assist');
	assert.ok(extension, 'AI Assist is not a built-in extension of this build');
	await extension.activate();
	const config = vscode.workspace.getConfiguration('aiAssist');
	await config.update('local.baseUrl', `${mock}/v1`, vscode.ConfigurationTarget.Global);
	await config.update('claude.models', ['claude-opus-5-6', 'claude-haiku-5-5'], vscode.ConfigurationTarget.Global);

	assert.strictEqual(vscode.workspace.getConfiguration('chat').get('disableAIFeatures'), true, 'the built-in AI features are not off by default');

	// The chosen model is kept in the state of the extension, which the editor reports back a moment later. After
	// two changes in a row the first one can come back for about 0.1 s, so a step that goes on at once with
	// another message does not come after one that changes the model.
	const steps = { claudeEdit, closedTabs, decideOneByOne, rejectFileAndAll, lookingAround, commands, protectedFiles, changedMeanwhile, emptyFile, backgroundCommands, commandChanges, messageWhileWorking, modeOfEachMessage, unsavedFile, stop, goBack, notebook, askMode, planMode, runMode, completion, localSearch, inlineEdit, rules, commitMessage, symbolMap, codeSummaries };
	const only = process.env.AI_ASSIST_E2E_ONLY?.split(',');
	for (const [name, step] of Object.entries(steps).filter(([name]) => !only || only.includes(name))) {
		await step();
		console.log(`[e2e] ok: ${name}`);
	}
};
