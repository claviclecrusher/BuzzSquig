import * as cp from 'child_process';
import { ILogger } from '../common/logger';
import { isWindows } from '../common/platform';
import SSHConfiguration, { type HostConfiguration } from './sshConfig';
import SSHDestination from './sshDestination';

/**
 * Split a ProxyCommand value into argv tokens.
 *
 * ssh-config v5.0.0 reassembles ProxyCommand's value into a single string (to
 * preserve quoting across the param boundary), but the spawn code expects
 * individual argv tokens. Calling `[].concat(someString)` does NOT split the
 * string — it wraps it, so `spawn()` ends up receiving the whole command
 * line as the executable path and fails with ENOENT. See
 * https://github.com/jeanp413/open-remote-ssh/issues/271 and
 * https://github.com/jeanp413/open-remote-ssh/issues/273.
 *
 * This helper mirrors OpenSSH's own ProxyCommand tokenization:
 * - whitespace separates tokens (outside quotes)
 * - double quotes group a single token
 * - backslash escapes the next character (on non-Windows platforms)
 *
 * On Windows, backslash is the path separator and is NOT treated as an
 * escape character. This matches the behavior of Windows OpenSSH, which
 * does not support backslash escaping in ProxyCommand values.
 *
 * Array inputs are passed through for defensive compatibility with older
 * ssh-config versions.
 */
function splitProxyCommand(value: string | string[]): string[] {
    if (Array.isArray(value)) { return value.slice(); }
    const out: string[] = [];
    let cur = '';
    let i = 0;
    let quoted = false;
    let hasToken = false;
    while (i < value.length) {
        const ch = value[i];
        if (!isWindows && ch === '\\' && i + 1 < value.length) {
            cur += value[i + 1];
            i += 2;
            hasToken = true;
            continue;
        }
        if (ch === '"') {
            quoted = !quoted;
            hasToken = true;
            i += 1;
            continue;
        }
        if (!quoted && /\s/.test(ch)) {
            if (hasToken) { out.push(cur); cur = ''; hasToken = false; }
            i += 1;
            continue;
        }
        cur += ch;
        hasToken = true;
        i += 1;
    }
    if (hasToken) { out.push(cur); }
    return out;
}

/**
 * Throw if a `%h`, `%n` or `%r` token in a ProxyCommand line meant for a shell
 * expands to more than a plain host or user name. These values can come from
 * the remote authority (cf. OpenSSH 9.6, CVE-2023-51385). Unused tokens are
 * skipped, so e.g. a user name with a space only matters if the line uses `%r`.
 */
function assertShellSafeProxyCommand(line: string, values: Record<string, string>) {
    for (const [, token] of line.matchAll(/%(.)/g)) {
        if ('hnr'.includes(token) && !/^[\w.@:[\]-]*$/.test(values[token])) {
            throw new Error(`ProxyCommand: %${token} expands to '${values[token]}', which contains characters other than letters, digits and '_.@:[]-'`);
        }
    }
}

/** Starts the program of `ProxyCommand`, which carries the connection. `tokens` are the values for `%h` and so on. */
export function spawnProxyCommand(value: string | string[], tokens: Record<string, string>, logger: ILogger): cp.ChildProcessWithoutNullStreams {
    const line = [value].flat().join(' ');
    const interpolate = (text: string) => SSHConfiguration.interpolate(text, tokens);

    // Like OpenSSH: the shell parses the whole line, quoting included.
    let command = interpolate(line);
    let args: string[] = [];
    let options: cp.SpawnOptionsWithoutStdio = { shell: true };
    if (isWindows) {
        // Like Win32-OpenSSH: no shell, except cmd.exe for batch
        // files and program paths with a space.
        args = splitProxyCommand(value).map(interpolate);
        command = args.shift()!;
        options = {};
        if (/\.(bat|cmd)$/.test(command) || command.includes(' ')) {
            command = `"${command}"`;
            args = args.map((arg) => arg.includes(' ') ? `"${arg}"` : arg);
            options = { shell: true, windowsHide: true, windowsVerbatimArguments: true };
        }
    }

    if (options.shell) {
        assertShellSafeProxyCommand(line, tokens);
    }

    logger.trace(`Spawning ProxyCommand: ${[command, ...args].join(' ')}`);

    const child = cp.spawn(command, args, options);
    // The only place where it says why it does not work. It also has to be read: with a full pipe the program waits forever.
    child.stderr.on('data', (chunk: Buffer) => logger.info(`ProxyCommand: ${chunk.toString().trimEnd()}`));
    child.on('error', error => logger.error('The program of ProxyCommand did not start', error));
    return child;
}

/**
 * The port a `ProxyJump` hop listens on. One that the `ProxyJump` names goes before the one of the hop's own settings.
 *
 * A jump host does not inherit the target's `Port`; ssh falls back to 22 for it.
 * Both the connection made to a hop and the `forwardOut` that reaches the next
 * one must agree on this, otherwise the first hop of a target declared on a
 * non-default port is dialed on that port instead of its own.
 */
export function getProxyJumpPort(dest: SSHDestination, config: Record<string, string>): number {
    return dest.port || (config['Port'] && parseInt(config['Port'], 10)) || 22;
}

export const MAX_PROXY_JUMPS = 10;

export type ProxyJumpHop = [SSHDestination, HostConfiguration];

/**
 * The hops of a `ProxyJump` value, in the order they have to be connected to.
 *
 * A jump host can declare a `ProxyJump` of its own, which has to be traversed
 * before that host is reachable, so the chain is expanded depth first. `path`
 * carries the hosts already being resolved, so a config that jumps back to one
 * of them is reported instead of recursing forever.
 */
export function resolveProxyJumps(
    value: string,
    getHostConfiguration: (host: string) => Record<string, string>,
    path: string[] = []
): ProxyJumpHop[] {
    const hops: ProxyJumpHop[] = [];

    for (const entry of value.split(',').filter(i => !!i.trim())) {
        const dest = SSHDestination.parse(entry);
        const config = getHostConfiguration(dest.hostname);
        const host = dest.hostname.toLowerCase();

        if (path.includes(host)) {
            throw new Error(`ProxyJump loops back to '${dest.hostname}' (${[...path, host].join(' -> ')})`);
        }

        if (path.length >= MAX_PROXY_JUMPS) {
            throw new Error(`ProxyJump chain is longer than ${MAX_PROXY_JUMPS} hops`);
        }

        if (config['ProxyJump']) {
            hops.push(...resolveProxyJumps(config['ProxyJump'], getHostConfiguration, [...path, host]));
        }

        hops.push([dest, config]);
    }

    return hops;
}
