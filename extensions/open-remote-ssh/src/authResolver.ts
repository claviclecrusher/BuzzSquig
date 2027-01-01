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
import { getProxyJumpPort, resolveProxyJumps, spawnProxyCommand } from './ssh/proxy';
import { getSendEnvVars } from './ssh/sendEnv';
import { agentSocketOf, gatherIdentityFiles, SSHKey } from './ssh/identityFiles';
import { untildify, exists as fileExists } from './common/files';
import { findRandomPort } from './common/ports';
import { disposeAll } from './common/disposable';
import { installCodeServer, findServerInstallPath, ServerInstallInputs } from './serverSetup';
import { ConnectionCancelledError, ConnectionTarget, describeConnectionError, HostKeyError } from './connectionError';
import { isWindows, RemotePlatform } from './common/platform';
import { resolveNativeScpExecutable, resolveNativeSshExecutable } from './native/nativeSshConnection';
import { NativeSshConnectionOptions, NativeSshManager } from './native/nativeSshManager';
import { AskPassServer } from './native/nativeSshAskpass';
import { NativeSshRegistry } from './native/nativeSshRegistry';
import { SecretHandover } from './secretHandover';
import { RecentHosts } from './remoteLocationHistory';
import { connectToNode, pickFolderAfterConnecting } from './commands';
import type { NodeLogin } from './ssh/slurm';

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
 * How to log in to a node of a Slurm cluster: like to the host `via`, through it, but with the user and port that the SSH configuration
 * on the host has for the node. Settings on this computer for the name of the node
 * are not used, because another cluster can have a node of the same name. For the same reason its key is known by both names.
 */
function nodeConfiguration(sshconfig: SSHConfiguration, via: SSHDestination, { name, hostname, user, port }: Omit<NodeLogin, 'address'>): HostConfiguration {
    const { ProxyCommand: _proxyCommand, ...config } = sshconfig.getHostConfiguration(via.hostname);
    const login = user ?? via.user;
    return { ...config, ...(login ? { User: login } : {}), HostName: hostname, Port: String(port), ProxyJump: via.toString(), HostKeyAlias: `${via.hostname}/${name}` } as unknown as HostConfiguration;
}

/** The address that the configuration has for a host, or else its name. */
function hostNameOf({ hostname }: SSHDestination, config: HostConfiguration): string {
    return config['HostName'] ? SSHConfiguration.interpolate(config['HostName'], { '%': '%', 'h': hostname }) : hostname;
}

