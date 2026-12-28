import type { ParsedKey } from 'ssh2';
import type { ServerVersion } from './server-config/types';

import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as stream from 'stream';
import * as vscode from 'vscode';
import * as path from 'path';
import * as ssh2 from 'ssh2';
import * as os from 'os';
import * as crypto from 'crypto';
import { ILogger } from './common/logger';
import { SocksClient, SocksClientOptions } from 'socks';
import SSHDestination from './ssh/sshDestination';
import SSHConnection, { SSHTunnelConfig } from './ssh/sshConnection';
import { loadKnownHosts, matchHostKey, appendHostKey, replaceHostKey, removeHostFromEntry, findConflictingEntries, findOtherTypes, keyFingerprint, keyTypeOf, KnownHosts, KnownHostsEntry, KnownHostsFilesConfig } from './ssh/knownHosts';
import type { SSHClient, SSHExecChannel } from './ssh/sshClient';
import SSHConfiguration, { type HostConfiguration } from './ssh/sshConfig';
import { gatherIdentityFiles, SSHKey } from './ssh/identityFiles';
import { untildify, exists as fileExists } from './common/files';
import { findRandomPort } from './common/ports';
import { disposeAll } from './common/disposable';
import { installCodeServer, findServerInstallPath } from './serverSetup';
import { ConnectionCancelledError, ConnectionTarget, describeConnectionError, HostKeyError } from './connectionError';
import { isWindows, RemotePlatform } from './common/platform';
import { resolveNativeScpExecutable, resolveNativeSshExecutable } from './native/nativeSshConnection';
import { NativeSshConnectionOptions, NativeSshManager } from './native/nativeSshManager';
import { AskPassServer } from './native/nativeSshAskpass';
import { NativeSshRegistry } from './native/nativeSshRegistry';
import { SecretHandover } from './secretHandover';
import { RecentHosts } from './remoteLocationHistory';
import { pickFolderAfterConnecting } from './commands';

const PASSWORD_RETRY_COUNT = 3;
const PASSPHRASE_RETRY_COUNT = 3;
/**
 * The longest time in seconds that one attempt to reconnect may take to log in. An attempt that starts while
 * the network is down can stay stuck after the network is back, so a new attempt is faster than waiting.
 */
const RECONNECT_TIMEOUT = 20;
/** Ends the authentication. The types of ssh2 leave it out. */
const NO_MORE_METHODS = false as unknown as ssh2.AnyAuthMethod;

export type HostVerificationPolicy = 'accept' | 'ask' | 'reject';

export const REMOTE_SSH_AUTHORITY = 'ssh-remote';

export function getRemoteAuthority(host: string) {
    return `${REMOTE_SSH_AUTHORITY}+${host}`;
}

/**
 * Convert a glob-style pattern (used in SendEnv) to a regular expression.
 * Supports * (matches any characters) and ? (matches single character).
 */
