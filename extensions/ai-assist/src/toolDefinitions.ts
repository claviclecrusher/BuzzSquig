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
		description: `Read a file: its lines, each prefixed with its number and a tab. Shows the text as it is in the editor, unsaved changes and edits waiting for review included. Pass the lines you need when you know them, such as from the symbol map, find_symbols or search. At most ${maxReadLines} lines a call, and lines over ${maxLineLength} characters are cut; pass a line range for the rest of a longer file. A notebook (.ipynb) comes as the JSON of its file, as it was last saved.`,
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
		description: 'Search the text of the workspace files. Returns matching lines as path:line: text. Case is ignored unless the query has an upper-case letter. Files the project ignores (.gitignore) are not searched.',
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
		description: 'Look up classes, methods and top-level functions of the project by name or by words of their name and summary, or list those of a file or folder (of a large folder its files): where each is, its parameters, what a class extends and which classes its fields hold. For a class with exactly the name it also tells which classes extend and hold it. Quicker than search for finding a definition or how classes relate. Covers Python, JavaScript, TypeScript, C, C++, Java, Go and Rust as saved on disk. Classes are matched by name, so a relation can be missing; a base class of another file of the project has that file in parentheses.',
		input_schema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'The name or a part of it, such as "GPT" or "GPT.forward", or a few words that the name and the summary have, such as "lr scheduler", in English. Leave it out to list everything in path.' },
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
		description: 'Change a file: replace one passage with new text. The change is applied at once and shown to the user, who accepts or rejects it. To delete text pass an empty replace; to insert, include a neighbouring line in find and repeat it in replace. Notebooks (.ipynb) cannot be changed.',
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
		description: 'Create a new file with the given content. Fails when the file exists. The user can reject it, which deletes the file. Notebooks (.ipynb) cannot be created.',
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

const commandTool: ToolDefinition = {
	name: 'run_command',
	description: 'Run a shell command in the workspace, such as a test, a build, a linter or git, and get its output and exit code. The user can be asked before it runs and can say no. Edits made before are saved, so the command sees them. Each call starts a new shell in the folder of the current project: cd and variables do not carry over, so chain with the shell what belongs together. Nobody can answer prompts of the command. Do not use it to read, search or change files (the user reviews changes made by a command too, but without your reasons). Set background for what runs long or does not end by itself, such as a training run, a dev server or a watcher; do not use & or nohup for that.',
	input_schema: {
		type: 'object',
		properties: {
			command: { type: 'string', description: 'The command line.' },
			background: { type: 'boolean', description: 'Let the command go on in the background. The call returns after a few seconds with a number for check_command and stop_command, and what it printed until then. Default false.' },
			timeout_seconds: { type: 'integer', description: `When to end the command if it still runs. Default 120, at most ${maxCommandSeconds}. Not for background commands: they have no limit.` },
			folder: { type: 'string', description: 'Folder to run in, relative to the workspace. Default: the folder of the current project.' },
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

/** For the comparison view: what the model found about a rule. */
const reportRuleTool: ToolDefinition = {
	name: 'report_rule',
	description: 'Report what you found about one rule: its blocks, each with the code that belongs to it and whether that code keeps to the rule. Call it once for each rule you were given, as soon as you are done with that rule. Another call for the same rule takes the place of the earlier one.',
	input_schema: {
		type: 'object',
		properties: {
			rule: { type: 'integer', description: 'The number of the rule.' },
			blocks: {
				type: 'array',
				description: 'One block for each separate thing that the rule asks for in the code. Empty when the rule is not about the code of the project.',
				items: {
					type: 'object',
					properties: {
						title: { type: 'string', description: 'What the code has to do for the rule, in one short sentence, in the language of the rule. For a rule that asks for one thing this can be close to the rule itself.' },
						verdict: { type: 'string', description: '"kept": the code does what the title says. "broken": it does not, or only in part. "unclear": the code alone does not tell.' },
						reason: { type: 'string', description: 'Why, in one short sentence in the language of the rule: for "broken" what is wrong, for "unclear" what would have to be known. Leave it empty for "kept" when the code speaks for itself.' },
						places: { type: 'string', description: 'The code, one place on each line as path:first-last, such as "src/train.py:12-14". Only the lines that matter: usually a few, at most a function. When code that the rule asks for is missing, the place where it belongs.' },
					},
					required: ['title', 'verdict', 'reason', 'places'],
					additionalProperties: false,
				},
			},
		},
		required: ['rule', 'blocks'],
		additionalProperties: false,
	},
};

/** The tools to check the rules with: none of them changes anything. */
export const ruleCheckTools: readonly ToolDefinition[] = [...readTools.filter(({ name }) => name !== 'get_problems'), reportRuleTool];

/** The most places that are recommended at once. */
export const maxRecommended = 10;

const recommendTool: ToolDefinition = {
	name: 'recommend_code',
	description: 'Show the user the important code that you recommend, to choose from. Call it once, with all of it. Another call takes the place of the earlier one.',
	input_schema: {
		type: 'object',
		properties: {
			places: {
				type: 'array',
				description: `At most ${maxRecommended} places, the most important first. Empty when there is nothing important that is not marked yet.`,
				items: {
					type: 'object',
					properties: {
						place: { type: 'string', description: 'The lines, as path:first-last, such as "src/train.py:12-14".' },
						title: { type: 'string', description: 'What the code computes, in a few words.' },
						reason: { type: 'string', description: 'Why it is important in this project, in one short sentence.' },
					},
					required: ['place', 'title', 'reason'],
					additionalProperties: false,
				},
			},
		},
		required: ['places'],
		additionalProperties: false,
	},
};

/** The tools to recommend important code with: none of them changes anything. */
export const recommendTools: readonly ToolDefinition[] = [...readTools.filter(({ name }) => name !== 'get_problems'), recommendTool];

const conflictTool: ToolDefinition = {
	name: 'propose_merge',
	description: 'Propose what takes the place of one conflict. Call it once for each conflict. Another call for the same conflict takes the place of the earlier one.',
	input_schema: {
		type: 'object',
		properties: {
			conflict: { type: 'integer', description: 'The number of the conflict.' },
			explanation: { type: 'string', description: 'What each side changed here and why they collide, in one or two short sentences.' },
			take: { type: 'string', description: '"text": the lines in text take the place of the conflict. "mine" or "remote": that side is taken as it is. For a conflict about a whole file only "mine" or "remote", which deletes the file when that side deleted it.' },
			text: { type: 'string', description: 'The merged lines, complete and with their indentation, without the lines around the conflict and without markers. Empty unless take is "text".' },
			reason: { type: 'string', description: 'What the proposal takes from which side and why, in one short sentence. Say here when you are not sure.' },
		},
		required: ['conflict', 'explanation', 'take', 'text', 'reason'],
		additionalProperties: false,
	},
};

const breakTool: ToolDefinition = {
	name: 'report_break',
	description: 'Report code outside of the conflicts that git merges without a question but that does not work in the merged project, with the change that repairs it. One call for each place.',
	input_schema: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'The file, as the tools give it.' },
			find: { type: 'string', description: 'The exact text to replace, copied from read_file without the line numbers, as whole lines. It must occur exactly once in the file, outside of its conflicts.' },
			replace: { type: 'string', description: 'The text to put in its place.' },
			problem: { type: 'string', description: 'What goes wrong after the merge, and which change of which side causes it, in one or two short sentences.' },
			reason: { type: 'string', description: 'What the change does about it, in one short sentence.' },
		},
		required: ['path', 'find', 'replace', 'problem', 'reason'],
		additionalProperties: false,
	},
};

