import { bashCommand } from './bashCommand';
import type { SSHClient } from './sshClient';

/** A node of a Slurm cluster, as `scontrol` reports it. */
export interface SlurmNode {
    readonly name: string;
    /** Where the host reaches it. Most often the same as the name. */
    readonly address: string;
    /** Whether the host itself is this node. */
    readonly isHost: boolean;
    /** The states of Slurm, such as `IDLE` or `MIXED` and `DRAIN`. */
    readonly states: readonly string[];
    readonly partitions: readonly string[];
    readonly gpus: { readonly used: number; readonly total: number };
    readonly cpus: { readonly used: number; readonly total: number };
    /** In MB. */
    readonly memory: { readonly used: number; readonly total: number };
}

/** The number of GPUs in a list such as `gpu:a100:4(S:0-1),gpu:t4:2,shard:8`. */
function countGpus(gres: string): number {
    // Commas inside brackets do not separate, as in `gpu:a100:3(IDX:0-1,3)`
    return gres.replace(/\([^)]*\)/g, '').split(',')
        .filter(resource => /^gpu(:|$)/.test(resource))
        .reduce((sum, resource) => sum + (Number(/:(?<count>\d+)$/.exec(resource)?.groups?.count) || 0), 0);
}

/** Tells whether an address is the one of the host, from what `uname -n` and `hostname -I` print there. */
function parseOwnAddresses(output: string): (address: string) => boolean {
    const [name = '', addresses = ''] = /nazar==(?<own>[^=]*)==nazar/.exec(output)?.groups?.own.split('|') ?? [];
    const own = new Set([name.toLowerCase(), ...addresses.toLowerCase().split(/\s+/)].filter(text => text));
    const isIp = (address: string) => /^[\d.]+$|:/.test(address);
    const short = (address: string) => address.split('.')[0];
    return address => {
        const wanted = address.toLowerCase();
        // The name of a machine can be given with its domain in one place and without it in the other
        return own.has(wanted) || !isIp(wanted) && !!name && (wanted === short(name.toLowerCase()) || short(wanted) === name.toLowerCase());
    };
}

/** Reads the answer of `scontrol show node --details --oneliner`. Lines that are no nodes, such as what login files print, are left out. */
function parseSlurmNodes(output: string, isHost: (address: string) => boolean): SlurmNode[] {
    const nodes: SlurmNode[] = [];
    for (const line of output.split(/\r?\n/)) {
        const name = /^NodeName=(?<name>\S+)/.exec(line)?.groups?.name;
        if (!name) {
            continue;
        }
        const field = (key: string) => new RegExp(` ${key}=(?<value>\\S*)`).exec(line)?.groups?.value ?? '';
        const number = (key: string) => Number(field(key)) || 0;
        const address = field('NodeAddr') || name;
        nodes.push({
            name,
            address,
            isHost: isHost(address),
            // `*` stands for a node that does not answer, the other marks for one that is being started or stopped
            states: field('State').replace(/\*/g, '+NOT_RESPONDING').split('+').map(state => state.replace(/\W+$/, '')).filter(state => state),
            partitions: field('Partitions').split(',').filter(partition => partition),
            gpus: { used: countGpus(field('GresUsed')), total: countGpus(field('Gres')) },
            cpus: { used: number('CPUAlloc'), total: number('CPUTot') },
            memory: { used: number('AllocMem'), total: number('RealMemory') },
        });
    }
    return nodes;
}

/** How the host logs in to a node, by the SSH configuration there. */
export interface NodeLogin {
    readonly name: string;
    /** What `ssh` on the host is given. */
    readonly address: string;
    readonly hostname: string;
    /** Missing when the host did not say: the user of the host. */
    readonly user?: string;
    readonly port: number;
}

/**
 * Asks `ssh` on the host for the user, address and port of nodes. An entry in its configuration can be for the name or for the address that Slurm uses,
 * or have another name and lead to the node.
 * @param accounts The users that were chosen for nodes, by the name of the node. They win over the configuration.
 */