/** The name a password is kept by. */
function passwordKey(user: string, hostname: string, port: number): string {
    return `${user}@${hostname}:${port}`;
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

/** The reason `ADMINISTRATIVELY_PROHIBITED` for not opening a channel, in RFC 4254. */
const FORWARDING_PROHIBITED = 1;

export class RemoteSSHResolver implements vscode.RemoteAuthorityResolver, vscode.Disposable {

    private proxyConnections: SSHConnection[] = [];
    private sshConnection: SSHClient | undefined;
    private proxyCommandProcess: cp.ChildProcessWithoutNullStreams | undefined;
    private agentForwardSession: SSHExecChannel | undefined;
    /** Opens a connection to a node of the Slurm cluster through the host. */
    private connectToNode: ((node: NodeLogin) => Promise<SSHConnection>) | undefined;

    private readonly _onDidConnect = new vscode.EventEmitter<SSHDestination>();
    /** After the first connection of this window. */
    readonly onDidConnect = this._onDidConnect.event;

    private socksTunnel: SSHTunnelConfig | undefined;
    private tunnels: vscode.Disposable[] = [];

    private labelFormatterDisposable: vscode.Disposable | undefined;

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
            title: `SSH ${destination.label}`,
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

    /** The connection to the host of this window. Fails while there is none, and with the programs of OpenSSH. */
    get host(): SSHClient {
        if (!this.sshConnection) {
            throw new Error('There is no connection to the host.');
        }
        return this.sshConnection;
    }

    /** Where the connection of this window leads to. */
    get address(): ConnectionTarget | undefined {
        return this.target;
    }

    /** Connects to a node of the host. The connection ends with the one to the host. */
    async openNode(node: NodeLogin): Promise<SSHConnection> {
        if (!this.connectToNode) {
            throw new Error('There is no connection to the host.');
        }
        return this.connectToNode(node);
    }

    /** Gives the next window what was typed to log in. */
    private handOver(): Promise<void> {
        return this.handover.put(new Map([
            ...[...this.passwords].map(([key, secret]): [string, string] => [`password:${key}`, secret]),
            ...[...this.passphrases].map(([key, secret]): [string, string] => [`passphrase:${key}`, secret]),
        ]));
    }

    /** Opens a window on a node of the host of this window. */
    async openNodeWindow(host: SSHDestination, login: NodeLogin, reuseWindow: boolean): Promise<void> {
        await this.handOver();
        connectToNode(host, login, reuseWindow);
    }

    /** After the first connection of this window. Nothing here may keep it from being used. */
    private async connected(destination: SSHDestination, sshconfig: SSHConfiguration): Promise<void> {
        try {
            await this.handOver();
            if (!destination.via && !sshconfig.getAllConfiguredHosts().includes(destination.hostname)) {
                await this.recentHosts.add(destination.toString());
            }
        } catch (e) {
            this.logger.error(`Couldn't remember the connection`, e);
        }
        this._onDidConnect.fire(destination);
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
                : await vscode.window.showErrorMessage(`Could not connect to "${destination.label}"`, { modal: true, detail: problem.message }, retry, showLog, close);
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
        const settings = vscode.workspace.getConfiguration('remote.SSH');
        const enableDynamicForwarding = settings.get<boolean>('enableDynamicForwarding', true)!;
        const enableAgentForwarding = settings.get<boolean>('enableAgentForwarding', true)!;
        const configuredTimeout = settings.get<number>('connectTimeout', 60)!;
        const connectTimeout = isReconnecting ? Math.min(configuredTimeout, RECONNECT_TIMEOUT) : configuredTimeout;
        const verifyUnknownHosts = settings.get<HostVerificationPolicy>('verifyUnknownHosts', 'ask')!;
        const verifyKnownHosts = settings.get<HostVerificationPolicy>('verifyKnownHosts', 'reject')!;
        const sshHostConfig = destination.via ? nodeConfiguration(sshconfig, new SSHDestination(destination.via, destination.user, destination.port), {
            name: destination.hostname, hostname: destination.address ?? destination.hostname, user: destination.nodeUser, port: destination.nodePort ?? 22
        }) : sshconfig.getHostConfiguration(destination.hostname);
        const sshHostName = hostNameOf(destination, sshHostConfig);
        // Like OpenSSH: what the address says goes before the configuration. For a node, its configuration has what the address says.
        const addressed = destination.via ? undefined : destination;
        const sshUser = addressed?.user || sshHostConfig['User'] || os.userInfo().username || ''; // https://github.com/openssh/openssh-portable/blob/5ec5504f1d328d5bfa64280cd617c3efec4f78f3/sshconnect.c#L1561-L1562
        const sshPort = addressed?.port || parseInt(sshHostConfig['Port'], 10) || 22;
        this.target = { hostname: sshHostName, port: sshPort, user: sshUser };

        const inputs: ServerInstallInputs = {
            serverDownloadUrlTemplate: settings.get<string>('serverDownloadUrlTemplate'),
            serverVersion: settings.get<ServerVersion>('serverVersion', 'match'),
            extensionIds: settings.get<string[]>('defaultExtensions', []),
            envVariables: [],
            sendEnvVars: {},
            remotePlatform: settings.get<Record<string, RemotePlatform>>('remotePlatform', {})[destination.via ?? destination.hostname],
            useSocketPath: settings.get<boolean>('remoteServerListenOnSocket', false),
            customInstallPath: findServerInstallPath(destination.via ?? destination.hostname, settings.get<Record<string, string>>('serverInstallPath', {})),
            localServerDownload: settings.get<'auto' | 'always' | 'off'>('localServerDownload', 'auto'),
        };
        if (settings.get<string>('connectionBackend', 'ssh2') === 'native') {
            if (destination.via) {
                throw new Error(`Nodes of a cluster need the setting remote.SSH.connectionBackend to be "ssh2".`);
            }
            return this.connectNative(destination, settings, connectTimeout, inputs);
        }

        // Each host on the way has its own: `name` is the one it has in the configuration.
        const interpolatorFor = (name: string, { hostname, port, user }: ConnectionTarget, config: HostConfiguration) => {
            const values = {
                '%': '%',
                'd': os.homedir(),
                'h': hostname,
                'i': os.userInfo().uid.toString(),
                'k': config['HostKeyAlias'] || name,
                'L': os.hostname(),
                'l': os.hostname(),
                'n': name,
                'p': port.toString(),
                'r': user,
                'u': os.userInfo().username || '',
            };
            return (value: string) => SSHConfiguration.interpolatePath(value, values);
        };
        // Like OpenSSH: without an agent there is nothing to forward, and the connection works all the same.
        const agentToForward = (config: HostConfiguration, socket: string | undefined) => enableAgentForwarding && socket && (config['ForwardAgent'] || 'no').toLowerCase() === 'yes'
            ? new ssh2.OpenSSHAgent(socket)
            : undefined;

        let proxyStream: ssh2.ClientChannel | stream.Duplex | undefined;

        // A node mostly has the users of its host, so the password of the host is tried there for the same user before asking
        let hostLogin: { readonly user: string; readonly password: string; readonly interpolate: (value: string) => string } | undefined;

        // To the host itself, or to one on the way to it, through what was opened before it. Or to one of its nodes.
        const createConnection = async (name: string, { hostname, port, user }: ConnectionTarget, config: HostConfiguration, isNode = false, sock = proxyStream) => {
            // A node is logged in to like its host, so with the same keys.
            const interpolate = isNode && hostLogin ? hostLogin.interpolate : interpolatorFor(name, { hostname, port, user }, config);
            const agentSocket = agentSocketOf(config['IdentityAgent'], interpolate);
            const preferredAuthentications = config['PreferredAuthentications']?.split(',').map(s => s.trim()) ?? ['publickey', 'password', 'keyboard-interactive'];
            const identityFiles = config['IdentityFile']?.map(file => untildify(interpolate(file))) ?? [];
            const identitiesOnly = (config['IdentitiesOnly'] || 'no').toLowerCase() === 'yes';
            const identityKeys = await gatherIdentityFiles(identityFiles, agentSocket, identitiesOnly, this.logger);
            const authHandler = this.getSSHAuthHandler(user, hostname, port, identityKeys, agentSocket, preferredAuthentications, isNode && hostLogin?.user === user ? hostLogin.password : undefined);
            if (!isNode) {
                hostLogin = { user, password: passwordKey(user, hostname, port), interpolate };
            }
            const agent = agentToForward(config, agentSocket);
            const knownHostsConfig: KnownHostsFilesConfig = {
                ...config,
                UserKnownHostsFile: config['UserKnownHostsFile'] && [config['UserKnownHostsFile']].flat().map(interpolatorFor(name, { hostname, port, user }, config)),
            };
            return new SSHConnection({
                host: !sock ? hostname : undefined,
                port: !sock ? port : undefined,
                sock,
                username: user,
                readyTimeout: connectTimeout * 1000,
                isWaitingForUser: () => this.openPrompts > 0,
                ...getKeepAlive(config),
                strictVendor: false,
                agentForward: !!agent,
                agent,
                hostVerifier: this.createHostVerifier(name, hostname, port, knownHostsConfig, verifyUnknownHosts, verifyKnownHosts),
                authHandler: (methodsLeft, partialSuccess, callback) => (authHandler(methodsLeft, partialSuccess, callback), undefined)
            });
        };

        // Create proxy jump connections if any
        if (sshHostConfig['ProxyJump']) {
            const proxyJumps = resolveProxyJumps(
                sshHostConfig['ProxyJump'],
                (host) => sshconfig.getHostConfiguration(host)
            );
            for (let i = 0; i < proxyJumps.length; i++) {
                const [proxy, proxyHostConfig] = proxyJumps[i];
                const proxyHostName = hostNameOf(proxy, proxyHostConfig);
                const proxyUser = proxy.user || proxyHostConfig['User'] || (destination.via ? os.userInfo().username : sshUser);
                const proxyPort = getProxyJumpPort(proxy, proxyHostConfig);

                const proxyConnection = await createConnection(proxy.hostname, { hostname: proxyHostName, port: proxyPort, user: proxyUser }, proxyHostConfig);
                this.proxyConnections.push(proxyConnection);

                const nextProxyJump = i < proxyJumps.length - 1 ? proxyJumps[i + 1] : undefined;
                const destIP = nextProxyJump ? hostNameOf(...nextProxyJump) : sshHostName;
                const destPort = nextProxyJump ? getProxyJumpPort(nextProxyJump[0], nextProxyJump[1]) : sshPort;
                proxyStream = await proxyConnection.forwardOut('127.0.0.1', 0, destIP, destPort);
            }
        } else if (sshHostConfig['ProxyCommand']) {
            const child = spawnProxyCommand(sshHostConfig['ProxyCommand'], {
                '%': '%',
                'h': sshHostName,
                'n': destination.hostname,
                'p': sshPort.toString(),
                'r': sshUser,
            }, this.logger);
            proxyStream = stream.Duplex.from({ readable: child.stdout, writable: child.stdin });
            this.proxyCommandProcess = child;
        }

        const connection = this.sshConnection = await createConnection(destination.hostname, this.target, sshHostConfig, !!destination.via);

        onProgress('Connecting...');
        await connection.connect();
        if (!destination.via) {
            this.connectToNode = async login => {
                const { name } = login;
                const target = { hostname: login.hostname, port: login.port, user: login.user ?? sshUser };
                this.rejection = undefined;
                try {
                    const channel = await connection.forwardOut('127.0.0.1', 0, target.hostname, target.port);
                    const node = await createConnection(name, target, nodeConfiguration(sshconfig, destination, login), true, channel);
                    return await node.connect();
                } catch (e) {
                    this.logger.error(`Couldn't connect to the node ${name}`, e);
                    throw new Error(describeConnectionError(this.rejection ?? e, target).message);
                }
            };
        }
        onProgress('Preparing the server, longer the first time...');

        const envVariables: Record<string, string | null> = {};
        if (agentToForward(sshHostConfig, agentSocketOf(sshHostConfig['IdentityAgent'], interpolatorFor(destination.hostname, this.target, sshHostConfig)))) {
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

        const installResult = await installCodeServer(this.sshConnection, { ...inputs, sendEnvVars: getSendEnvVars(sshHostConfig, this.logger) }, this.logger, onProgress);

        this.checkForwarding(connection, destination, installResult.listeningOn);

        if (enableDynamicForwarding) {
            const socksPort = await findRandomPort();
            this.socksTunnel = await this.sshConnection!.addTunnel({
                name: `ssh_tunnel_socks_${socksPort}`,
                localPort: socksPort,
                socks: true
            });
        }

        const localPort = await this.openTunnel(installResult.listeningOn);
        return this.connectedTo(destination, localPort, installResult.connectionToken, envVariables);
    }

    /** Says why the window gets no connection when the SSH server forwards no ports. Nothing waits for it. */
    private async checkForwarding(connection: SSHConnection, { label }: SSHDestination, listeningOn: number | string): Promise<void> {
        try {
            if (typeof listeningOn === 'number') {
                (await connection.forwardOut('127.0.0.1', 0, '127.0.0.1', listeningOn)).destroy();
            }
        } catch (error) {
            this.logger.error('The port of the server cannot be reached', error);
            if ((error as { reason?: number }).reason === FORWARDING_PROHIBITED) {
                void vscode.window.showErrorMessage(`The SSH server of "${label}" does not allow port forwarding, which the editor needs to reach its part there. Whoever runs the server can allow it with "AllowTcpForwarding yes" in /etc/ssh/sshd_config.`);
            }
        }
    }

    /** Connects with the programs of OpenSSH on this computer instead of ssh2. */
    private async connectNative(destination: SSHDestination, settings: vscode.WorkspaceConfiguration, connectTimeout: number, inputs: ServerInstallInputs): Promise<vscode.ResolverResult> {
        try {
            if (inputs.useSocketPath) {
                throw new Error('remoteServerListenOnSocket not supported in native connection mode yet');
            }

            const sshExecutable = await resolveNativeSshExecutable(settings.get<string>('path', ''));
            const scpExecutable = await resolveNativeScpExecutable(sshExecutable);

            const socksPort = await findRandomPort();
            const sshArgs: string[] = ['-v', '-T', '-D', String(socksPort), '-o', `ConnectTimeout=${connectTimeout}`];
            const scpArgs: string[] = ['-o', `ConnectTimeout=${connectTimeout}`];

            const marker = crypto.randomBytes(12).toString('hex');
            const connection: NativeSshConnectionOptions = {
                // Another user or port is another connection
                authorityKey: encodeURIComponent(destination.toString()),
                sshExecutable,
                sshArgs,
                scpExecutable,
                scpArgs,
                label: marker,
                remotePlatform: inputs.remotePlatform,
                socksPort,
                sshDestination: destination
            };

            const registry = await NativeSshRegistry.forAuthority(this.context.globalStorageUri.fsPath, connection.authorityKey, this.context.extension.packageJSON.version);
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
            if (settings.get<boolean>('enableAgentForwarding', true)) {
                envVariables['SSH_AUTH_SOCK'] = null;
            }

            const registryEntry = await manager.initialize({ ...inputs, envVariables: Object.keys(envVariables) });

            if (!registryEntry.socksPort || typeof registryEntry.listeningOn !== 'number') {
                throw new Error('Tunnel without socks port not supported yet');
            }
            const localPort = await this.openSocksTunnel(registryEntry.socksPort, registryEntry.listeningOn);

            for (const key of Object.keys(envVariables)) {
                const value = registryEntry[key];
                if (value !== undefined && typeof value === 'string') {
                    envVariables[key] = value;
                }
            }

            return this.connectedTo(destination, localPort, registryEntry.connectionToken, envVariables);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.error('Native SSH bootstrap failed', message);
            throw vscode.RemoteAuthorityResolverError.NotAvailable(`Native OpenSSH backend failed to initialize: ${message}`);
        }
    }

    /** The end of a connection attempt, for both backends: the terminals, the views and the workbench get what they need. */
    private connectedTo(destination: SSHDestination, localPort: number, connectionToken: string, envVariables: Record<string, string | null>): vscode.ResolverResult {
        // Update terminal env variables
        this.context.environmentVariableCollection.persistent = false;
        for (const [key, value] of Object.entries(envVariables)) {
            if (value) {
                this.context.environmentVariableCollection.replace(key, value);
            }
        }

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
                workspaceSuffix: `SSH: ${destination.label}` + (!destination.via && destination.port && destination.port !== 22 ? `:${destination.port}` : '')
            }
        });

        const resolvedResult: vscode.ResolverResult = new vscode.ResolvedAuthority('127.0.0.1', localPort, connectionToken);
        resolvedResult.extensionHostEnv = envVariables;
        return resolvedResult;
    }

    // @types/ssh2 predates the current runtime and types the key as a string;
    // without `hostHash` set, ssh2 actually passes the raw key blob and
    // supports an async verify callback.
    private createHostVerifier(name: string, hostname: string, port: number, hostConfig: KnownHostsFilesConfig, unknownPolicy: HostVerificationPolicy, knownPolicy: HostVerificationPolicy) {
        return ((rawKey: Buffer, verify: (valid: boolean) => void) => {
            this.checkHostKey(name, hostname, port, rawKey, hostConfig, unknownPolicy, knownPolicy)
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

    /** `name` is what the user calls the server: its name in the SSH config, or the address. */
    private async checkHostKey(name: string, hostname: string, port: number, rawKey: Buffer, hostConfig: KnownHostsFilesConfig, unknownPolicy: HostVerificationPolicy, knownPolicy: HostVerificationPolicy): Promise<boolean> {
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
                    otherTypesNote || trustStoreIncomplete ? `The key of "${name}" is not known.` : `This is the first connection to "${name}" from this computer.`,
                    { modal: true, detail: `${name === hostname ? '' : `Address: ${hostname}\n\n`}Fingerprint of its ${keyType} key:\n${fingerprint}\n\n${knownHosts.userFile ? 'Connect if this is your server. The key is remembered, and you are warned if it changes.' : 'Connect if this is your server. UserKnownHostsFile is \'none\', so the key is not remembered.'}${otherTypesNote}${readFailureNote}` },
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

    /** Forwards a local port to the port or socket of the server. Returns the local port. */
    private async openTunnel(remotePortOrSocketPath: number | string): Promise<number> {
        const remotePort = typeof remotePortOrSocketPath === 'number' ? remotePortOrSocketPath : undefined;
        if (this.socksTunnel && remotePort) {
            return this.openSocksTunnel(this.socksTunnel.localPort!, remotePort);
        }

        const localPort = await findRandomPort();
        this.logger.trace(`Opening tunnel ${localPort}(local) => ${remotePortOrSocketPath}(remote)`);
        const tunnelConfig = await this.sshConnection!.addTunnel({
            name: `ssh_tunnel_${localPort}_${remotePortOrSocketPath}`,
            remoteAddr: '127.0.0.1',
            remotePort,
            remoteSocketPath: typeof remotePortOrSocketPath === 'string' ? remotePortOrSocketPath : undefined,
            localPort
        });
        this.tunnels.push({
            dispose: () => {
                this.sshConnection?.closeTunnel(tunnelConfig.name);
                this.logger.trace(`Tunnel ${tunnelConfig.name} closed`);
            }
        });
        return localPort;
    }

    /** Forwards a local port to a port of the remote, through the SOCKS server of the connection. Returns the local port. */
    private async openSocksTunnel(socksPort: number, remotePort: number): Promise<number> {
        const localPort = await findRandomPort();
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
        this.tunnels.push({
            dispose: () => forwardingServer.close(() => {
                this.logger.trace(`SOCKS forwading server closed`);
            }),
        });
        return localPort;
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

    private getSSHAuthHandler(sshUser: string, sshHostName: string, sshPort: number, identityKeys: SSHKey[], agentSocket: string | undefined, preferredAuthentications: string[], likePassword?: string) {
        let passwordRetryCount = PASSWORD_RETRY_COUNT;
        let keyboardRetryCount = PASSWORD_RETRY_COUNT;
        identityKeys = identityKeys.slice();
        const key = passwordKey(sshUser, sshHostName, sshPort);
        // The password that worked before is tried once, without asking
        let rememberedPassword = this.passwords.get(key) ?? this.handedOver.get(`password:${key}`) ?? (likePassword && this.passwords.get(likePassword));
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
                            }(agentSocket!)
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

                const privateKey = Array.isArray(result) ? result[0] : result;
                this.unlockedKeys.set(identityKey.filename, privateKey);
                return callback({
                    type: 'publickey',
                    username: sshUser,
                    key: privateKey
                });
            }
            if (methodsLeft.includes('password') && passwordRetryCount > 0 && preferredAuthentications.includes('password')) {
                if (passwordRetryCount === PASSWORD_RETRY_COUNT) {
                    this.logger.info(`Trying password authentication`);
                }

                let password = rememberedPassword;
                rememberedPassword = undefined;
                if (!password) {
                    this.passwords.delete(key);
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
                this.passwords.set(key, password);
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
                                    this.passwords.delete(key);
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
                                this.passwords.set(key, response);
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
        this._onDidConnect.dispose();
    }

    /**
     * Closes the connection and everything that uses it. Also runs before each reconnection: the old
     * connection can still look alive to this computer, for example after it slept.
     */
    private closeConnection() {
        disposeAll(this.tunnels);
        this.connectToNode = undefined;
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
