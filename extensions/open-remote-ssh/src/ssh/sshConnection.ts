// From https://github.com/sanketbajoria/ssh2-promise

import * as net from 'net';
import * as fs from 'fs';
import { Client, ClientChannel, ClientErrorExtensions, ExecOptions, ConnectConfig, SFTPWrapper } from 'ssh2';
import { Server } from 'net';
import socks from 'simple-socks';
// eslint-disable-next-line no-duplicate-imports
import type { DestinationInfo, OriginInfo, ConnectionOptionsCallback } from 'simple-socks';
import { isString } from '@zokugun/is-it-type';

export interface SSHConnectConfig extends ConnectConfig {
    /** Returns whether a prompt waits for the user: that time does not count for `readyTimeout`. */
    isWaitingForUser?: () => boolean;
}

export interface SSHTunnelConfig {
    /** Remote Address to connect */
    remoteAddr?: string;
    /** Local port to bind to. By default, it will bind to a random port, if not passed */
    localPort?: number;
    /** Remote Port to connect */
    remotePort?: number;
    /** Remote socket path to connect */
    remoteSocketPath?: string;
    socks?: boolean;
    /**  Unique name */
    name?: string;
}

export default class SSHConnection {

    private activeTunnels: { [index: string]: SSHTunnelConfig & { server: Server } } = {};
    private __$connectPromise: Promise<SSHConnection> | null = null;
    private __err: Error & ClientErrorExtensions & { code?: string } | null = null;
    private sshConnection: Client | null = null;
    private banner = '';
    private _isClosed = false;

    /** Whether the connection ended, or could not be opened. */
    get isClosed(): boolean {
        return this._isClosed;
    }

    constructor(private readonly config: SSHConnectConfig) { }

    /**
     * Start a command and return its channel as soon as it's opened, without
     * waiting for it to finish. No pty is allocated, so there's
     * no local echo of anything written to the channel.
     */
    execChannel(cmd: string, options: ExecOptions = {}): Promise<ClientChannel> {
        return this.connect().then(() => {
            return new Promise<ClientChannel>((resolve, reject) => {
                this.sshConnection!.exec(cmd, options, (err, stream) => err ? reject(err) : resolve(stream));
            });
        });
    }

    /**
     * Exec a command
     */
    exec(cmd: string, params?: Array<string>, options: ExecOptions = {}): Promise<{ stdout: string; stderr: string }> {
        cmd += (Array.isArray(params) ? (' ' + params.join(' ')) : '');
        return this.connect().then(() => {
            return new Promise((resolve, reject) => {
                this.sshConnection!.exec(cmd, options, (err, stream) => {
                    if (err) {
                        return reject(err);
                    }
                    // A character outside of ASCII can come in two pieces.
                    stream.setEncoding('utf8');
                    stream.stderr.setEncoding('utf8');
                    let stdout = '';
                    let stderr = '';
                    stream.on('close', function () {
                        return resolve({ stdout, stderr });
                    }).on('data', function (data: string) {
                        stdout += data;
                    }).stderr.on('data', function (data: string) {
                        stderr += data;
                    });
                });
            });
        });
    }

    upload(localPath: string, remotePath: string): Promise<void> {
        return this.connect().then(() => new Promise<void>((resolve, reject) => {
            this.sshConnection!.exec(`cat > "${remotePath}"`, (err, stream) => {
                if (err) {
                    return reject(err);
                }
                let stderr = '';
                let exitCode: number | null = null;
                stream.on('exit', (code: number | null) => exitCode = code);
                stream.on('close', () => exitCode === 0 ? resolve() : reject(new Error(`Cannot write ${remotePath}: ${stderr.trim() || 'the connection was closed'}`)));
                stream.on('error', reject);
                stream.resume();
                stream.stderr.on('data', (data: Buffer) => stderr += data.toString());
                fs.createReadStream(localPath).on('error', e => {
                    reject(e);
                    stream.close();
                }).pipe(stream);
            });
        }));
    }

