/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { maxCommandSeconds } from './commands';
import { ToolDefinition } from './model';
import { Mode } from './modes';
import { tempFolder } from './tempFiles';

// What the model is told about the tools of tools.ts, and which of them it has in a mode.

export const maxReadLines = 2000;
export const maxLineLength = 2000;
/** What fits in a line next to a change. */
const reasonLength = 80;
export const defaultOutputLines = 50;
export const maxOutputLines = 1000;
export const maxWaitSeconds = 600;

const readTools: ToolDefinition[] = [
	{
		name: 'list_files',
		description: 'List files of the workspace, as paths relative to it. Files the project ignores (.gitignore) are left out.',
		input_schema: {
			type: 'object',
			properties: {
				pattern: { type: 'string', description: 'Glob such as "src/**/*.ts". Default: every file.' },
			},
			required: [],
			additionalProperties: false,
		},
	},
	{
		name: 'read_file',
		description: `Read a file: its lines, each prefixed with its number and a tab. Shows the text as it is in the editor, unsaved changes and edits waiting for review included. At most ${maxReadLines} lines a call, and lines over ${maxLineLength} characters are cut; pass a line range for the rest of a longer file. A notebook (.ipynb) comes as numbered cells with their lines and the text they printed, not as JSON; start_line and end_line then count cells.`,
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path relative to the workspace.' },
				start_line: { type: 'integer', description: 'First line, from 1. Default 1.' },
				end_line: { type: 'integer', description: 'Last line, inclusive. Default: the end of the file.' },
			},
			required: ['path'],
			additionalProperties: false,
		},
	},
	{
		name: 'search',
		description: 'Search the text of the workspace files. Returns matching lines as path:line: text. Case is ignored unless the query has an upper-case letter. Files the project ignores (.gitignore) are not searched. In notebooks (.ipynb) it finds lines of the JSON; use read_file to see the cells.',
		input_schema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Text to find, or a regular expression (ripgrep syntax) when is_regex is true.' },
				is_regex: { type: 'boolean', description: 'Treat query as a regular expression. Default false.' },
				include: { type: 'string', description: 'Glob of the files to search, such as "**/*.py". Default: every file.' },
			},
			required: ['query'],
			additionalProperties: false,
		},
	},
	{
		name: 'find_symbols',
		description: 'Look up classes, methods and top-level functions of the project by name (or by a word of their summary, where they have one), or list those of a file or folder: where each is, its parameters, what a class extends and which classes its fields hold. For a class with exactly the name it also tells which classes extend and hold it. Quicker than search for finding a definition or how classes relate. Covers Python, JavaScript, TypeScript, C, C++, Java, Go and Rust as saved on disk. Classes are matched by name, so a relation can be missing; a base class of another file of the project has that file in parentheses.',
		input_schema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'The name or a part of it, such as "GPT" or "GPT.forward", or one word of a summary. Leave it out to list everything in path.' },
				path: { type: 'string', description: 'Only symbols of this file or folder.' },
			},
			required: [],
			additionalProperties: false,
		},
	},
	{
		name: 'get_problems',
		description: 'The errors and warnings the editor reports (compilers, type checkers, linters), for one file or for the whole workspace. Use it after edits to see whether they introduced problems.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'File to report on. Default: every file with problems.' },
			},
			required: [],
			additionalProperties: false,
		},
	},
];

/** Comes last, when the model has written the change. */
const reasonProperty = {
	type: 'string' as const,
	description: `Why this change, for the user, who reads it in a bubble next to the change while deciding about it. One short line in plain text, at most about ${reasonLength} characters, in the language the user writes in. Say why it is needed or what goes wrong without it, not what the change does: the user sees that. It is not part of the file and does not take the place of a code comment.`,
};

/** Leads from a decision in the AI view to what was done for it. */
const decisionProperty = {
	type: 'string' as const,
	description: 'The id of the decision that this carries out, from record_decisions. Leave it out when there is none.',
};

const editTools: ToolDefinition[] = [
	{
		name: 'propose_edit',
		description: 'Change a file: replace one passage with new text. The change is applied at once and shown to the user, who accepts or rejects it. To delete text pass an empty replace; to insert, include a neighbouring line in find and repeat it in replace. In a notebook (.ipynb) it changes text within one cell; the outputs stay until the cell is run again.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path relative to the workspace.' },
				find: { type: 'string', description: 'The exact text to replace, copied from read_file without the line numbers. It must occur exactly once in the file: include enough lines to make it unique.' },
				replace: { type: 'string', description: 'The text to put in its place.' },
				reason: reasonProperty,
				decision: decisionProperty,
			},
			required: ['path', 'find', 'replace', 'reason'],
			additionalProperties: false,
		},
	},
	{
		name: 'create_file',
		description: 'Create a new file with the given content. Fails when the file exists. The user can reject it, which deletes the file. The content of a notebook (.ipynb) is its JSON.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path relative to the workspace.' },
				content: { type: 'string', description: 'The whole content of the file.' },
				reason: reasonProperty,
				decision: decisionProperty,
			},
			required: ['path', 'content', 'reason'],
			additionalProperties: false,
		},
	},
];