const mergeSummaryTool: ToolDefinition = {
	name: 'summarize_merge',
	description: 'Tell the user what the two sides changed. Call it once, before you propose anything.',
	input_schema: {
		type: 'object',
		properties: {
			mine: { type: 'string', description: 'What the user changed and what for, in one or two short sentences.' },
			remote: { type: 'string', description: 'What the remote changed and what for, in one or two short sentences.' },
			judgement: { type: 'string', description: 'Whether both can be kept, and where the user has to look closely, in one or two short sentences.' },
		},
		required: ['mine', 'remote', 'judgement'],
		additionalProperties: false,
	},
};

/** The tools to merge with. Those that look things up look in the merged project, not in the files on disk. */
export const mergeTools: readonly ToolDefinition[] = [
	...readTools.filter(({ name }) => ['list_files', 'read_file', 'search'].includes(name)).map(tool => tool.name !== 'read_file' ? tool : {
		...tool, description: `Read a file of the merged project: its lines, each prefixed with its number and a tab. Conflicts are in it with the markers <<<<<<< mine, ======= and >>>>>>> remote. At most ${maxReadLines} lines a call; pass a line range for the rest of a longer file.`,
	}),
	mergeSummaryTool, conflictTool, breakTool,
];

/** What the model can do in a mode. A tool that is not in the list is refused, whatever the model tries. */
export function toolsFor(mode: Mode, withCommands: boolean): ToolDefinition[] {
	const look = withCommands ? [checkCommandTool] : [];
	const run = withCommands ? [commandTool, checkCommandTool, stopCommandTool] : [];
	switch (mode) {
		case 'ask': return [...readTools, markTool, importantTool, ...look, decisionTool];
		case 'plan': return [...readTools, askTool, savePlanTool, ...look, decisionTool];
		case 'edit': return [...readTools, ...editTools, importantTool, ...look, decisionTool];
		case 'run': return [...readTools, tempFileTool, ...run, decisionTool];
		case 'auto': return [...readTools, ...editTools, importantTool, tempFileTool, ...run, decisionTool];
	}
}
