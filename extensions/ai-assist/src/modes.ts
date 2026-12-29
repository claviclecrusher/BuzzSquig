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

/** Programs that delete, end or publish something, or act with other rights. */
const riskyPrograms = new Set([
	'rm', 'rmdir', 'unlink', 'shred', 'dd', 'truncate', 'mkfs', 'fdisk', 'parted', 'wipefs',
	'sudo', 'su', 'doas', 'pkexec', 'chown',
	'kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt', 'poweroff', 'systemctl', 'service', 'crontab', 'scancel',
	'ssh', 'scp', 'sftp', 'rsync', 'twine',
	// PowerShell and cmd
	'remove-item', 'ri', 'rd', 'del', 'erase', 'clear-content', 'format-volume', 'clear-disk', 'stop-process', 'spps', 'taskkill',
	'stop-computer', 'restart-computer', 'set-executionpolicy', 'invoke-expression', 'iex', 'diskpart',
]);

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
	/\bfind\b.*\s-delete\b/,
	/\b(?:npm|pnpm|yarn|cargo|gem|poetry|uv|vsce)\b.*\s(?:publish|unpublish)\b/,
	/\b(?:docker|podman)\b.*\s(?:prune|kill|push|down|rmi)\b/,
	/\bkubectl\b.*\s(?:delete|apply|drain)\b/,
	/\bterraform\b.*\s(?:apply|destroy)\b/,
	/\bgh\b.*\s(?:api|merge|create|delete|close|edit)\b/,
	/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b.*\|/i,
	// The same without a pipe, or by way of a file.
	/(?:\b(?:bash|sh|zsh|eval|source|python\d?|node|iex)\b|(?:^|\s)\.\s).*[<$]\(\s*(?:curl|wget)\b/,
	/\b(?:curl|wget)\b.*?([\w.-]+\.(?:sh|py|js|ps1))\b.*[;&|].*\b(?:bash|sh|zsh|source|python\d?|node|chmod)\b[^;&|]*\1/,
	// Ends what the user left running, such as a training
	/\btmux\b.*\skill-/,
	/\bscreen\b.*\s-X\s+(?:quit|kill)\b/,
	/\bfuser\b.*\s-\w*k/,
	/\b(?:conda|mamba|micromamba)\b.*\s(?:env\s+remove\b|remove\b.*\s--all\b)/,
	/\b(?:hf|huggingface-cli)\b.*\s(?:upload|upload-large-folder|delete)\b/,
	/\b(?:aws|gcloud|gsutil|az)\b.*[\s-]delete\b/,
	/\b(?:drop|truncate)\s+(?:table|database|schema)\b/i,
	/\b(?:rmtree|rmSync|unlinkSync|rmdirSync)\b|\bos\.(?:remove|unlink|rmdir|removedirs)\b|\.(?:rm|unlink|rmdir)\s*\(|(?:::|\.)Delete\(/,
];

/**
 * Whether `command` can do what cannot be undone, so that also Auto asks. It goes by the words of the command:
 * a script that deletes something is not recognized, and a mere mention of `rm` is taken for one.
 */
export function isRiskyCommand(command: string): boolean {
	// A line that goes on below is one command.
	const lines = command.replace(/[\\`]\r?\n/g, ' ').split(/\r?\n/);
	return lines.some(line => riskyUses.some(use => use.test(line)))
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