const notebookTools: ToolDefinition[] = [
	{
		name: 'insert_cell',
		description: 'Add a cell to a notebook (.ipynb). The user can reject it, which removes it. The cells after it get the next number.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path of the notebook, relative to the workspace.' },
				after_cell: { type: 'integer', description: 'The number of the cell it comes after, from read_file. 0 puts it at the top.' },
				kind: { type: 'string', description: '"code" or "markdown".' },
				content: { type: 'string', description: 'The text of the cell.' },
				reason: reasonProperty,
				decision: decisionProperty,
			},
			required: ['path', 'after_cell', 'kind', 'content', 'reason'],
			additionalProperties: false,
		},
	},
	{
		name: 'delete_cell',
		description: 'Remove a cell from a notebook (.ipynb). Until the user accepts that, the cell stays in its place without text, so the numbers of the others do not change.',
		input_schema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Path of the notebook, relative to the workspace.' },
				cell: { type: 'integer', description: 'The number of the cell, from read_file.' },
				first_line: { type: 'string', description: 'The first line of the cell, to make sure it is the right one.' },
				reason: reasonProperty,
				decision: decisionProperty,
			},
			required: ['path', 'cell', 'first_line', 'reason'],
			additionalProperties: false,
		},
	},
];

const commandTool: ToolDefinition = {
	name: 'run_command',
	description: 'Run a shell command in the workspace, such as a test, a build, a linter or git, and get its output and exit code. The user can be asked before it runs and can say no. Edits made before are saved, so the command sees them. Each call starts a new shell in the workspace folder: cd and variables do not carry over, so chain with the shell what belongs together. Nobody can answer prompts of the command. Do not use it to read, search or change files (changes made by a command cannot be reviewed). Set background for what runs long or does not end by itself, such as a training run, a dev server or a watcher; do not use & or nohup for that.',
	input_schema: {
		type: 'object',
		properties: {
			command: { type: 'string', description: 'The command line.' },
			background: { type: 'boolean', description: 'Let the command go on in the background. The call returns after a few seconds with a number for check_command and stop_command, and what it printed until then. Default false.' },
			timeout_seconds: { type: 'integer', description: `When to end the command if it still runs. Default 120, at most ${maxCommandSeconds}. Not for background commands: they have no limit.` },
			folder: { type: 'string', description: 'Folder to run in, relative to the workspace. Default: the workspace folder.' },
			decision: decisionProperty,
		},
		required: ['command'],
		additionalProperties: false,
	},
};

const checkCommandTool: ToolDefinition = {
	name: 'check_command',
	description: 'See how a background command is doing: whether it still runs, its exit code, and the end of its output. Commands go on after your answer and over restarts of the editor; the user message lists them. Do not call it again and again to watch a long run: say how it stands and that the user can ask again.',
	input_schema: {
		type: 'object',
		properties: {
			id: { type: 'integer', description: 'The number of the background command.' },
			lines: { type: 'integer', description: `How many lines of the end of the output to return. Default ${defaultOutputLines}, at most ${maxOutputLines}.` },
			wait_seconds: { type: 'integer', description: `Wait up to this long for the command to end before looking. Default 0, at most ${maxWaitSeconds}.` },
		},
		required: ['id'],
		additionalProperties: false,
	},
};

const stopCommandTool: ToolDefinition = {
	name: 'stop_command',
	description: 'End a background command with everything it started. It gets an interrupt first, as from Ctrl+C, and a few seconds to finish. The user is asked before, unless you started it for the current message.',
	input_schema: {
		type: 'object',
		properties: {
			id: { type: 'integer', description: 'The number of the background command.' },
		},
		required: ['id'],
		additionalProperties: false,
	},
};

const markTool: ToolDefinition = {
	name: 'mark',
	description: 'Highlight a range of lines for the user and list it in the chat, with a short note saying why it is relevant. Call it once for each place you found.',
	input_schema: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path relative to the workspace.' },
			start_line: { type: 'integer', description: 'First line, from 1.' },
			end_line: { type: 'integer', description: 'Last line, inclusive.' },
			note: { type: 'string', description: 'One short sentence: what is here.' },
		},
		required: ['path', 'start_line', 'end_line', 'note'],
		additionalProperties: false,
	},
};

