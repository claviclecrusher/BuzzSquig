/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The modes of the chat, and what they need that works without the editor.

/**
 * `ask` answers, `plan` works out what is to be changed, `edit` proposes changes, `run` runs commands, and
 * `auto` changes and runs without waiting for the user. What each may use is in `toolsFor`.
 */
export type Mode = 'ask' | 'plan' | 'edit' | 'run' | 'auto';

export const modes: readonly Mode[] = ['ask', 'plan', 'edit', 'run', 'auto'];

/** A mode from the settings, a key binding or an older conversation, which knew `read` and `search` instead of `ask`. */
export function toMode(value: unknown): Mode {
	return value === 'read' || value === 'search' ? 'ask' : modes.find(mode => mode === value) ?? 'edit';
}

/** Programs that delete, overwrite, end or publish something, or act with other rights. */
const riskyPrograms = new Set([
	'rm', 'rmdir', 'unlink', 'shred', 'dd', 'truncate', 'mkfs', 'fdisk', 'parted', 'wipefs',
	'sudo', 'su', 'doas', 'pkexec', 'chown',
	'kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt', 'poweroff', 'systemctl', 'service', 'crontab', 'scancel',
	'ssh', 'scp', 'sftp', 'rsync', 'twine', 'ftp', 'nc', 'ncat', 'netcat',
	'rimraf', 'sponge', 'dropdb',
	// PowerShell and cmd
	'remove-item', 'ri', 'rd', 'del', 'erase', 'clear-content', 'format-volume', 'clear-disk', 'stop-process', 'spps', 'taskkill',
	'stop-computer', 'restart-computer', 'set-executionpolicy', 'invoke-expression', 'iex', 'diskpart',
	'move-item', 'copy-item', 'set-content', 'out-file', 'xcopy', 'robocopy',
]);

/** Starts the pattern of an argument that belongs to the program before it, not to the next command of the line. */
const within = /(?:\\.|"(?:\\.|[^"\\])*"|'[^']*'|[^"'\\;&|])*?/.source;

