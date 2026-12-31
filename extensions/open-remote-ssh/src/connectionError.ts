import { ServerInstallError } from './serverSetup';

/** The user closed a password, passphrase or host key prompt. */
export class ConnectionCancelledError extends Error {
    constructor(message = 'The connection was cancelled.') {
        super(message);
    }
}

/** The key of the host differs from the recorded one, is revoked, or is unknown and may not be accepted. */
export class HostKeyError extends Error {
}

export interface ConnectionProblem {
    /** What went wrong, for the user. */
    readonly message: string;
    /** Whether connecting again can help without the user doing something first. */
    readonly retry: boolean;
}

export interface ConnectionTarget {
    readonly hostname: string;
    readonly port: number;
    readonly user: string;
}

/**
 * Explains why a connection failed. `error` comes from ssh2 (with a `level`), from Node.js (with a `code`)
 * or from this extension.
 */
export function describeConnectionError(error: unknown, target: ConnectionTarget | undefined): ConnectionProblem {
    const { code, level, message, banner } = (error ?? {}) as { code?: string; level?: string; message?: string; banner?: string };
    const text = message || String(error);
    const host = target ? `${target.hostname}:${target.port}` : 'the host';

    if (error instanceof ServerInstallError || error instanceof ConnectionCancelledError || error instanceof HostKeyError) {
        return { message: text, retry: false };
    }
    if (banner && /slurm|no active job/i.test(banner)) {
        return { message: `${host} only lets in who has a running job there. It said: ${banner}`, retry: false };
    }
    if (level === 'client-authentication') {
        return { message: `${host} did not accept the login${target ? ` of user "${target.user}"` : ''}. Check the user name, and the password or the key (IdentityFile) in the SSH configuration.`, retry: false };
    }
    if (level === 'client-timeout' || code === 'ETIMEDOUT') {
        return { message: `${host} did not answer in time. Check the address and port, and that the network or VPN is connected.`, retry: true };
    }
    if (level === 'protocol' && text === 'Connection lost before handshake') {
        // Also what a server with too many logins at once, a block list or a tunnel without a server behind it does.
        return { message: `${host} closed the connection before the login. Check that the SSH server is running and accepts this computer, or try again in a moment.`, retry: true };
    }
    switch (code) {
        case 'ECONNREFUSED':
            return { message: `${host} refused the connection. Check the port, and that the SSH server is running.`, retry: true };
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
            return { message: `No server named "${target?.hostname ?? 'this'}" was found. Check the name, and that the network or VPN is connected.`, retry: true };
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
            return { message: `There is no network route to ${host}. Check that the network or VPN is connected.`, retry: true };
        case 'ECONNRESET':
            return { message: `The connection to ${host} was reset.`, retry: true };
    }
    return { message: text, retry: true };
}
