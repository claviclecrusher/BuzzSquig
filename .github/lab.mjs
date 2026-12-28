import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
const source = fs.readFileSync('extensions/ai-assist/src/commands.ts', 'utf8');
const start = /const powerShellStart = '(.*)';/.exec(source)[1];
const end = /const powerShellEnd = `([^`]*)`;/.exec(source)[1];
for (const command of ['Get-Item nope', 'nope --version', 'node -e "console.error(1)" 2>&1', 'node -e "console.error(1)"', 'node --version; Get-Item nope', 'npm --version', 'echo a && echo b',
	'node -e "process.exit(3)"', 'Write-Output "한글 \\"q\\" $(1+1)"', 'Write-Output ok', 'node -e "console.log(\'한글\')"', 'git status --short | Select-Object -First 1', 'Get-ChildItem | Select-String nothing', 'if (Test-Path nope) { 1 }', 'echo hi # comment', 'node -e "console.error(1)" 2>&1; no-such']) {
	const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${start}\n${command}\n${end}`], { encoding: 'utf8' });
	console.log(JSON.stringify([command, r.status, r.stdout, r.stderr]));
}