    /**
     * Exec a command
     */
    execPartial(cmd: string, tester: (stdout: string, stderr: string) => boolean, params?: Array<string>, options: ExecOptions = {}): Promise<{ stdout: string; stderr: string }> {
        cmd += (Array.isArray(params) ? (' ' + params.join(' ')) : '');
        return this.connect().then(() => {
            return new Promise((resolve, reject) => {
                this.sshConnection!.exec(cmd, options, (err, stream) => {
                    if (err) {
                        return reject(err);
                    }
                    // A character outside of ASCII can come in two pieces.
                    stream.setEncoding('utf8');
                    stream.stderr.setEncoding('utf8');
                    let stdout = '';
                    let stderr = '';
                    let resolved = false;
                    stream.on('close', function () {
                        if (!resolved) {
                            return resolve({ stdout, stderr });
                        }
                    }).on('data', function (data: string) {
                        stdout += data;

                        if (tester(stdout, stderr)) {
                            resolved = true;

                            return resolve({ stdout, stderr });
                        }
                    }).stderr.on('data', function (data: string) {
                        stderr += data;

                        if (tester(stdout, stderr)) {
                            resolved = true;

                            return resolve({ stdout, stderr });
                        }
                    });
                });
            });
        });
    }

    /** Opens the files of the server. */
    sftp(): Promise<SFTPWrapper> {
        return this.connect().then(() => new Promise((resolve, reject) => this.sshConnection!.sftp((err, sftp) => err ? reject(err) : resolve(sftp))));
    }

