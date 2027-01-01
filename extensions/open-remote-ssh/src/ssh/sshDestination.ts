import * as net from 'net';

export default class SSHDestination {
    constructor(
        public readonly hostname: string,
        public readonly user?: string,
        public readonly port?: number,
        /** The host that this one is reached through, for a node of its Slurm cluster. User and port are then those of the host. */
        public readonly via?: string,
        /** Where `via` reaches the node, when that is not its name. */
        public readonly address?: string,
        /** The user and port of the node, when they are not those of `via` and 22. */
        public readonly nodeUser?: string,
        public readonly nodePort?: number
    ) {
    }

    /** What to call the server for the user. */
    get label(): string {
        return this.via ? `${this.via} / ${this.nodeUser ? `${this.nodeUser}@` : ''}${this.hostname}` : this.hostname;
    }

    static parse(dest: string): SSHDestination {
        let user: string | undefined;
        const atPos = dest.lastIndexOf('@');
        if (atPos !== -1) {
            user = dest.substring(0, atPos);
        }

        const address = dest.substring(atPos + 1);
        // An IPv6 address has colons of its own. With a port, it is in brackets.
        const ipv6 = /^\[(?<hostname>[^\]]*)\](?::(?<port>.*))?$/.exec(address)?.groups;
        if (ipv6) {
            return new SSHDestination(ipv6.hostname, user, ipv6.port === undefined ? undefined : parseInt(ipv6.port, 10));
        }
        if (net.isIPv6(address)) {
            return new SSHDestination(address, user);
        }

        const colonPos = address.lastIndexOf(':');
        if (colonPos === -1) {
            return new SSHDestination(address, user);
        }
        return new SSHDestination(address.substring(0, colonPos), user, parseInt(address.substring(colonPos + 1), 10));
    }

    /** What is wrong with an address the user typed, or undefined when it can be used. */
    static problem(dest: string): string | undefined {
        const { hostname, user, port } = SSHDestination.parse(dest);
        if (!hostname) {
            return 'Enter the name or address of the server.';
        }
        if (/\s/.test(dest)) {
            return 'An address has no spaces. For options of ssh, add the server to the SSH configuration file.';
        }
        if (user === '') {
            return 'The user name before @ is missing.';
        }
        if (port !== undefined && !(port > 0 && port < 65536)) {
            return 'The port after : has to be a number, such as 22.';
        }
        return undefined;
    }

    toString(): string {
        let result = this.port && this.hostname.includes(':') ? `[${this.hostname}]` : this.hostname;
        if (this.user) {
            result = `${this.user}@` + result;
        }
        if (this.port) {
            result = result + `:${this.port}`;
        }
        return result;
    }

    // vscode.uri implementation lowercases the authority, so when reopen or restore
    // a remote session from the recently openend list the connection fails
    static parseEncoded(dest: string): SSHDestination {
        try {
            const data = JSON.parse(Buffer.from(dest, 'hex').toString());
            return new SSHDestination(data.hostName, data.user, data.port, data.via, data.address, data.nodeUser, data.nodePort);
        } catch {
            // ignore
        }

        return SSHDestination.parse(dest.replace(/\\x([0-9a-f]{2})/g, (_, charCode) => String.fromCharCode(parseInt(charCode, 16))));
    }

    toEncodedString(): string {
        const data = { hostName: this.hostname, user: this.user, port: this.port, via: this.via, address: this.address, nodeUser: this.nodeUser, nodePort: this.nodePort };
        const json = JSON.stringify(data);
        return Buffer.from(json).toString('hex');
    }
}
