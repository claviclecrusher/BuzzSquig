import { bashCommand } from './bashCommand';
import type { SSHClient } from './sshClient';
import type { ConnectionTarget } from '../connectionError';
import * as net from 'net';
import SSHDestination from './sshDestination';

/** What the start page shows about the server of the window. What the server does not tell is missing. */
export interface ServerInfo {
    /** What the machine calls itself. */
    readonly name: string;
    /** Such as `user@192.168.0.10`. */
    readonly address: string;
    /** Such as `Ubuntu 22.04.5 LTS`. */
    readonly os?: string;
    readonly cpus?: number;
    /** In GB. */
    readonly memory?: number;
    readonly gpus: readonly { readonly model: string; readonly count: number }[];
}

// Each answer on a line of its own with a mark, because login files can print too. The driver of NVIDIA lists
// its GPUs in /proc, which is faster than nvidia-smi, but not everywhere, such as in WSL.
const COMMAND = bashCommand(`
say() { echo "nazar==$1==$2"; }
say name "$(uname -n)"
say connection "$SSH_CONNECTION"
say os "$(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")"
say cpus "$(nproc 2>/dev/null)"
while read -r key value _; do [ "$key" = MemTotal: ] && say memory "$value"; done 2>/dev/null </proc/meminfo
gpus=$(sed -n "s/^Model:[[:space:]]*//p" /proc/driver/nvidia/gpus/*/information 2>/dev/null)
[ -n "$gpus" ] || gpus=$(timeout 10 nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null) || gpus=
[ -z "$gpus" ] || while read -r gpu; do say gpu "$gpu"; done <<<"$gpus"
`);

/** Asks the server that `target` leads to about itself. */
export async function readServerInfo(conn: Pick<SSHClient, 'exec'>, { hostname, port, user }: ConnectionTarget): Promise<ServerInfo> {
    const { stdout } = await conn.exec(COMMAND);
    const answers = (key: string) => [...stdout.matchAll(/^nazar==(?<key>\w+)==(?<value>.*?)\s*$/gm)]
        .filter(({ groups }) => groups!.key === key && groups!.value).map(({ groups }) => groups!.value);
    const [connection = ''] = answers('connection');
    // "client address, client port, server address, server port". Only for a name, because a router can give the server another address.
    const ip = net.isIP(hostname) ? hostname : connection.split(' ')[2] || hostname;
    const gpus = new Map<string, number>();
    for (const gpu of answers('gpu')) {
        const model = gpu.replace(/^NVIDIA /, '');
        gpus.set(model, (gpus.get(model) ?? 0) + 1);
    }
    return {
        name: answers('name')[0] ?? hostname,
        address: new SSHDestination(ip, user, port === 22 ? undefined : port).toString(),
        os: answers('os')[0],
        cpus: Number(answers('cpus')[0]) || undefined,
        memory: Math.round(Number(answers('memory')[0]) / 1024 / 1024) || undefined,
        gpus: [...gpus].map(([model, count]) => ({ model, count })),
    };
}