/** The same for programs that only do so with certain arguments. */
const riskyUses: readonly RegExp[] = [
	/\bgit\b.*\s(?:push|clean|restore|rebase|filter-branch|filter-repo|gc|prune|update-ref)\b/,
	/\bgit\b.*\sreset\b.*\s--(?:hard|merge|keep)\b/,
	/\bgit\b.*\s(?:checkout|switch)\b.*\s(?:--(?:\s|$)|\.(?:\s|$)|-f\b|--force\b|--discard-changes\b)/,
	// `git checkout a.py` and `git checkout HEAD src` throw away what is not committed, unlike `git checkout main`.
	/\bgit\b[^;&|]*\scheckout\b(?![^;&|]*\s(?:-[bBt]|--orphan|--track)\b)(?:\s+-[-\w=]+)*\s+(?!-)(?:[^\s;&|]+\s+(?!\d?>)[^\s;&|<-]|[^\s;&|]*(?:\/|\.(?!\d)\w+)(?:[\s;&|"']|$))/,
	/\bgit\b.*\s(?:branch|tag)\b.*\s(?:-[a-zA-Z]*[dD]\b|--delete\b)/,
	/\bgit\b.*\sstash\s+(?:drop|clear)\b/,
	/\bgit\b.*\sworktree\s+remove\b/,
	/\bgit\b.*\s(?:merge|cherry-pick|revert|am)\s+--(?:abort|quit)\b/,
	/\bgit\b.*\s(?:branch|tag)\b.*\s(?:-f|--force|-M|-C)\b/,
	/\bgit\b.*\scheckout\b.*\s--(?:ours|theirs)\b/,
	/\bgit\b.*\s(?:read-tree\b.*\s--reset|checkout-index\b.*\s(?:-\w*f|--force)|submodule\s+deinit|reflog\s+(?:expire|delete))\b/,
	/\bfind\b.*\s-delete\b/,
	/\b(?:npm|pnpm|yarn|cargo|gem|poetry|uv|vsce)\b.*\s(?:publish|unpublish)\b/,
	/\b(?:docker|podman)\b.*\s(?:prune|kill|push|down|rmi)\b/,
	/\b(?:docker|podman)(?:-compose)?(?:\s+(?:compose|container|-\S+(?:[ =]\S+\.ya?ml)?))*\s+(?:stop|restart)(?:\s|$)/,
	/\b(?:hadoop|hdfs)\b.*\s-rmr?\b/,
	/\bkubectl\b.*\s(?:delete|apply|drain)\b/,
	/\bterraform\b.*\s(?:apply|destroy)\b/,
	// Sends files or data
	new RegExp(`\\bcurl\\b${within}\\s-(?:[#\\dafgijklnpqsvGIJLMNORSVZ]*(?:[dFT]|X\\s*["']?(?:POST|PUT|PATCH|DELETE))|-(?:data|form|json|upload-file|request[\\s=]+["']?(?:POST|PUT|PATCH|DELETE)))`),
	new RegExp(`\\bwget\\b${within}\\s--(?:post|body|method)-?`),
	new RegExp(`\\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\\b${within}\\s-(?:body|form|infile|method\\s+["']?(?:post|put|patch|delete))\\b`, 'i'),
	/\baws\b.*\ss3\s+(?:cp|mv|sync)\b.*\ss3:\/\/\S*(?:\s+-.*)?$/,
	/\b(?:gsutil|gcloud\s+storage)\b.*\s(?:cp|mv|rsync)\b.*\sgs:\/\/\S*(?:\s+-.*)?$/,
	/\brclone\s+(?:copy|copyto|move|moveto|sync|delete|deletefile|purge|rmdirs?)\b/,
	/\baws\b.*\ss3\s+rb\b/,
	/\bdvc\b.*\s(?:push|gc)\b/,
	/\bhelm\b.*\s(?:uninstall|delete)\b/,
	/\bredis-cli\b.*\sflush(?:all|db)\b/i,
	/\bmlflow\b.*\s(?:gc|delete(?:-\w+)?)\b/,
	/\brequests\.(?:post|put|patch|delete)\(/,
	// Writes over files; what is added at the end takes nothing away.
	/(?<![\w.-]|\b(?:git|s3|gsutil|storage)\s+(?:-\S+\s+)*)(?:mv|cp)\s/,
	new RegExp(`\\bln\\b${within}\\s(?:-[a-zA-Z]*f|--force\\b)`),
	new RegExp(`\\bunzip\\b${within}\\s-[a-zA-Z]*o`),
	new RegExp(`\\bg?sed\\b${within}\\s(?:-[nEersuz]*i|--in-place)`),
	new RegExp(`\\b(?:perl|ruby)\\b${within}\\s-[pnlaw0]*i`),
	new RegExp(`\\b[gm]?awk\\b${within}\\s-i\\s*inplace\\b`),
	new RegExp(`\\bsort\\b${within}\\s(?:-[a-zA-Z]*o|--output\\b)`),
	new RegExp(`\\btar\\b${within}\\s--remove-files\\b`),
	new RegExp(`\\btee\\b(?!${within}\\s(?:-\\w*a|--append))(?!\\s+/dev/)`),
	/(?:^|[;&|({]|\/c)\s*(?:move|copy|mi|cpi|sc)\s/i,
	/\bgh\b.*\s(?:api|merge|create|delete|close|edit|comment|upload|secret|variable|workflow\s+run|cancel|rerun|sync)\b/,
	/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b.*\|/i,
	// The same without a pipe, or by way of a file.
	/(?:\b(?:bash|sh|zsh|eval|source|python\d?|node|iex)\b|(?:^|\s)\.\s).*[<$]\(\s*(?:curl|wget)\b/,
	/\b(?:curl|wget)\b.*?([\w.-]+\.(?:sh|py|js|ps1))\b.*[;&|].*\b(?:bash|sh|zsh|source|python\d?|node|chmod)\b[^;&|]*\1/,
	// Ends what the user left running, such as a training
	/\btmux\b.*\skill-/,
	/\btmux\b.*\s(?:respawn-(?:pane|window)\b.*\s-\w*k|send(?:-keys)?\b.*\s(?:C-|\^)[cdz\\])/i,
	/\bscreen\b.*\s-X\s+(?:quit|kill)\b/,
	/\bfuser\b.*\s-\w*k/,
	/\bray\s+stop\b|\bscontrol\s+(?:requeue(?:hold)?|suspend)\b/,
	/\b(?:conda|mamba|micromamba)\b.*\s(?:env\s+remove\b|remove\b.*\s--all\b)/,
	/\bwandb\b.*\s(?:sync|delete|artifact\s+put)\b/,
	/\b(?:hf|huggingface-cli)\b.*\s(?:upload|upload-large-folder|delete)\b/,
	/\b(?:aws|gcloud|gsutil|az)\b.*[\s-]delete\b/,
	/\b(?:drop|truncate)\s+(?:table|database|schema)\b|\bdelete\s+from\s/i,
	/\b(?:rmtree|rmSync|unlinkSync|rmdirSync)\b|\bos\.(?:remove|unlink|rmdir|removedirs)\b|\.(?:rm|unlink|rmdir)\s*\(|(?:::|\.)Delete\(/,
	/\bos\.(?:rename|replace|renames|truncate|kill|killpg)\(|\bshutil\.(?:move|copy|copy2|copyfile|copytree)\(|\b(?:writeFile|rename|truncate|copyFile)(?:Sync)?\(|\.write_(?:text|bytes)\(/,
	// `open('a.py', 'w')`
	/\bopen\([^()\n]*,\s*(?:mode\s*=\s*)?\\?["'](?:[wx]|r[bt]?\+)[bt+]*\\?["']/,
];

/** Runs a text it is given as a command. */
const runsText = /\b(?:ba|z|da)?sh\b(?:\s+-\S+)*(?:\s+-\w*c\b|[^\n]*<<)|\beval\b|\bcmd(?:\.exe)?\s+\/c\b|\b(?:powershell|pwsh)\b/i;

/** `command` without the texts in it, where a `>` is no redirection: what is in quotes, comments, and the lines handed to a program. */
function withoutTexts(command: string): string {
	return runsText.test(command) ? command : command
		.replace(/(?<start><<-?\s*(?<quote>["']?)(?<end>\w+)\k<quote>[^\n]*\n)(?:[\s\S]*?\n)??\s*\k<end>(?=\s|$)/g, '$<start>')
		.replace(/\\.|"(?:\\.|[^"\\])*"|'[^']*'|(?<=^|\s)#.*/gm, text => /^".*(?:\$\(|`)/s.test(text) ? text : '""');
}

/** Whether `command` sends its output to a file from its start on. */
function redirects(command: string): boolean {
	return /(?<![-=>])>(?:\||&(?![\d-]))?\s*(?![>&(=|\s]|\/dev\/(?:null|stdout|stderr|tty)\b|\$null\b|nul\b)\S/i.test(withoutTexts(command));
}

/**
 * Whether `command` can do what cannot be undone, or sends something away, so that also Auto asks. It goes by the words of the command:
 * a script that deletes something is not recognized, and a mere mention of `rm` is taken for one.
 */
export function isRiskyCommand(command: string): boolean {
	// A line that goes on below is one command.
	const lines = command.replace(/[\\`]\r?\n/g, ' ').split(/\r?\n/);
	return redirects(command) || lines.some(line => riskyUses.some(use => use.test(line)))
		|| command.split(/[\s"'`;&|(){}<>=,]+/).some(word => {
			// With its folder, as in /bin/rm, or escaped to go around an alias, as in \rm.
			const name = word.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
			return riskyPrograms.has(name) || name.startsWith('mkfs.');
		});
}

/** The path below `.nazar/tmp` that `name` means, and undefined when it leads elsewhere. */
export function tempPath(name: string): string | undefined {
	const parts = name.trim().replace(/\\/g, '/').replace(/^(?:\.\/)?\.nazar\/tmp\//, '').split('/').filter(part => part && part !== '.');
	return !parts.length || /^\s*(?:[\\/]|[a-zA-Z]:)/.test(name) || /[\\/]\s*$/.test(name) || parts.includes('..') ? undefined : parts.join('/');
}

/** The name of the plan file number `count` of a day. */
export function planName(date: Date, count: number): string {
	const two = (value: number) => String(value).padStart(2, '0');
	return `plan_${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}${count > 1 ? `_${count}` : ''}.md`;
}