export async function readNodeLogins(conn: Pick<SSHClient, 'exec'>, nodes: readonly (Pick<SlurmNode, 'name' | 'address'> & Partial<Pick<SlurmNode, 'isHost'>>)[], accounts: Readonly<Record<string, string>> = {}): Promise<NodeLogin[]> {
    const { stdout } = await conn.exec(bashCommand(`echo "nazar==user $(id -un)"; for node; do echo "nazar==node"; ssh -G -- "$node" 2>/dev/null; done; set -f; tr -d "\\"\\r" < ~/.ssh/config 2>/dev/null | while read -r key hosts || [ -n "$key" ]; do [ "\${key,,}" = host ] || continue; for host in $hosts; do case "$host" in *[*?!]*) continue;; esac; echo "nazar==entry $host"; ssh -G -- "$host" 2>/dev/null </dev/null; done; done`, { args: nodes.map(({ name, address }) => `${quote(name)} ${quote(address)}`).join(' ') }));
    const ownUser = /^nazar==user (?<user>.+?)\r?$/m.exec(stdout)?.groups?.user;
    const answers = stdout.split(/^nazar==(?=node\r?$|entry )/m).slice(1).map(settings => {
        const setting = (key: string) => new RegExp(`^${key} (?<value>.+?)\\r?$`, 'm').exec(settings)?.groups?.value;
        return { entry: setting('entry'), hostname: setting('hostname'), user: setting('user'), port: Number(setting('port')) || 22 };
    });
    const entries = answers.filter(({ entry }) => entry);
    /** Whether the configuration says more about it than where it is. */
    const isSet = (login: typeof answers[number] | undefined) => !!login && (!!ownUser && login.user !== ownUser || login.port !== 22);
    return nodes.map(({ name, address, isHost }, index) => {
        if (isHost) {
            return { name, address, hostname: address, user: ownUser, port: 22 };
        }
        const [byName, byAddress] = answers.slice(2 * index, 2 * index + 2);
        // Without an entry the name stays as it is, and may mean nothing to the host. An entry can also set only the user or the port.
        const isKnownByName = !!byName?.hostname && (byName.hostname !== name.toLowerCase()
            || isSet(byName) && (byName.user !== byAddress?.user || byName.port !== byAddress?.port));
        const isNode = (hostname: string | undefined) => hostname?.toLowerCase() === address.toLowerCase() || hostname?.toLowerCase() === name.toLowerCase();
        const other = isKnownByName || isSet(byAddress) ? undefined : entries.find(login => isNode(login.hostname) && isSet(login));
        const login = isKnownByName ? byName : other ?? byAddress;
        const target = isKnownByName ? name : other?.entry ?? address;
        const account = Object.hasOwn(accounts, name) ? accounts[name] : undefined;
        return { name, address: account ? `${account}@${target}` : target, hostname: login?.hostname ?? address, user: account ?? login?.user, port: login?.port ?? 22 };
    });
}

/** What is wrong with the name of a user, or undefined when `ssh` takes it. */
export function accountProblem(user: string): string | undefined {
    return /^-|[\s'"`;&<>|(){}$\\]/.test(user) ? 'This cannot be the name of a user.' : undefined;
}

// In a login shell, because many clusters only add Slurm to the PATH there

/** Whether the host has the commands of Slurm. */
export async function hasSlurm(conn: Pick<SSHClient, 'exec'>): Promise<boolean> {
    const { stdout } = await conn.exec(bashCommand('echo "nazar==$(command -v scontrol)==nazar"', { isLogin: true }));
    return /nazar==[^\s=]+==nazar/.test(stdout);
}

/** The nodes of the cluster, by name. Fails with what Slurm says when it does not answer. */
export async function listSlurmNodes(conn: Pick<SSHClient, 'exec'>): Promise<SlurmNode[]> {
    const { stdout, stderr } = await conn.exec(bashCommand('echo "nazar==$(uname -n)|$(hostname -I 2>/dev/null)==nazar"; scontrol show node --details --oneliner', { isLogin: true }));
    const nodes = parseSlurmNodes(stdout, parseOwnAddresses(stdout));
    if (!nodes.length && stderr.trim()) {
        throw new Error(stderr.trim());
    }
    return nodes.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

/** What is mounted on a machine, from `/proc/self/mounts`. */
export interface Mount {
    readonly path: string;
    readonly type: string;
    readonly source: string;
}

export function parseMounts(output: string): Mount[] {
    const unescape = (text: string) => text.replace(/\\(?<code>[0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    return output.split(/\r?\n/).map(line => line.split(' '))
        .filter(fields => fields.length === 6 && fields[1].startsWith('/'))
        .map(([source, path, type]) => ({ source: unescape(source), path: unescape(path), type }));
}

/** Whether other machines can have the same files. */
export function isNetworkMount({ type }: Mount): boolean {
    return /^(nfs4?|cifs|smb3|lustre|gpfs|beegfs\w*|ceph|glusterfs|orangefs|pvfs2|wekafs|afs|fuse\.(sshfs|glusterfs|ceph\S*|beegfs\S*|juicefs|mfs|moosefs))$/.test(type);
}

/** Whether it is a disk of the machine that is there for the users, and not for the system. */
export function isDataDisk({ path, type, source }: Mount): boolean {
    return (source.startsWith('/dev/') || type === 'zfs') && type !== 'squashfs' && !/^\/($|(boot|snap|run|var|etc|usr|dev|proc|sys)(\/|$))/.test(path);
}

function isWithin(path: string, folder: string): boolean {
    return path === folder || path.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
}

/** The mount that has the file: the one with the longest path, and of several at the same place the last one. */
export function findMount(mounts: readonly Mount[], path: string): Mount | undefined {
    return mounts.filter(mount => isWithin(path, mount.path)).reduce<Mount | undefined>((best, mount) => !best || mount.path.length >= best.path.length ? mount : best, undefined);
}

/** The folders of a node that are the start for looking at its files. */
export function startFolders(mounts: readonly Mount[], home: string | undefined): string[] {
    const disks = mounts.filter(mount => (isDataDisk(mount) || isNetworkMount(mount)) && !(home && isWithin(home, mount.path))).map(({ path }) => path);
    return [...new Set([...(home ? [home] : []), ...disks.sort(), '/'])];
}

/** `text` as one word for a shell. */
export function quote(text: string): string {
    return `'${text.replace(/'/g, `'\\''`)}'`;
}