    /**
     * Forward out
     */
    forwardOut(srcIP: string, srcPort: number, destIP: string, destPort: number): Promise<ClientChannel> {
        return this.connect().then(() => {
            return new Promise((resolve, reject) => {
                this.sshConnection!.forwardOut(srcIP, srcPort, destIP, destPort, (err, stream) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(stream);
                });
            });
        });
    }

    /**
     * Close SSH Connection
     */
    close(): Promise<void> {
        // The connection goes first: a tunnel only finishes closing once the sockets that use it are closed
        const client = this.sshConnection;
        if (client) {
            client.end();
            // Without an answer from the other side (after sleep, or without network) `end` never finishes
            setTimeout(() => client.destroy(), 1000).unref();
        }
        return this.closeTunnel();
    }

    /**
     * Connect the SSH Connection
     */
    connect(): Promise<SSHConnection> {
        if (this.__$connectPromise) {
            return this.__$connectPromise;
        }

        this.__$connectPromise = new Promise((resolve, reject) => {
            if (!(this.config.host || this.config.sock) || !this.config.username) {
                reject(`Invalid SSH connection configuration host/username can't be empty`);
                this.__$connectPromise = null;
                return;
            }

            //Start ssh server connection
            const client = this.sshConnection = new Client();
            const stopReadyTimer = this.startReadyTimer(client);
            client.on('ready', () => {
                stopReadyTimer();
                this.__err = null;
                resolve(this);
            }).on('error', (err) => {
                // Ending a connection that took too long makes ssh2 report a general error
                if (this.__err?.level !== 'client-timeout') {
                    this.__err = err;
                }
            }).on('banner', message => {
                this.banner += message;
            }).on('close', () => {
                stopReadyTimer();
                this._isClosed = true;
                // What the server said before it refused the login, such as Slurm on a node without a job of the user
                reject(Object.assign(this.__err ?? new Error('The connection was closed by the SSH server'), { banner: this.banner.trim() }));
            }).connect({ ...this.config, readyTimeout: 0 });
        });
        return this.__$connectPromise;
    }

    /**
     * Fails the connection when it takes longer than `readyTimeout`. The timer of ssh2 also counts the
     * time in which the user types a password, and would close the connection under the prompt.
     */
    private startReadyTimer(client: Client): () => void {
        const readyTimeout = this.config.readyTimeout ?? 0;
        if (readyTimeout <= 0) {
            return () => { };
        }
        const tick = 500;
        let elapsed = 0;
        const timer = setInterval(() => {
            if (this.config.isWaitingForUser?.()) {
                return;
            }
            elapsed += tick;
            if (elapsed >= readyTimeout) {
                clearInterval(timer);
                this.__err = Object.assign(new Error('Timed out while waiting for the SSH server'), { level: 'client-timeout' });
                client.destroy();
            }
        }, tick);
        return () => clearInterval(timer);
    }

    /**
     * Add new tunnel if not exist
     */
    addTunnel(SSHTunnelConfig: SSHTunnelConfig): Promise<SSHTunnelConfig & { server: Server }> {
        SSHTunnelConfig.name = SSHTunnelConfig.name || `${SSHTunnelConfig.remoteAddr}@${SSHTunnelConfig.remotePort || SSHTunnelConfig.remoteSocketPath}`;
        if (this.activeTunnels[SSHTunnelConfig.name]) {
            return Promise.resolve(this.activeTunnels[SSHTunnelConfig.name]);
        } else {
            return new Promise((resolve, reject) => {
                let server: net.Server;
                if (SSHTunnelConfig.socks) {
                    server = socks.createServer({
                        connectionOptions: (destination, origin, defaults, callback) => {
                            this.createSshForwardTarget(destination, origin, (err, target) => {
                                if (err) {
                                    return callback(err);
                                }

                                return callback(null, {
                                    ...defaults,
                                    ...target,
                                });
                            });
                        },
                    });
                } else {
                    server = net.createServer()
                        .on('connection', (socket) => {
                            const connectStream = (stream: ClientChannel) => {
                                stream.pipe(socket);
                                socket.pipe(stream);
                                socket.once('close', () => stream.destroy());
                                stream.once('close', () => socket.destroy());
                            };
                            socket.on('error', () => socket.destroy());
                            this.connect().then(() => {
                                if (SSHTunnelConfig.remotePort) {
                                    this.sshConnection!.forwardOut('127.0.0.1', 0, SSHTunnelConfig.remoteAddr!, SSHTunnelConfig.remotePort!, (err, stream) => {
                                        if (err) {
                                            socket.destroy();
                                            return;
                                        }
                                        connectStream(stream);
                                    });
                                } else {
                                    this.sshConnection!.openssh_forwardOutStreamLocal(SSHTunnelConfig.remoteSocketPath!, (err, stream) => {
                                        if (err) {
                                            socket.destroy();
                                            return;
                                        }
                                        connectStream(stream);
                                    });
                                }
                            }).catch(() => socket.destroy());
                        });
                }

                SSHTunnelConfig.localPort = SSHTunnelConfig.localPort || 0;
                server.on('listening', () => {
                    SSHTunnelConfig.localPort = (server.address() as net.AddressInfo).port;
                    this.activeTunnels[SSHTunnelConfig.name!] = Object.assign({}, { server }, SSHTunnelConfig);
                    resolve(this.activeTunnels[SSHTunnelConfig.name!]);
                }).on('error', (err: unknown) => {
                    server.close();
                    reject(err);
                    delete this.activeTunnels[SSHTunnelConfig.name!];
                }).listen(SSHTunnelConfig.localPort, '127.0.0.1');
            });
        }
    }

    /**
     * Close the tunnel
     */
    closeTunnel(name?: string): Promise<void> {
        if (name && this.activeTunnels[name]) {
            return new Promise((resolve) => {
                const tunnel = this.activeTunnels[name];
                tunnel.server.close(() => {
                    delete this.activeTunnels[name];
                    resolve();
                });
            });
        } else if (!name) {
            const tunnels = Object.keys(this.activeTunnels).map((key) => this.closeTunnel(key));
            return Promise.all(tunnels).then(() => { });
        }

        return Promise.resolve();
    }

    private createSshForwardTarget(destination: DestinationInfo, origin: OriginInfo, callback: ConnectionOptionsCallback) {
        const ssh = this.sshConnection;

        if(!ssh) {
            return callback(new Error('Not connected'));
        }

        const forwarder = net.createServer((localSocket) => {
            // This listener is for one SOCKS request only.
            forwarder.close();
            localSocket.on('error', () => localSocket.destroy());

            try {
                ssh.forwardOut(
                    origin.address,
                    origin.port,
                    destination.address,
                    destination.port,
                    (err, sshStream) => {
                        if (err) {
                            localSocket.destroy();
                            return;
                        }

                        localSocket.pipe(sshStream);
                        sshStream.pipe(localSocket);

                        localSocket.once('close', () => sshStream.destroy());
                        sshStream.once('close', () => localSocket.destroy());
                        sshStream.once('error', () => localSocket.destroy());
                    },
                );
            } catch {
                // ssh2 throws when the connection is already gone
                localSocket.destroy();
            }
        });

        forwarder.once('error', callback);

        forwarder.listen(0, '127.0.0.1', () => {
            const address = forwarder.address();

            if(address === null || isString(address)) {
                return callback(new Error(`Invalid address: ${address}`));
            }

            callback(null, {
                host: address.address,
                port: address.port,
            });
        });
    }
}