const askTool: ToolDefinition = {
	name: 'ask_user',
	description: 'Let the user decide one open point of the plan. They see the question with a button for each option, and can also write an answer of their own. The call returns their answer. One call for each point; ask points that do not depend on each other in the same turn.',
	input_schema: {
		type: 'object',
		properties: {
			question: { type: 'string', description: 'The point to decide, as one short question.' },
			explanation: { type: 'string', description: 'What is unclear in the request and why it matters here, in one to three sentences, with the places in the code as path:line.' },
			options: {
				type: 'array',
				description: 'Two to four options that exclude each other. The one you recommend comes first.',
				items: {
					type: 'object',
					properties: {
						label: { type: 'string', description: 'The option in a few words.' },
						detail: { type: 'string', description: 'What it leads to, in one sentence, with its drawback if it has one. Say here when you recommend it, and why.' },
					},
					required: ['label', 'detail'],
					additionalProperties: false,
				},
			},
		},
		required: ['question', 'explanation', 'options'],
		additionalProperties: false,
	},
};

const savePlanTool: ToolDefinition = {
	name: 'save_plan',
	description: `Save the plan as a Markdown file in ${tempFolder}. It replaces the plan saved before in this conversation, so pass the whole plan each time. The file name comes from the editor.`,
	input_schema: {
		type: 'object',
		properties: {
			content: { type: 'string', description: 'The whole plan in Markdown.' },
			new_plan: { type: 'boolean', description: 'True when this is about another request than the plan saved before in this conversation, which then stays as it is. Default false.' },
		},
		required: ['content'],
		additionalProperties: false,
	},
};

const tempFileTool: ToolDefinition = {
	name: 'write_temp_file',
	description: `Write a temporary file, such as a script to run, into ${tempFolder} in the workspace. It replaces a file of that name. Nothing outside that folder can be written. git ignores the folder.`,
	input_schema: {
		type: 'object',
		properties: {
			name: { type: 'string', description: `Name of the file, or its path within ${tempFolder}.` },
			content: { type: 'string', description: 'The whole content of the file.' },
		},
		required: ['name', 'content'],
		additionalProperties: false,
	},
};

const importantTool: ToolDefinition = {
	name: 'mark_important',
	description: 'Mark a range of lines as important code of the project. The structure view of the editor, a block diagram of the folders, files and classes, and the algorithm view, a list of only such code, always show the code marked there. Only when the user asks for it: to mark, pick or choose important or core code. The user confirms each mark. Call it once for each place, with the lines that matter (at most a function, usually fewer) rather than whole classes.',
	input_schema: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path relative to the workspace.' },
			start_line: { type: 'integer', description: 'First line, from 1.' },
			end_line: { type: 'integer', description: 'Last line, inclusive.' },
			note: { type: 'string', description: 'A few words on what the code does; shown next to it.' },
		},
		required: ['path', 'start_line', 'end_line', 'note'],
		additionalProperties: false,
	},
};

const decisionTool: ToolDefinition = {
	name: 'record_decisions',
	description: 'Show the user in the AI view what you decided and the reasons it rests on, as blocks joined by arrows. It is a log: it changes nothing in the project and needs no answer. When a decision counts is in your instructions. One reason can support several decisions, and a decision can have several reasons. Later calls for the same message can name reasons from earlier ones without giving them again.',
	input_schema: {
		type: 'object',
		properties: {
			reasons: {
				type: 'array',
				description: 'The reasons that are new. Empty when the decisions rest on earlier ones.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'A short name: r1, r2 and so on.' },
						text: { type: 'string', description: 'One fact in one short sentence: what you found in the code, what a command printed, what the user or a rule asks for.' },
						source: { type: 'string', description: 'Where it comes from: path:line for code, the path of the file for a rule, the command for its output. Leave it out for what the user said or what is general knowledge.' },
					},
					required: ['id', 'text'],
					additionalProperties: false,
				},
			},
			decisions: {
				type: 'array',
				description: 'What you decided.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'A short name: d1, d2 and so on.' },
						text: { type: 'string', description: 'The decision in one short sentence. When you decided against something, say against what.' },
						reasons: { type: 'string', description: 'The ids of the reasons it rests on, separated by commas, such as "r1, r3". At least one.' },
					},
					required: ['id', 'text', 'reasons'],
					additionalProperties: false,
				},
			},
		},
		required: ['reasons', 'decisions'],
		additionalProperties: false,
	},
};

/** What the model can do in a mode. A tool that is not in the list is refused, whatever the model tries. */
export function toolsFor(mode: Mode, withCommands: boolean): ToolDefinition[] {
	const look = withCommands ? [checkCommandTool] : [];
	const run = withCommands ? [commandTool, checkCommandTool, stopCommandTool] : [];
	switch (mode) {
		case 'ask': return [...readTools, markTool, importantTool, ...look, decisionTool];
		case 'plan': return [...readTools, askTool, savePlanTool, ...look, decisionTool];
		case 'edit': return [...readTools, ...editTools, ...notebookTools, importantTool, ...look, decisionTool];
		case 'run': return [...readTools, tempFileTool, ...run, decisionTool];
		case 'auto': return [...readTools, ...editTools, ...notebookTools, importantTool, tempFileTool, ...run, decisionTool];
	}
}