function globToRegex(pattern: string): RegExp {
    // Escape special regex characters except * and ?
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    // Convert glob wildcards to regex
    const regexPattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${regexPattern}$`);
}

/**
 * Filter environment variables based on SendEnv patterns.
 * Patterns can include wildcards like LC_* or exact names like LANG.
 */
function filterEnvBySendEnv(sendEnvPatterns: string[]): Record<string, string> {
    const result: Record<string, string> = {};

    for (const pattern of sendEnvPatterns) {
        const regex = globToRegex(pattern);
        for (const [key, value] of Object.entries(process.env)) {
            if (regex.test(key) && value !== undefined) {
                result[key] = value;
            }
        }
    }

    return result;
}

class TunnelInfo implements vscode.Disposable {
    constructor(
        readonly localPort: number,
        readonly remotePortOrSocketPath: number | string,
        private disposables: vscode.Disposable[]
    ) {
    }

    dispose() {
        disposeAll(this.disposables);
    }
}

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

/**
 * The port a `ProxyJump` hop listens on.
 *
 * A jump host does not inherit the target's `Port`; ssh falls back to 22 for it.
 * Both the connection made to a hop and the `forwardOut` that reaches the next
 * one must agree on this, otherwise the first hop of a target declared on a
 * non-default port is dialed on that port instead of its own.
 */
export function getProxyJumpPort(dest: SSHDestination, config: Record<string, string>): number {
    return (config['Port'] && parseInt(config['Port'], 10)) || dest.port || 22;
}

/**
 * How to notice a dead connection: `ServerAliveInterval` and `ServerAliveCountMax` of the SSH configuration.
 * Without them, 15 seconds and 4, unlike OpenSSH, which then never notices.
 */
export function getKeepAlive(config: Record<string, string>): { keepaliveInterval: number; keepaliveCountMax: number } {
    const interval = parseInt(config['ServerAliveInterval'], 10);
    const countMax = parseInt(config['ServerAliveCountMax'], 10);
    return {
        keepaliveInterval: (Number.isNaN(interval) ? 15 : interval) * 1000,
        keepaliveCountMax: Number.isNaN(countMax) ? (Number.isNaN(interval) ? 4 : 3) : countMax,
    };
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

export class RemoteSSHResolver implements vscode.RemoteAuthorityResolver, vscode.Disposable {

    private proxyConnections: SSHConnection[] = [];
    private sshConnection: SSHClient | undefined;
    private sshAgentSock: string | undefined;
    private proxyCommandProcess: cp.ChildProcessWithoutNullStreams | undefined;
    private agentForwardSession: SSHExecChannel | undefined;

    private socksTunnel: SSHTunnelConfig | undefined;
    private tunnels: TunnelInfo[] = [];

    private labelFormatterDisposable: vscode.Disposable | undefined;
    private nativeSshKeepalive: vscode.Disposable | undefined;

    private nativeManager: NativeSshManager | undefined;
    private nativeAskpassServer: AskPassServer | undefined;

    /** The host of the current connection attempt. */
    private target: ConnectionTarget | undefined;
    /** Set when a prompt or the host key ends the attempt: ssh2 only reports a general error. */
    private rejection: Error | undefined;
    /** The number of open prompts. */
    private openPrompts = 0;
    /**
     * Passwords and unlocked keys that worked, for reconnecting after a dropped connection without asking
     * again. They are only kept in memory, until the window closes or reloads.
     */
    private readonly passwords = new Map<string, string>();
    private readonly unlockedKeys = new Map<string, ParsedKey>();
    /** The passphrases of the unlocked keys, by the file of the key. */
    private readonly passphrases = new Map<string, string>();
    /** Gives them to the window that opens a folder of the same host. */
    private readonly handover: SecretHandover;
    /** What the window before this one was given. */
    private handedOver: ReadonlyMap<string, string> = new Map();

    constructor(
        readonly context: vscode.ExtensionContext,
        readonly logger: ILogger,
        private readonly recentHosts: RecentHosts
    ) {
        this.handover = new SecretHandover(context.secrets);
    }

    resolve(authority: string, context: vscode.RemoteAuthorityResolverContext): Thenable<vscode.ResolverResult> {
        const [type, dest] = authority.split('+');
        if (type !== REMOTE_SSH_AUTHORITY) {
            throw new Error(`Invalid authority type for SSH resolver: ${type}`);
        }

        this.logger.info(`Resolving ssh remote authority '${authority}' (attempt #${context.resolveAttempt})`);

        const destination = SSHDestination.parseEncoded(dest);

        return vscode.window.withProgress({
            title: `SSH ${destination.hostname}`,
            // While reconnecting, the workbench shows its own message
            location: context.resolveAttempt === 1 ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window,
            cancellable: false
        }, async progress => {
            this.closeConnection();
            this.target = undefined;
            this.rejection = undefined;

            try {
                const sshconfig = await SSHConfiguration.loadFromFS();
                const isReconnecting = context.resolveAttempt > 1;
                if (!isReconnecting) {
                    this.handedOver = await this.handover.take();
                }
                const result = await this.connect(destination, sshconfig, isReconnecting, message => progress.report({ message }));
                if (!isReconnecting) {
                    await this.connected(destination, sshconfig);
                }
                return result;
            } catch (e: unknown) {
                this.logger.error(`Error resolving authority`, e);

                this.closeConnection();
                return await this.throwOrCommand(context, destination, this.rejection ?? e);
            }
        });
    }

    /** After the first connection of this window. Nothing here may keep it from being used. */
    private async connected(destination: SSHDestination, sshconfig: SSHConfiguration): Promise<void> {
        try {
            await this.handover.put(new Map([
                ...[...this.passwords].map(([key, secret]): [string, string] => [`password:${key}`, secret]),
                ...[...this.passphrases].map(([key, secret]): [string, string] => [`passphrase:${key}`, secret]),
            ]));
            if (!sshconfig.getAllConfiguredHosts().includes(destination.hostname)) {
                await this.recentHosts.add(destination.toString());
            }
        } catch (e) {
            this.logger.error(`Couldn't remember the connection`, e);
        }
        pickFolderAfterConnecting(this.recentHosts, destination).catch(e => this.logger.error(`Couldn't offer the folders of ${destination.hostname}`, e));
    }

    private async throwOrCommand(context: vscode.RemoteAuthorityResolverContext, destination: SSHDestination, error: unknown): Promise<never> {
        const problem = describeConnectionError(error, this.target);
        this.logger.info(`${problem.message} (attempt #${context.resolveAttempt}, ${problem.retry ? 'can be tried again' : 'not tried again'})`);

        if (context.resolveAttempt === 1) {
            const retry: vscode.MessageItem = { title: 'Try Again' };
            const showLog: vscode.MessageItem = { title: 'Show Log' };
            // Also for Escape: a window that is connected to nothing is of no use
            const close: vscode.MessageItem = { title: 'Close', isCloseAffordance: true };
            // Who closed a prompt knows why there is no connection
            const result = error instanceof ConnectionCancelledError ? close
                : await vscode.window.showErrorMessage(`Could not connect to "${destination.hostname}"`, { modal: true, detail: problem.message }, retry, showLog, close);
            if (result === close) {
                await vscode.commands.executeCommand('workbench.action.remote.close');
            } else if (result === retry) {
                await vscode.commands.executeCommand('workbench.action.reloadWindow');
            } else if (result === showLog) {
                this.logger.show();
            }
            // The user has seen the reason and decided. Without this, the workbench tries four more times,
            // each with its own password prompts, which can lock the account.
            throw vscode.RemoteAuthorityResolverError.NotAvailable(problem.message, true);
        }

        // Reconnecting: the workbench keeps trying as long as the problem can go away by itself
        throw problem.retry
            ? vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(problem.message)
            : vscode.RemoteAuthorityResolverError.NotAvailable(problem.message);
    }

    private async connect(destination: SSHDestination, sshconfig: SSHConfiguration, isReconnecting: boolean, onProgress: (message: string) => void): Promise<vscode.ResolverResult> {
        const remoteSSHconfig = vscode.workspace.getConfiguration('remote.SSH');
        const enableDynamicForwarding = remoteSSHconfig.get<boolean>('enableDynamicForwarding', true)!;
        const enableAgentForwarding = remoteSSHconfig.get<boolean>('enableAgentForwarding', true)!;
        const serverDownloadUrlTemplate = remoteSSHconfig.get<string>('serverDownloadUrlTemplate');
        const serverVersion = remoteSSHconfig.get<ServerVersion>('serverVersion', 'match');
        const defaultExtensions = remoteSSHconfig.get<string[]>('defaultExtensions', []);
        const remotePlatformMap = remoteSSHconfig.get<Record<string, RemotePlatform>>('remotePlatform', {});
        const remoteServerListenOnSocket = remoteSSHconfig.get<boolean>('remoteServerListenOnSocket', false)!;
        const configuredTimeout = remoteSSHconfig.get<number>('connectTimeout', 60)!;
        const connectTimeout = isReconnecting ? Math.min(configuredTimeout, RECONNECT_TIMEOUT) : configuredTimeout;
        const serverInstallPathMap = remoteSSHconfig.get<Record<string, string>>('serverInstallPath', {});
        const verifyUnknownHosts = remoteSSHconfig.get<HostVerificationPolicy>('verifyUnknownHosts', 'ask')!;
        const verifyKnownHosts = remoteSSHconfig.get<HostVerificationPolicy>('verifyKnownHosts', 'reject')!;
        const connectionBackend = remoteSSHconfig.get<string>('connectionBackend', 'ssh2');
        const localServerDownload = remoteSSHconfig.get<'auto' | 'always' | 'off'>('localServerDownload', 'auto');
        const configuredSshPath = remoteSSHconfig.get<string>('path', '');
        const sshHostConfig = sshconfig.getHostConfiguration(destination.hostname);
        const sshHostName = sshHostConfig['HostName'] ? SSHConfiguration.interpolate(sshHostConfig['HostName'], { '%': '%', 'h': destination.hostname }) : destination.hostname;
        const sshUser = sshHostConfig['User'] || destination.user || os.userInfo().username || ''; // https://github.com/openssh/openssh-portable/blob/5ec5504f1d328d5bfa64280cd617c3efec4f78f3/sshconnect.c#L1561-L1562
        const sshPort = sshHostConfig['Port'] ? parseInt(sshHostConfig['Port'], 10) : (destination.port || 22);
        this.target = { hostname: sshHostName, port: sshPort, user: sshUser };

        const packageJSON = this.context.extension.packageJSON;
        if (connectionBackend === 'native') {
            try {
                if (remoteServerListenOnSocket) {
                    throw new Error('remoteServerListenOnSocket not supported in native connection mode yet');
                }

                const sshExecutable = await resolveNativeSshExecutable(configuredSshPath);
                const scpExecutable = await resolveNativeScpExecutable(sshExecutable);

                const socksPort = await findRandomPort();
                const sshArgs: string[] = ['-v', '-T', '-D', String(socksPort), '-o', `ConnectTimeout=${connectTimeout}`];
                const scpArgs: string[] = ['-o', `ConnectTimeout=${connectTimeout}`];

                const marker = crypto.randomBytes(12).toString('hex');
                const connection: NativeSshConnectionOptions = {
                    authorityKey: destination.hostname,
                    sshExecutable,
                    sshArgs,
                    scpExecutable,
                    scpArgs,
                    label: marker,
                    remotePlatform: remotePlatformMap[destination.hostname],
                    socksPort,
                    sshDestination: destination
                };

                const registry = await NativeSshRegistry.forAuthority(this.context.globalStorageUri.fsPath, connection.authorityKey, packageJSON.version);
                const askpassServer = await AskPassServer.create(this.logger);
                this.nativeAskpassServer = askpassServer;

                const manager = new NativeSshManager({
                    connection,
                    registry,
                    serverScriptPath: path.join(__dirname, 'native', 'nativeSshServer.js'),
                    askpassPath: isWindows
                        ? `powershell.exe -NoProfile -NoLogo -ExecutionPolicy Bypass -File "${path.join(__dirname, 'native', 'askpass', 'askpass.ps1')}"`
                        : path.join(__dirname, 'native', 'askpass', 'askpass.sh'),
                    askpassNodeScriptPath: path.join(__dirname, 'native', 'askpass', 'askpass-node.js'),
                    askpassSocketPath: askpassServer.socketPath,
                    logger: this.logger,
                });
                this.nativeManager = manager;

                const envVariables: Record<string, string | null> = {};
                if (enableAgentForwarding) {
                    envVariables['SSH_AUTH_SOCK'] = null;
                }

                const registryEntry = await manager.initialize({
                    serverDownloadUrlTemplate,
                    serverVersion,
                    extensionIds: defaultExtensions,
                    envVariables: Object.keys(envVariables),
                    remotePlatform: remotePlatformMap[destination.hostname],
                    useSocketPath: remoteServerListenOnSocket,
                    customInstallPath: findServerInstallPath(destination.hostname, serverInstallPathMap),
                    localServerDownload
                });

                const tunnel = await this.openNativeTunnel(0, registryEntry.listeningOn, registryEntry.socksPort);
                this.tunnels.push(tunnel);

                for (const key of Object.keys(envVariables)) {
                    const value = registryEntry[key];
                    if (value !== undefined && typeof value === 'string') {
                        envVariables[key] = value;
                    }
                }

                this.context.environmentVariableCollection.persistent = false;
                for (const [key, value] of Object.entries(envVariables)) {
                    if (value) {
                        this.context.environmentVariableCollection.replace(key, value);
                    }
                }

                vscode.commands.executeCommand('setContext', 'forwardedPortsViewEnabled', true);

                this.labelFormatterDisposable?.dispose();
                this.labelFormatterDisposable = vscode.workspace.registerResourceLabelFormatter({
                    scheme: 'vscode-remote',
                    authority: `${REMOTE_SSH_AUTHORITY}+*`,
                    formatting: {
                        label: '${path}',
                        separator: '/',
                        tildify: true,
                        workspaceSuffix: `SSH: ${destination.hostname}` +
                            (destination.port && destination.port !== 22 ? `:${destination.port}` : ''),
                    },
                });

                const resolvedResult: vscode.ResolverResult = new vscode.ResolvedAuthority(
                    '127.0.0.1',
                    tunnel.localPort,
                    registryEntry.connectionToken,
                );
                resolvedResult.extensionHostEnv = envVariables;
                return resolvedResult;

            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.error('Native SSH bootstrap failed', message);
                throw vscode.RemoteAuthorityResolverError.NotAvailable(`Native OpenSSH backend failed to initialize: ${message}`);
            }
        }

        // This connection mode will be depreacted in the future
        const valuesToInterpolate = {
            '%': '%',
            'd': os.homedir(),
            'h': sshHostName,
            'i': os.userInfo().uid.toString(),
            'k': sshHostConfig['HostKeyAlias'] || destination.hostname,
            'L': os.hostname(),
            'l': os.hostname(),
            'n': destination.hostname,
            'p': (destination.port || 22).toString(),
            'r': sshUser,
            'u': os.userInfo().username || '',
        };
        const interpolatePath = (value: string) => SSHConfiguration.interpolate(value, valuesToInterpolate);

        const identityAgent = sshHostConfig['IdentityAgent'] ? interpolatePath(sshHostConfig['IdentityAgent']) : undefined;
        this.sshAgentSock = identityAgent || process.env['SSH_AUTH_SOCK'] || (isWindows ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
        this.sshAgentSock = this.sshAgentSock ? untildify(this.sshAgentSock) : undefined;
        const agentForward = enableAgentForwarding && (sshHostConfig['ForwardAgent'] || 'no').toLowerCase() === 'yes';

        // Extract SendEnv configuration and filter local environment variables
        this.logger.trace(`SSH config raw SendEnv value: ${JSON.stringify(sshHostConfig['SendEnv'])}`);
        const sendEnvRaw = sshHostConfig['SendEnv'];
        const sendEnvPatterns: string[] = sendEnvRaw
            ? (Array.isArray(sendEnvRaw) ? sendEnvRaw : [sendEnvRaw])
            : [];
        this.logger.trace(`SendEnv patterns after normalization: ${JSON.stringify(sendEnvPatterns)}`);
        const sendEnvVars = sendEnvPatterns.length > 0 ? filterEnvBySendEnv(sendEnvPatterns) : {};
        if (sendEnvPatterns.length > 0) {
            if (Object.keys(sendEnvVars).length > 0) {
                this.logger.info(`SendEnv: Sending ${Object.keys(sendEnvVars).length} environment variable(s) to remote: ${Object.keys(sendEnvVars).join(', ')}`);
            } else {
                this.logger.trace(`SendEnv: No local environment variables matched patterns: ${sendEnvPatterns.join(', ')}`);
            }
        }

        let proxyStream: ssh2.ClientChannel | stream.Duplex | undefined;

        const preferredAuthentications = sshHostConfig['PreferredAuthentications'] ? sshHostConfig['PreferredAuthentications'].split(',').map(s => s.trim()) : ['publickey', 'password', 'keyboard-interactive'];

        const identityFiles: string[] = (sshHostConfig['IdentityFile']?.map(f => untildify(interpolatePath(f)))) || [];
        const identitiesOnly = (sshHostConfig['IdentitiesOnly'] || 'no').toLowerCase() === 'yes';
        const identityKeys = await gatherIdentityFiles(identityFiles, this.sshAgentSock, identitiesOnly, this.logger);

        const agent = agentForward && this.sshAgentSock ? new ssh2.OpenSSHAgent(this.sshAgentSock) : undefined;

        // Create proxy jump connections if any
        if (sshHostConfig['ProxyJump']) {
            const proxyJumps = resolveProxyJumps(
                sshHostConfig['ProxyJump'],
                (host) => sshconfig.getHostConfiguration(host)
            );
            for (let i = 0; i < proxyJumps.length; i++) {
                const [proxy, proxyHostConfig] = proxyJumps[i];
                const proxyHostName = proxyHostConfig['HostName'] ? SSHConfiguration.interpolate(proxyHostConfig['HostName'], { '%': '%', 'h': proxy.hostname }) : proxy.hostname;
                const proxyUser = proxyHostConfig['User'] || proxy.user || sshUser;
                const proxyPort = getProxyJumpPort(proxy, proxyHostConfig);

                const proxyAgentForward = enableAgentForwarding && (proxyHostConfig['ForwardAgent'] || 'no').toLowerCase() === 'yes';
                const proxyAgent = proxyAgentForward && this.sshAgentSock ? new ssh2.OpenSSHAgent(this.sshAgentSock) : undefined;

                const proxyIdentityFiles: string[] = (proxyHostConfig['IdentityFile']?.map(f => untildify(interpolatePath(f)))) || [];
                const proxyIdentitiesOnly = (proxyHostConfig['IdentitiesOnly'] || 'no').toLowerCase() === 'yes';
                const proxyIdentityKeys = await gatherIdentityFiles(proxyIdentityFiles, this.sshAgentSock, proxyIdentitiesOnly, this.logger);

                const proxyAuthHandler = this.getSSHAuthHandler(proxyUser, proxyHostName, proxyPort, proxyIdentityKeys, preferredAuthentications);
                const proxyConnection = new SSHConnection({
                    host: !proxyStream ? proxyHostName : undefined,
                    port: !proxyStream ? proxyPort : undefined,
                    sock: proxyStream,
                    username: proxyUser,
                    readyTimeout: connectTimeout * 1000,
                    isWaitingForUser: () => this.openPrompts > 0,
                    ...getKeepAlive(proxyHostConfig),
                    strictVendor: false,
                    agentForward: proxyAgentForward,
                    agent: proxyAgent,
                    hostVerifier: this.createHostVerifier(proxyHostName, proxyPort, proxyHostConfig, verifyUnknownHosts, verifyKnownHosts),
                    authHandler: (arg0, arg1, arg2) => (proxyAuthHandler(arg0, arg1, arg2), undefined)
                });
                this.proxyConnections.push(proxyConnection);

                const nextProxyJump = i < proxyJumps.length - 1 ? proxyJumps[i + 1] : undefined;
                const destIP = nextProxyJump ? (nextProxyJump[1]['HostName'] || nextProxyJump[0].hostname) : sshHostName;
                const destPort = nextProxyJump ? getProxyJumpPort(nextProxyJump[0], nextProxyJump[1]) : sshPort;
                proxyStream = await proxyConnection.forwardOut('127.0.0.1', 0, destIP, destPort);
            }
        } else if (sshHostConfig['ProxyCommand']) {
            const proxyCommandValue: string | string[] = sshHostConfig['ProxyCommand'];
            const proxyCommandLine = [proxyCommandValue].flat().join(' ');
            const proxyCommandValues = {
                '%': '%',
                'h': sshHostName,
                'n': destination.hostname,
                'p': sshPort.toString(),
                'r': sshUser,
            };
            const interpolateProxyCommand = (value: string) => SSHConfiguration.interpolate(value, proxyCommandValues);

            // Like OpenSSH: the shell parses the whole line, quoting included.
            let proxyCommand = interpolateProxyCommand(proxyCommandLine);
            let proxyArgs: string[] = [];
            let options: cp.SpawnOptionsWithoutStdio = { shell: true };
            if (isWindows) {
                // Like Win32-OpenSSH: no shell, except cmd.exe for batch
                // files and program paths with a space.
                proxyArgs = splitProxyCommand(proxyCommandValue).map(interpolateProxyCommand);
                proxyCommand = proxyArgs.shift()!;
                options = {};
                if (/\.(bat|cmd)$/.test(proxyCommand) || proxyCommand.includes(' ')) {
                    proxyCommand = `"${proxyCommand}"`;
                    proxyArgs = proxyArgs.map((arg) => arg.includes(' ') ? `"${arg}"` : arg);
                    options = { shell: true, windowsHide: true, windowsVerbatimArguments: true };
                }
            }

            if (options.shell) {
                assertShellSafeProxyCommand(proxyCommandLine, proxyCommandValues);
            }

            this.logger.trace(`Spawning ProxyCommand: ${[proxyCommand, ...proxyArgs].join(' ')}`);

            const child = cp.spawn(proxyCommand, proxyArgs, options);
            proxyStream = stream.Duplex.from({ readable: child.stdout, writable: child.stdin });
            this.proxyCommandProcess = child;
        }

        // Create final shh connection
        const sshAuthHandler = this.getSSHAuthHandler(sshUser, sshHostName, sshPort, identityKeys, preferredAuthentications);

        this.sshConnection = new SSHConnection({
            host: !proxyStream ? sshHostName : undefined,
            port: !proxyStream ? sshPort : undefined,
            sock: proxyStream,
            username: sshUser,
            readyTimeout: connectTimeout * 1000,
            isWaitingForUser: () => this.openPrompts > 0,
            ...getKeepAlive(sshHostConfig),
            strictVendor: false,
            agentForward,
            agent,
            hostVerifier: this.createHostVerifier(sshHostName, sshPort, sshHostConfig, verifyUnknownHosts, verifyKnownHosts),
            authHandler: (arg0, arg1, arg2) => (sshAuthHandler(arg0, arg1, arg2), undefined),
        });

        onProgress('Connecting...');
        await this.sshConnection.connect();
        onProgress('Preparing the server, longer the first time...');

        const envVariables: Record<string, string | null> = {};
        if (agentForward) {
            // The agent-forwarding socket sshd creates is scoped to the ssh channel that
            // requested it and is torn down as soon as that channel closes. The server
            // install/start script runs on its own short-lived exec channel, so any
            // SSH_AUTH_SOCK it reports is already stale by the time we get here. Keep a
            // dedicated channel open for the lifetime of the connection instead, and use
            // its socket path everywhere else (terminals, extension host). Agent
            // forwarding is best-effort: a failure here must not prevent connecting.
            try {
                const remoteAgentSock = await this.openAgentForwardSession();
                if (remoteAgentSock) {
                    envVariables['SSH_AUTH_SOCK'] = remoteAgentSock;
                }
            } catch (e) {
                this.logger.error(`Failed to setup agent forwarding`, e);
            }
        }

        // Find the custom install path for this hostname (supports wildcards)
        const customInstallPath = findServerInstallPath(destination.hostname, serverInstallPathMap);

        const installResult = await installCodeServer(
            this.sshConnection,
            serverDownloadUrlTemplate,
            serverVersion,
            defaultExtensions,
            [],
            sendEnvVars,
            remotePlatformMap[destination.hostname],
            remoteServerListenOnSocket,
            customInstallPath,
            this.logger,
            localServerDownload,
            onProgress
        );

        // Update terminal env variables
        this.context.environmentVariableCollection.persistent = false;
        for (const [key, value] of Object.entries(envVariables)) {
            if (value) {
                this.context.environmentVariableCollection.replace(key, value);
            }
        }

        if (enableDynamicForwarding) {
            const socksPort = await findRandomPort();
            this.socksTunnel = await this.sshConnection!.addTunnel({
                name: `ssh_tunnel_socks_${socksPort}`,
                localPort: socksPort,
                socks: true
            });
        }

        const tunnelConfig = await this.openTunnel(0, installResult.listeningOn);
        this.tunnels.push(tunnelConfig);

        // Enable ports view
        vscode.commands.executeCommand('setContext', 'forwardedPortsViewEnabled', true);

        this.labelFormatterDisposable?.dispose();
        this.labelFormatterDisposable = vscode.workspace.registerResourceLabelFormatter({
            scheme: 'vscode-remote',
            authority: `${REMOTE_SSH_AUTHORITY}+*`,
            formatting: {
                label: '${path}',
                separator: '/',
                tildify: true,
                workspaceSuffix: `SSH: ${destination.hostname}` + (destination.port && destination.port !== 22 ? `:${destination.port}` : '')
            }
        });

        const resolvedResult: vscode.ResolverResult = new vscode.ResolvedAuthority('127.0.0.1', tunnelConfig.localPort, installResult.connectionToken);
        resolvedResult.extensionHostEnv = envVariables;
        return resolvedResult;
    }

    private async openNativeTunnel(
        localPort: number,
        remotePortOrSocketPath: number | string,
        socksPort: number | undefined
    ): Promise<TunnelInfo> {
        localPort = localPort > 0 ? localPort : await findRandomPort();

        const disposables: vscode.Disposable[] = [];
        const remotePort = typeof remotePortOrSocketPath === 'number' ? remotePortOrSocketPath : undefined;
        // const remoteSocketPath = typeof remotePortOrSocketPath === 'string' ? remotePortOrSocketPath : undefined;
        if (socksPort && remotePort) {
            const forwardingServer = await new Promise<net.Server>((resolve, reject) => {
                this.logger.trace(`Creating forwarding server ${localPort}(local) => ${socksPort}(socks) => ${remotePort}(remote)`);
                const socksOptions: SocksClientOptions = {
                    proxy: {
                        host: '127.0.0.1',
                        port: socksPort,
                        type: 5
                    },
                    command: 'connect',
                    destination: {
                        host: '127.0.0.1',
                        port: remotePort
                    }
                };
                const server: net.Server = net.createServer()
                    .on('error', reject)
                    .on('connection', async (socket: net.Socket) => {
                        try {
                            // Without a listener, a reset connection (common on Windows) is an uncaught error
                            socket.on('error', () => socket.destroy());
                            const { socket: socksSocket } = await SocksClient.createConnection(socksOptions);
                            socksSocket.on('error', () => socksSocket.destroy());
                            socket.pipe(socksSocket);
                            socksSocket.pipe(socket);
                            socket.once('close', () => socksSocket.destroy());
                            socksSocket.once('close', () => socket.destroy());
                        } catch (error) {
                            this.logger.error(`Error while creating SOCKS connection`, error);
                            // So that the other side notices, instead of waiting for an answer
                            socket.destroy();
                        }
                    })
                    .on('listening', () => resolve(server))
                    .listen(localPort, '127.0.0.1');
            });
            disposables.push({
                dispose: () => forwardingServer.close(() => {
                    this.logger.trace(`SOCKS forwading server closed`);
                }),
            });
        } else {
            throw new Error('Tunnel without socks port not supported yet');
        }

        return new TunnelInfo(localPort, remotePortOrSocketPath, disposables);
    }

    // @types/ssh2 predates the current runtime and types the key as a string;
    // without `hostHash` set, ssh2 actually passes the raw key blob and
    // supports an async verify callback.
    private createHostVerifier(hostname: string, port: number, hostConfig: KnownHostsFilesConfig, unknownPolicy: HostVerificationPolicy, knownPolicy: HostVerificationPolicy) {
        return ((rawKey: Buffer, verify: (valid: boolean) => void) => {
            this.checkHostKey(hostname, port, rawKey, hostConfig, unknownPolicy, knownPolicy)
                .then(valid => {
                    if (!valid) {
                        this.rejection ??= new HostKeyError(`The host key of ${hostname} was not accepted. See the log for details.`);
                    }
                    verify(valid);
                }, e => {
                    this.logger.error(`Error verifying host key for ${hostname}`, e);
                    verify(false);
                });
        }) as unknown as ssh2.ConnectConfig['hostVerifier'];
    }

    private async checkHostKey(hostname: string, port: number, rawKey: Buffer, hostConfig: KnownHostsFilesConfig, unknownPolicy: HostVerificationPolicy, knownPolicy: HostVerificationPolicy): Promise<boolean> {
        const keyType = keyTypeOf(rawKey);
        const keyBase64 = rawKey.toString('base64');
        const fingerprint = keyFingerprint(rawKey);
        const alias = hostConfig['HostKeyAlias'];

        const knownHosts = await loadKnownHosts(hostConfig, this.logger);
        const verdict = matchHostKey(knownHosts.entries, hostname, port, keyType, keyBase64, alias);

        switch (verdict.status) {
            case 'match':
                this.logger.trace(`Host key for ${hostname} matches ${verdict.entry.file}:${verdict.entry.line + 1} (${keyType} ${fingerprint})`);
                return true;
            case 'revoked':
                // Marked @revoked in known_hosts: refused unconditionally, no
                // setting overrides this — same as OpenSSH
                this.logger.error(`Host key for ${hostname} is REVOKED by ${verdict.entry.file}:${verdict.entry.line + 1} (${keyType} ${fingerprint})`);
                return false;
            case 'unknown': {
                // A read failure means recorded keys may be missing, so
                // 'unknown' cannot be trusted: never auto-accept it
                const trustStoreIncomplete = knownHosts.readFailures.length > 0;

                const otherTypes = findOtherTypes(knownHosts.entries, hostname, port, keyType, alias);

                if (unknownPolicy === 'accept' && !trustStoreIncomplete && !otherTypes.length) {
                    await this.rememberHostKey(knownHosts.userFile, hostname, port, keyType, keyBase64, alias);
                    return true;
                }
                if (unknownPolicy === 'reject') {
                    this.rejection = new HostKeyError(`The ${keyType} host key of ${hostname} (${fingerprint}) is unknown, and remote.SSH.verifyUnknownHosts is set to 'reject'.`);
                    this.logger.error(`Rejecting unknown ${keyType} host key for ${hostname} (${fingerprint}) — remote.SSH.verifyUnknownHosts is 'reject'`);
                    return false;
                }

                const readFailureNote = trustStoreIncomplete
                    ? `\n\nNote: ${knownHosts.readFailures.join(', ')} could not be read, so this host may in fact be recorded there.`
                    : '';
                const otherTypesNote = otherTypes.length
                    ? `\n\nWARNING: this host is known by another key (${[...new Set(otherTypes.map(entry => entry.keyType))].join(', ')} in ${otherTypes[0].file}:${otherTypes[0].line + 1}). The server may only prefer another type now, but the connection can also be intercepted. Compare the fingerprint before you connect.`
                    : '';
                const connect = 'Connect';
                const answer = await this.waitForUser(() => vscode.window.showWarningMessage(
                    otherTypesNote || trustStoreIncomplete ? `The key of "${hostname}" is not known.` : `This is the first connection to "${hostname}" from this computer.`,
                    { modal: true, detail: `Fingerprint of its ${keyType} key:\n${fingerprint}\n\n${knownHosts.userFile ? 'Connect if this is your server. The key is remembered, and you are warned if it changes.' : 'Connect if this is your server. UserKnownHostsFile is \'none\', so the key is not remembered.'}${otherTypesNote}${readFailureNote}` },
                    connect
                ));
                if (answer === connect) {
                    // Don't persist while the trust store is unreadable: the
                    // key may already be recorded in the unreadable file, and
                    // appending a duplicate would mask the actual problem
                    if (!trustStoreIncomplete) {
                        await this.rememberHostKey(knownHosts.userFile, hostname, port, keyType, keyBase64, alias);
                    }
                    return true;
                }
                this.rejection = new ConnectionCancelledError('The connection was cancelled at the host key prompt.');
                this.logger.info(`Connection to ${hostname} cancelled at the host key prompt`);
                return false;
            }
            case 'mismatch': {
                const recordedFingerprint = keyFingerprint(Buffer.from(verdict.entry.keyBase64, 'base64'));
                this.logger.error(`Host key for ${hostname} does not match the one recorded in ${verdict.entry.file}:${verdict.entry.line + 1}! Recorded ${recordedFingerprint}, received ${fingerprint}`);

                if (knownPolicy === 'accept') {
                    return true;
                }
                if (knownPolicy === 'reject') {
                    this.rejection = new HostKeyError(`The ${keyType} host key of ${hostname} has changed.\n\nRecorded: ${recordedFingerprint}\nReceived: ${fingerprint}\n\nThis can mean that the server was reinstalled, or that the connection is being intercepted. If the change is expected, remove the old key from ${verdict.entry.file} (line ${verdict.entry.line + 1}) and connect again.`);
                    return false;
                }

                const update = 'Update and Connect';
                const answer = await this.waitForUser(() => vscode.window.showWarningMessage(
                    `WARNING: the ${keyType} host key for "${hostname}" has changed!\n\nRecorded fingerprint:\n${recordedFingerprint}\n\nReceived fingerprint:\n${fingerprint}\n\nThis can mean the server was reinstalled — or that the connection is being intercepted.`,
                    { modal: true },
                    update
                ));
                if (answer !== update) {
                    this.rejection = new ConnectionCancelledError('The connection was cancelled at the host key prompt.');
                    return false;
                }

                const surviving = await this.updateHostKey(knownHosts, hostname, port, keyType, keyBase64, alias);
                if (surviving.length) {
                    // The old key still verifies, so approving would leave the
                    // host trusting both keys — exactly what the warning is
                    // about. Refuse and say which line has to go.
                    const where = surviving.map(e => `${e.file}:${e.line + 1}`).join(', ');
                    this.logger.error(`Refusing to connect to ${hostname}: the previous key is still recorded in ${where}`);
                    void vscode.window.showErrorMessage(`"${hostname}" still has a conflicting ${keyType} host key recorded in ${where}. Remove it (ssh-keygen -R) and connect again.`);
                    return false;
                }
                return true;
            }
        }
    }

    /**
     * Records the new key and clears every entry that still pins an older one:
     * a single-host line is rewritten in place, a line naming several hosts
     * loses just this host. Returns the entries that couldn't be cleared —
     * wildcard lines and files the user doesn't own — which the caller must
     * treat as the old key still being trusted.
     */
    private async updateHostKey(knownHosts: KnownHosts, hostname: string, port: number, keyType: string, keyBase64: string, alias?: string): Promise<KnownHostsEntry[]> {
        const conflicts = findConflictingEntries(knownHosts.entries, hostname, port, keyType, keyBase64, alias);
        const surviving: KnownHostsEntry[] = [];
        let replacedInPlace = false;

        // Descending line order: deleting a line shifts the ones after it
        const ordered = [...conflicts].sort((a, b) => a.file === b.file ? b.line - a.line : a.file.localeCompare(b.file));

        for (const entry of ordered) {
            if (!knownHosts.userFiles.includes(entry.file)) {
                surviving.push(entry);
                continue;
            }
            try {
                if (!replacedInPlace && await replaceHostKey(entry, hostname, port, keyBase64, alias)) {
                    replacedInPlace = true;
                } else if (!await removeHostFromEntry(entry, hostname, port, alias)) {
                    surviving.push(entry);
                }
            } catch (e) {
                this.logger.error(`Couldn't update ${entry.file}`, e);
                surviving.push(entry);
            }
        }

        if (!replacedInPlace && !surviving.length) {
            await this.rememberHostKey(knownHosts.userFile, hostname, port, keyType, keyBase64, alias);
        }

        return surviving;
    }

    // Failing to write the file shouldn't block the connection
    private async rememberHostKey(file: string | undefined, hostname: string, port: number, keyType: string, keyBase64: string, alias?: string): Promise<void> {
        if (!file) {
            this.logger.info(`Not recording the ${keyType} host key for ${hostname}: UserKnownHostsFile is 'none'`);
            return;
        }
        this.logger.info(`Adding ${keyType} host key for ${hostname} to ${file}`);
        try {
            await appendHostKey(file, hostname, port, keyType, keyBase64, alias);
        } catch (e) {
            this.logger.error(`Couldn't add the host key for ${hostname} to ${file}`, e);
        }
    }

    private openAgentForwardSession(): Promise<string | undefined> {
        // No pty here on purpose: a pty echoes back whatever is written to the
        // channel before the remote shell executes it, which would otherwise be
        // mistaken for the command's actual output. `exec cat` keeps the process
        // (and therefore the channel's agent-forwarding socket) alive indefinitely
        // after printing the socket path once.
        return this.sshConnection!.execChannel('echo "$SSH_AUTH_SOCK"; exec cat').then(channel => {
            this.agentForwardSession?.close();
            this.agentForwardSession = channel;

            return new Promise<string | undefined>(resolve => {
                let buffer = '';
                let resolved = false;

                const finish = (value: string | undefined) => {
                    if (!resolved) {
                        resolved = true;
                        channel.removeListener('data', onData);
                        channel.removeListener('close', onClose);
                        clearTimeout(timer);
                        resolve(value);
                    }
                };

                const onData = (data: Buffer) => {
                    buffer += data.toString();
                    const newlineIdx = buffer.indexOf('\n');
                    if (newlineIdx < 0) {
                        return;
                    }
                    // A forwarded SSH_AUTH_SOCK is always an absolute path. Anything else
                    // (e.g. a non-POSIX remote echoing the command back verbatim) is rejected
                    // rather than exported as a bogus value.
                    const value = buffer.slice(0, newlineIdx).trim();
                    finish(value.startsWith('/') ? value : undefined);
                };

                // On a non-POSIX remote the `echo`d line ends the command and the channel
                // closes without a usable path; resolve now instead of waiting for the timeout.
                const onClose = () => finish(undefined);

                const timer = setTimeout(() => {
                    this.logger.trace('Timed out waiting for remote SSH_AUTH_SOCK');
                    finish(undefined);
                }, 5000);

                channel.on('data', onData);
                channel.on('close', onClose);
            });
        });
    }

    private async openTunnel(localPort: number, remotePortOrSocketPath: number | string) {
        localPort = localPort > 0 ? localPort : await findRandomPort();

        const disposables: vscode.Disposable[] = [];
        const remotePort = typeof remotePortOrSocketPath === 'number' ? remotePortOrSocketPath : undefined;
        const remoteSocketPath = typeof remotePortOrSocketPath === 'string' ? remotePortOrSocketPath : undefined;
        if (this.socksTunnel && remotePort) {
            const forwardingServer = await new Promise<net.Server>((resolve, reject) => {
                this.logger.trace(`Creating forwarding server ${localPort}(local) => ${this.socksTunnel!.localPort!}(socks) => ${remotePort}(remote)`);
                const socksOptions: SocksClientOptions = {
                    proxy: {
                        host: '127.0.0.1',
                        port: this.socksTunnel!.localPort!,
                        type: 5
                    },
                    command: 'connect',
                    destination: {
                        host: '127.0.0.1',
                        port: remotePort
                    }
                };
                const server: net.Server = net.createServer()
                    .on('error', reject)
                    .on('connection', async (socket: net.Socket) => {
                        try {
                            // Without a listener, a reset connection (common on Windows) is an uncaught error
                            socket.on('error', () => socket.destroy());
                            const { socket: socksSocket } = await SocksClient.createConnection(socksOptions);
                            socksSocket.on('error', () => socksSocket.destroy());
                            socket.pipe(socksSocket);
                            socksSocket.pipe(socket);
                            socket.once('close', () => socksSocket.destroy());
                            socksSocket.once('close', () => socket.destroy());
                        } catch (error) {
                            this.logger.error(`Error while creating SOCKS connection`, error);
                            // So that the other side notices, instead of waiting for an answer
                            socket.destroy();
                        }
                    })
                    .on('listening', () => resolve(server))
                    .listen(localPort, '127.0.0.1');
            });
            disposables.push({
                dispose: () => forwardingServer.close(() => {
                    this.logger.trace(`SOCKS forwading server closed`);
                }),
            });
        } else {
            this.logger.trace(`Opening tunnel ${localPort}(local) => ${remotePortOrSocketPath}(remote)`);
            const tunnelConfig = await this.sshConnection!.addTunnel({
                name: `ssh_tunnel_${localPort}_${remotePortOrSocketPath}`,
                remoteAddr: '127.0.0.1',
                remotePort,
                remoteSocketPath,
                localPort
            });
            disposables.push({
                dispose: () => {
                    this.sshConnection?.closeTunnel(tunnelConfig.name);
                    this.logger.trace(`Tunnel ${tunnelConfig.name} closed`);
                }
            });
        }

        return new TunnelInfo(localPort, remotePortOrSocketPath, disposables);
    }

    /** Runs a prompt. The time until the user answers does not count for the connection timeout. */
    private async waitForUser<T>(prompt: () => Thenable<T>): Promise<T> {
        this.openPrompts++;
        try {
            return await prompt();
        } finally {
            this.openPrompts--;
        }
    }

    private getSSHAuthHandler(sshUser: string, sshHostName: string, sshPort: number, identityKeys: SSHKey[], preferredAuthentications: string[]) {
        let passwordRetryCount = PASSWORD_RETRY_COUNT;
        let keyboardRetryCount = PASSWORD_RETRY_COUNT;
        identityKeys = identityKeys.slice();
        const passwordKey = `${sshUser}@${sshHostName}:${sshPort}`;
        // The password that worked before is tried once, without asking
        let rememberedPassword = this.passwords.get(passwordKey) ?? this.handedOver.get(`password:${passwordKey}`);
        return async (methodsLeft: string[] | null, _partialSuccess: boolean | null, callback: ssh2.NextAuthHandler) => {
            if (methodsLeft === null) {
                this.logger.info(`Trying no-auth authentication`);

                return callback({
                    type: 'none',
                    username: sshUser,
                });
            }
            if (methodsLeft.includes('publickey') && identityKeys.length && preferredAuthentications.includes('publickey')) {
                const identityKey = identityKeys.shift()!;

                if (identityKey.parsedKey) {
                    this.logger.info(`Trying publickey authentication: ${identityKey.filename} ${identityKey.parsedKey.type} SHA256:${identityKey.fingerprint}`);

                    if (identityKey.agentSupport) {
                        const { parsedKey } = identityKey;

                        return callback({
                            type: 'agent',
                            username: sshUser,
                            agent: new class extends ssh2.OpenSSHAgent {
                                // Only return the current key
                                override getIdentities(callback: (err: Error | undefined, publicKeys?: ParsedKey[]) => void): void {
                                    callback(undefined, [parsedKey]);
                                }
                            }(this.sshAgentSock!)
                        });
                    }
                    if (identityKey.isPrivate) {
                        return callback({
                            type: 'publickey',
                            username: sshUser,
                            key: identityKey.parsedKey
                        });
                    }
                }

                if (!await fileExists(identityKey.filename)) {
                    // Try next identity file
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    return callback(null as any);
                }

                const unlockedKey = this.unlockedKeys.get(identityKey.filename);
                if (unlockedKey) {
                    return callback({ type: 'publickey', username: sshUser, key: unlockedKey });
                }

                const keyBuffer = await fs.promises.readFile(identityKey.filename);
                let result = ssh2.utils.parseKey(keyBuffer); // First try without passphrase
                if (result instanceof Error && result.message.includes('but no passphrase given')) {
                    let passphraseRetryCount = PASSPHRASE_RETRY_COUNT;
                    const known = this.handedOver.get(`passphrase:${identityKey.filename}`);
                    if (known) {
                        result = ssh2.utils.parseKey(keyBuffer, known);
                        if (!(result instanceof Error)) {
                            this.passphrases.set(identityKey.filename, known);
                        }
                    }
                    while (result instanceof Error && passphraseRetryCount > 0) {
                        const passphrase = await this.waitForUser(() => vscode.window.showInputBox({
                            title: `Enter passphrase for ${identityKey.filename}`,
                            prompt: passphraseRetryCount < PASSPHRASE_RETRY_COUNT ? 'That passphrase is not correct. Try again.' : undefined,
                            password: true,
                            ignoreFocusOut: true
                        }));
                        if (!passphrase) {
                            break;
                        }
                        result = ssh2.utils.parseKey(keyBuffer, passphrase);
                        if (!(result instanceof Error)) {
                            this.passphrases.set(identityKey.filename, passphrase);
                        }
                        passphraseRetryCount--;
                    }
                }
                if (!result || result instanceof Error) {
                    // Try next identity file
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    return callback(null as any);
                }

                const key = Array.isArray(result) ? result[0] : result;
                this.unlockedKeys.set(identityKey.filename, key);
                return callback({
                    type: 'publickey',
                    username: sshUser,
                    key
                });
            }
            if (methodsLeft.includes('password') && passwordRetryCount > 0 && preferredAuthentications.includes('password')) {
                if (passwordRetryCount === PASSWORD_RETRY_COUNT) {
                    this.logger.info(`Trying password authentication`);
                }

                let password = rememberedPassword;
                rememberedPassword = undefined;
                if (!password) {
                    this.passwords.delete(passwordKey);
                    password = await this.waitForUser(() => vscode.window.showInputBox({
                        title: `Enter password for ${sshUser}@${sshHostName}`,
                        prompt: passwordRetryCount < PASSWORD_RETRY_COUNT ? 'That password was not accepted. Try again.' : undefined,
                        password: true,
                        ignoreFocusOut: true
                    }));
                    passwordRetryCount--;
                }
                if (!password) {
                    this.rejection = new ConnectionCancelledError('The connection was cancelled at the password prompt.');
                    return callback(NO_MORE_METHODS);
                }

                // Removed again above if the server asks once more
                this.passwords.set(passwordKey, password);
                return callback({
                    type: 'password',
                    username: sshUser,
                    password
                });
            }
            if (methodsLeft.includes('password') && passwordRetryCount === 0 && preferredAuthentications.includes('password')) {
                // Refused every time. With keyboard-interactive the same question would come three more times.
                return callback(NO_MORE_METHODS);
            }
            if (methodsLeft.includes('keyboard-interactive') && keyboardRetryCount > 0 && preferredAuthentications.includes('keyboard-interactive')) {
                if (keyboardRetryCount === PASSWORD_RETRY_COUNT) {
                    this.logger.info(`Trying keyboard-interactive authentication`);
                }

                return callback({
                    type: 'keyboard-interactive',
                    username: sshUser,
                    prompt: async (_name, _instructions, _instructionsLang, prompts, finish) => {
                        const responses: string[] = [];
                        for (const prompt of prompts) {
                            // Only a password can be used again, unlike a one-time code
                            const isPassword = prompts.length === 1 && !prompt.echo && /^[^:]*password[^:]*:?\s*$/i.test(prompt.prompt) && !/one[- ]?time|otp/i.test(prompt.prompt);
                            let response = isPassword ? rememberedPassword : undefined;
                            if (response) {
                                rememberedPassword = undefined;
                            } else {
                                if (isPassword) {
                                    this.passwords.delete(passwordKey);
                                }
                                response = await this.waitForUser(() => vscode.window.showInputBox({
                                    title: isPassword ? `Enter password for ${sshUser}@${sshHostName}` : `(${sshUser}@${sshHostName}) ${prompt.prompt}`,
                                    prompt: isPassword && keyboardRetryCount < PASSWORD_RETRY_COUNT ? 'That password was not accepted. Try again.' : undefined,
                                    password: !prompt.echo,
                                    ignoreFocusOut: true
                                }));
                            }
                            if (response === undefined) {
                                keyboardRetryCount = 0;
                                this.rejection = new ConnectionCancelledError('The connection was cancelled at the password prompt.');
                                break;
                            }
                            if (isPassword) {
                                this.passwords.set(passwordKey, response);
                            }
                            responses.push(response);
                        }
                        keyboardRetryCount--;
                        finish(responses);
                    }
                });
            }

            callback(NO_MORE_METHODS);
        };
    }

    dispose() {
        this.closeConnection();
        this.labelFormatterDisposable?.dispose();
        this.handover.dispose();
    }

    /**
     * Closes the connection and everything that uses it. Also runs before each reconnection: the old
     * connection can still look alive to this computer, for example after it slept.
     */
    private closeConnection() {
        this.nativeSshKeepalive?.dispose();
        disposeAll(this.tunnels);
        this.agentForwardSession?.close();
        this.agentForwardSession = undefined;
        this.socksTunnel = undefined;
        // If there's proxy connections then just close the parent connection
        void this.sshConnection?.close();
        this.sshConnection = undefined;
        void this.proxyConnections[0]?.close();
        this.proxyConnections = [];
        this.proxyCommandProcess?.kill();
        this.proxyCommandProcess = undefined;

        this.nativeManager?.dispose();
        this.nativeManager = undefined;
        this.nativeAskpassServer?.dispose();
        this.nativeAskpassServer = undefined;
    }
}
