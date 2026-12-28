/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// Runs in the extension host (see run.mjs). Drives AI Assist through its commands against the
// mock model server and checks what happens to the files.

const assert = require('assert');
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
	return new TextDecoder().decode(await vscode.workspace.fs.readFile(file(relative)));
}

/** What waits for review, one line for each file. */
async function pending() {
	const files = /** @type {any[]} */ (await vscode.commands.executeCommand('_aiReview.summary'));
	return files.map(entry => `${vscode.workspace.asRelativePath(vscode.Uri.from(entry.uri))}: ${entry.isNew ? 'new' : `${entry.hunks} changes +${entry.linesAdded} -${entry.linesRemoved}`}`);
}

/** @param {() => Promise<boolean | undefined>} condition */
async function until(condition) {
	for (let tries = 0; tries < 100; tries++) {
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
		beta: 'server-side-fallback-2026-07-01',
		tools: ['list_files:true', 'read_file:true', 'search:true', 'get_problems:true', 'propose_edit:true', 'create_file:true'],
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

async function localSearch() {
	await vscode.commands.executeCommand('aiAssist.newChat');
	await vscode.commands.executeCommand('aiAssist.ask', 'Where is greet defined?', 'search', 'local:mock-local');
	const requests = await log('/log/openai');
	const results = requests[requests.length - 1].messages.filter((/** @type {any} */ message) => message.role === 'tool').map((/** @type {any} */ message) => message.content);
	assert.deepStrictEqual({
		rounds: requests.length,
		tools: requests[0].tools.map((/** @type {any} */ tool) => tool.function.name),
		system: requests[0].messages[0].role,
		userTurn: requests[0].messages[1].content.startsWith('[Mode: search]'),
		results,
	}, {
		rounds: 3,
		tools: ['list_files', 'read_file', 'search', 'get_problems', 'mark'],
		system: 'system',
		userTurn: true,
		results: [
			'src/app.js:1: function greet(name) {\nsrc/app.js:5: module.exports = { greet };',
			'Marked src/app.js:1-3.',
		],
	});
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
}

exports.run = async () => {
	const extension = vscode.extensions.getExtension('vscode.ai-assist');
	assert.ok(extension, 'AI Assist is not a built-in extension of this build');
	await extension.activate();
	const config = vscode.workspace.getConfiguration('aiAssist');
	await config.update('local.baseUrl', `${mock}/v1`, vscode.ConfigurationTarget.Global);
	await config.update('claude.models', ['claude-opus-5-6'], vscode.ConfigurationTarget.Global);

	assert.strictEqual(vscode.workspace.getConfiguration('chat').get('disableAIFeatures'), true, 'the built-in AI features are not off by default');

	const steps = { claudeEdit, closedTabs, decideOneByOne, rejectFileAndAll, localSearch, inlineEdit };
	for (const [name, step] of Object.entries(steps)) {
		await step();
		console.log(`[e2e] ok: ${name}`);
	}
};
