import type { SFTPWrapper } from 'ssh2';
import * as path from 'path';
import * as vscode from 'vscode';
import type { RemoteSSHResolver } from './authResolver';
import { Disposable } from './common/disposable';
import { ILogger } from './common/logger';
import { NODE_SCHEME, NodeFiles } from './nodeFiles';
import type SSHConnection from './ssh/sshConnection';
import type SSHDestination from './ssh/sshDestination';
import { accountProblem, findMount, hasSlurm, isDataDisk, isNetworkMount, listSlurmNodes, Mount, parseMounts, quote, NodeLogin, readNodeLogins, SlurmNode, startFolders } from './ssh/slurm';

/** A file or folder of a node. The address is one of the host when the host has the same file. */
interface NodeEntry {
    readonly node: SlurmNode;
    readonly path: string;
    readonly uri: vscode.Uri;
    readonly isFolder: boolean;
    readonly label: string;
    readonly description?: string;
}

/** A node as it was at the last connection to its host. */
export interface KnownNode {
    readonly login: NodeLogin;
    readonly gpus: number;
    readonly cpus: number;
    readonly isHost: boolean;
}

/** The nodes of the hosts that had Slurm at the last connection, to show them without a connection. */
export class KnownNodes {
    private static readonly KEY = 'slurmNodes';

    constructor(private readonly context: vscode.ExtensionContext) {
    }

    get(host: string): readonly KnownNode[] {
        return this.context.globalState.get<Record<string, KnownNode[]>>(KnownNodes.KEY, {})[host] ?? [];
    }

    /** None: the host has no Slurm. */
    async set(host: string, nodes: readonly KnownNode[]): Promise<void> {
        const { [host]: known, ...others } = this.context.globalState.get<Record<string, readonly KnownNode[]>>(KnownNodes.KEY, {});
        if (known || nodes.length) {
            await this.context.globalState.update(KnownNodes.KEY, nodes.length ? { ...others, [host]: nodes } : others);
        }
    }
}

/** The users that were chosen for nodes, by host and name of the node. Nodes without one follow the SSH configuration of the host. */
class NodeAccounts {
    private static readonly KEY = 'slurmNodeAccounts';

    constructor(private readonly context: vscode.ExtensionContext) {
    }

    private all(): Record<string, Record<string, string>> {
        return this.context.globalState.get(NodeAccounts.KEY, {});
    }

    get(host: string): Readonly<Record<string, string>> {
        return this.all()[host] ?? {};
    }

    async set(host: string, node: string, user: string | undefined): Promise<void> {
        const { [node]: _previous, ...others } = this.get(host);
        await this.context.globalState.update(NodeAccounts.KEY, { ...this.all(), [host]: user ? { ...others, [node]: user } : others });
    }
}

const CHANGE_ACCOUNT = 'Change Account...';

/** A node, and what `ssh` on the host is given to reach it. */
type NodeAddress = Pick<SlurmNode, 'name' | 'address'>;

/** Where terminals and commands run, when that is not the host. */
type RunLocation = NodeAddress & Pick<NodeLogin, 'user'>;

type Item = SlurmNode | NodeEntry;

function isEntry(item: Item): item is NodeEntry {
    return 'uri' in item;
}

interface NodeFolders {
    readonly mounts: readonly Mount[];
    /** The places of mounts that the host has, too, with the same files. */
    readonly shared: ReadonlySet<string>;
    readonly home: string | undefined;
}

class NodeConnection {
    constructor(readonly ssh: SSHConnection, readonly sftp: SFTPWrapper) { }
}

const HAS_NODES_CONTEXT = 'openremotessh.hasNodes';
const RUN_LOCATION_KEY = 'runLocation';

/** How a node is doing, for the user. */
function describeState({ states }: SlurmNode): { readonly label: string; readonly color: string | undefined } {
    const has = (...names: string[]) => names.some(name => states.includes(name));
    if (has('DOWN', 'NOT_RESPONDING', 'FAIL', 'POWERED_DOWN', 'POWERING_DOWN')) {
        return { label: 'Down', color: 'disabledForeground' };
    }
    if (has('DRAIN', 'DRAINED', 'DRAINING', 'MAINT')) {
        return { label: 'Takes no new jobs', color: 'disabledForeground' };
    }
    if (has('IDLE')) {
        return { label: 'Idle', color: 'charts.green' };
    }
    if (has('MIXED')) {
        return { label: 'Partly in use', color: 'charts.yellow' };
    }
    if (has('ALLOCATED', 'COMPLETING')) {
        return { label: 'Fully in use', color: 'charts.red' };
    }
    return { label: states.join(', ') || 'Unknown', color: undefined };
}

function describeUse({ gpus, cpus }: SlurmNode): string {
    return gpus.total ? `GPU ${gpus.used} / ${gpus.total}` : `CPU ${cpus.used} / ${cpus.total}`;
}

/** A terminal on the node: `ssh` on the host, so that it goes on without the connection of the editor, like the other terminals. */
export function nodeTerminal({ name, address, user }: RunLocation): { readonly name: string; readonly shellPath: string; readonly shellArgs: string[] } {
    // The folder can be on a disk that hangs
    const remote = '{ sleep 10; echo "The folder does not answer yet."; } & waiting=$!; disown; cd "$1" || echo "This folder is not on this node."; kill $waiting; exec "${SHELL:-/bin/bash}" -l';
    return {
        name: user ? `${user}@${name}` : name,
        shellPath: '/bin/bash',
        // Without a connection ssh ends with 255. What it says about that has to stay readable.
        // Quoted on the host: once for bash on the node, and once more for the shell that the node starts for the user
        shellArgs: ['-c', `printf -v folder %q "$PWD"; ssh -t -o ConnectTimeout=10 -- "$0" "bash -c "${quote(quote(remote))}" bash $folder"; code=$?; [ $code = 255 ] || exit $code; read -rsp ${quote(`There is no connection to ${name}. Press Enter to close this terminal.`)}`, address],
    };
}

/**
 * The nodes of the Slurm cluster of the host: a view in the Explorer with their files, and the choice where
 * new terminals and the commands of AI Assist run. Nothing of it asks Slurm for a job.
 */
export class SlurmNodes extends Disposable implements vscode.TreeDataProvider<Item> {

    private readonly _onDidChangeTreeData = this._register(new vscode.EventEmitter<Item | void>());
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private host = '';
    private destination: SSHDestination | undefined;
    private nodes: Promise<SlurmNode[]> | undefined;
    /** How the host logs in to the nodes, as the view shows it. */
    private logins: Promise<NodeLogin[]> | undefined;
    /** The users of `logins`, by the name of the node. */
    private users: ReadonlyMap<string, string | undefined> = new Map();
    private readonly accounts: NodeAccounts;
    private readonly connections = new Map<string, Promise<NodeConnection>>();
    private readonly folders = new Map<string, Promise<NodeFolders>>();
    private readonly ready: Promise<void>;

    private runLocation: RunLocation | undefined;
    private readonly status = this._register(vscode.window.createStatusBarItem('openremotessh.runLocation', vscode.StatusBarAlignment.Left, 9_000));
    private readonly view: vscode.TreeView<Item>;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly resolver: RemoteSSHResolver,
        private readonly logger: ILogger,
        private readonly knownNodes: KnownNodes,
    ) {
        super();
        this.accounts = new NodeAccounts(context);

        this.ready = new Promise(resolve => this._register(resolver.onDidConnect(async destination => {
            try {
                if (destination.via) {
                    return;
                }
                if (!await hasSlurm(resolver.host)) {
                    await this.knownNodes.set(destination.toString(), []);
                    return;
                }
                this.host = destination.hostname;
                this.destination = destination;
                this.start();
                resolve();
            } catch (e) {
                this.logger.error(`Couldn't look for Slurm on ${destination.hostname}`, e);
            }
        })));

        const files = new NodeFiles(async node => {
            await this.ready;
            return (await this.connect(await this.find(node))).sftp;
        });
        this._register(vscode.workspace.registerFileSystemProvider(NODE_SCHEME, files, { isCaseSensitive: true }));
        this._register(vscode.window.onDidChangeWindowState(({ focused }) => focused && files.checkOpened(async node => {
            // A new connection can ask for a password
            const connection = await this.connections.get(node)?.catch(() => undefined);
            return !!connection && !connection.ssh.isClosed;
        })));
        this._register(vscode.workspace.registerResourceLabelFormatter({
            scheme: NODE_SCHEME,
            formatting: { label: '${authority}:${path}', separator: '/', workspaceSuffix: '' }
        }));

        this.view = this._register(vscode.window.createTreeView<Item>('slurmNodes', { treeDataProvider: this, showCollapseAll: true }));
        const command = (name: string, run: (item: Item) => unknown) => this._register(vscode.commands.registerCommand(`openremotessh.nodes.${name}`, run));
        command('refresh', () => this.refresh());
        command('openTerminal', item => this.openTerminal(item));
        command('openWindow', async item => this.resolver.openNodeWindow(this.destination!, await this.login(item), false));
        command('runHere', async item => this.setRunLocation(nodeOf(item).isHost ? undefined : await this.login(item)));
        command('changeAccount', item => this.changeAccount(nodeOf(item)));
        command('chooseRunLocation', () => this.chooseRunLocation());
        // For AI Assist, which can start before or after this
        this._register(vscode.commands.registerCommand('_openremotessh.getRunLocation', () => this.host ? { host: this.host, node: this.runLocation } : undefined));
        this.status.command = 'openremotessh.nodes.chooseRunLocation';
    }

    private start(): void {
        void vscode.commands.executeCommand('setContext', HAS_NODES_CONTEXT, true);
        void this.setRunLocation(this.context.workspaceState.get<RunLocation>(RUN_LOCATION_KEY), false);
        this._onDidChangeTreeData.fire();
        void this.remember();
    }

    // #region The nodes and the connections to them

    /** For the start page of later windows. */
    private async remember(): Promise<void> {
        try {
            const nodes = await this.list();
            const logins = await this.listLogins();
            await this.knownNodes.set(this.destination!.toString(), nodes.map(({ gpus, cpus, isHost }, index) => ({ login: logins[index], gpus: gpus.total, cpus: cpus.total, isHost })));
            // The account can have been changed in another window since this one was open
            const location = logins.find(({ name }) => name === this.runLocation?.name);
            if (location && (location.address !== this.runLocation?.address || location.user !== this.runLocation.user)) {
                await this.setRunLocation(location, false);
            }
        } catch (e) {
            this.logger.error(`Couldn't remember the nodes of ${this.host}`, e);
        }
    }

    private list(): Promise<SlurmNode[]> {
        const nodes = this.nodes ??= listSlurmNodes(this.resolver.host);
        nodes.catch(() => {
            // Asked again the next time
            if (this.nodes === nodes) {
                this.nodes = undefined;
            }
        });
        return nodes;
    }

    private listLogins(): Promise<NodeLogin[]> {
        const logins = this.logins ??= this.list().then(nodes => this.readLogins(nodes));
        logins.then(all => {
            if (this.logins === logins) {
                this.users = new Map(all.map(({ name, user }) => [name, user]));
            }
        }, () => {
            if (this.logins === logins) {
                this.logins = undefined;
            }
        });
        return logins;
    }

    private readLogins(nodes: readonly NodeAddress[]): Promise<NodeLogin[]> {
        return readNodeLogins(this.resolver.host, nodes, this.accounts.get(this.destination!.toString()));
    }

    private async find(name: string): Promise<SlurmNode> {
        const node = (await this.list()).find(node => node.name.toLowerCase() === name.toLowerCase());
        if (!node) {
            throw new Error(`The cluster has no node named "${name}".`);
        }
        return node;
    }

    /** Asked each time, because the user can change the SSH configuration of the host meanwhile. */
    private async login(item: Item): Promise<NodeLogin> {
        return (await this.readLogins([nodeOf(item)]))[0];
    }

    private async connect(node: SlurmNode): Promise<NodeConnection> {
        const known = this.connections.get(node.name);
        if (known && !(await known).ssh.isClosed) {
            return known;
        }
        if (known && this.connections.get(node.name) !== known) {
            // Someone else has opened it again meanwhile
            return this.connect(node);
        }
        const connection = this.login(node).then(login => this.resolver.openNode(login)).then(async ssh => new NodeConnection(ssh, await ssh.sftp()));
        this.connections.set(node.name, connection);
        connection.catch(() => {
            if (this.connections.get(node.name) === connection) {
                this.connections.delete(node.name);
            }
        });
        return connection;
    }

    private refresh(): void {
        this.nodes = undefined;
        this.logins = undefined;
        this.folders.clear();
        this._onDidChangeTreeData.fire();
        void this.remember();
    }

    /** Asks for the user to log in to the node with. Files, windows, terminals and commands of AI Assist all use it from then on. */
    private async changeAccount(node: SlurmNode): Promise<void> {
        const host = this.destination!.toString();
        const user = await vscode.window.showInputBox({
            title: `Account on ${node.name}`,
            prompt: `The user that Nazar logs in to ${node.name} with. Leave it empty to follow the SSH configuration of ${this.host}.`,
            value: this.accounts.get(host)[node.name] ?? (await this.login(node)).user,
            validateInput: text => accountProblem(text.trim()),
            ignoreFocusOut: true,
        });
        if (user === undefined) {
            return;
        }
        await this.accounts.set(host, node.name, user.trim() || undefined);
        this.logins = undefined;
        this.folders.delete(node.name);
        const connection = this.connections.get(node.name);
        this.connections.delete(node.name);
        connection?.then(({ ssh }) => ssh.close()).catch(() => { });
        // Each refresh of the view reads the open folders again, and can ask for a password, so there is only one
        const login = this.runLocation?.name === node.name ? await this.login(node) : undefined;
        const done = login ? this.setRunLocation(login) : this._onDidChangeTreeData.fire();
        void this.remember();
        await done;
    }

    // #endregion

    // #region The view

    getTreeItem(item: Item): vscode.TreeItem {
        if (isEntry(item)) {
            const treeItem = new vscode.TreeItem(item.uri, item.isFolder ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
            treeItem.label = item.label;
            treeItem.description = item.description;
            treeItem.tooltip = `${item.node.name}:${item.path}`;
            treeItem.iconPath = item.isFolder ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
            treeItem.contextValue = item.isFolder ? 'openremotessh.nodes.folder' : 'openremotessh.nodes.file';
            if (!item.isFolder) {
                treeItem.command = { command: 'vscode.open', title: 'Open', arguments: [item.uri] };
            }
            return treeItem;
        }
        const { label, color } = describeState(item);
        const gigabytes = (megabytes: number) => Math.round(megabytes / 1024);
        const treeItem = new vscode.TreeItem(item.name, vscode.TreeItemCollapsibleState.Collapsed);
        treeItem.id = item.name;
        const runsHere = item.isHost ? !this.runLocation : item.name === this.runLocation?.name;
        const user = this.users.get(item.name);
        treeItem.description = [...(user ? [user] : []), describeUse(item), ...(item.isHost ? ['this server'] : []), ...(runsHere ? ['runs here'] : [])].join(', ');
        treeItem.tooltip = [
            `${item.name}: ${label}`,
            ...(user ? [`Account: ${user}`] : []),
            ...(item.gpus.total ? [`GPU: ${item.gpus.used} of ${item.gpus.total} in use`] : []),
            `CPU: ${item.cpus.used} of ${item.cpus.total} in use`,
            `Memory: ${gigabytes(item.memory.used)} of ${gigabytes(item.memory.total)} GB in use`,
            `Partition: ${item.partitions.join(', ') || 'none'}`,
        ].join('\n');
        treeItem.iconPath = new vscode.ThemeIcon('server', color ? new vscode.ThemeColor(color) : undefined);
        treeItem.contextValue = item.isHost ? 'openremotessh.nodes.host' : 'openremotessh.nodes.node';
        return treeItem;
    }

    async getChildren(item?: Item): Promise<Item[]> {
        if (!item) {
            if (!this.host) {
                return [];
            }
            try {
                const nodes = await this.list();
                this.view.message = nodes.length ? undefined : 'Slurm shows no nodes to you.';
                // Without the accounts the nodes are still of use
                await this.listLogins().catch(e => this.logger.error(`Couldn't read the accounts of the nodes`, e));
                return nodes;
            } catch (e) {
                this.logger.error(`Couldn't list the nodes`, e);
                this.view.message = `Slurm did not list the nodes: ${e instanceof Error ? e.message : e}`;
                return [];
            }
        }
        try {
            return isEntry(item) ? await this.readFolder(item) : await this.readStart(item);
        } catch (e) {
            const node = nodeOf(item);
            this.logger.error(`Couldn't read the files of ${node.name}`, e);
            void vscode.window.showErrorMessage(`The files of ${node.name} cannot be read. ${e instanceof Error ? e.message : e}`, ...(node.isHost ? [] : [CHANGE_ACCOUNT])).then(answer => answer ? this.changeAccount(node) : undefined);
            return [];
        }
    }

    private async readStart(node: SlurmNode): Promise<NodeEntry[]> {
        const folders = await this.readMounts(node);
        return startFolders(folders.mounts, folders.home).map(folder => {
            const mount = findMount(folders.mounts, folder);
            const description = folder === '/' ? 'all folders' : mount && folders.shared.has(mount.path) ? 'shared with host' : mount && isDataDisk(mount) ? 'local disk' : undefined;
            return { ...this.entry(node, folders, folder, true), label: folder, description };
        });
    }

    private async readFolder({ node, path: folder, uri }: NodeEntry): Promise<NodeEntry[]> {
        const [folders, children] = await Promise.all([this.readMounts(node), vscode.workspace.fs.readDirectory(uri)]);
        return children
            .map(([name, type]) => this.entry(node, folders, path.posix.join(folder, name), !!(type & vscode.FileType.Directory)))
            .sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || a.label.localeCompare(b.label, undefined, { numeric: true }));
    }

    private entry(node: SlurmNode, { mounts, shared }: NodeFolders, file: string, isFolder: boolean): NodeEntry {
        const mount = findMount(mounts, file);
        // The file of the host, so that the same file is not open twice
        const uri = node.isHost || mount && shared.has(mount.path)
            ? vscode.Uri.from({ scheme: 'vscode-remote', authority: vscode.env.remoteAuthority, path: file })
            : vscode.Uri.from({ scheme: NODE_SCHEME, authority: node.name, path: file });
        return { node, path: file, uri, isFolder, label: path.posix.basename(file) };
    }

    private readMounts(node: SlurmNode): Promise<NodeFolders> {
        let folders = this.folders.get(node.name);
        if (!folders) {
            folders = this.askMounts(node);
            this.folders.set(node.name, folders);
            folders.catch(() => this.folders.delete(node.name));
        }
        return folders;
    }

    private async askMounts(node: SlurmNode): Promise<NodeFolders> {
        const ssh = node.isHost ? this.resolver.host : (await this.connect(node)).ssh;
        const { stdout } = await ssh.exec('echo "nazar==$HOME==nazar"; cat /proc/self/mounts');
        const home = /nazar==(?<home>\/.*)==nazar/.exec(stdout)?.groups?.home;
        const mounts = parseMounts(stdout);
        const candidates = mounts.filter(isNetworkMount).map(mount => mount.path);
        if (!candidates.length || node.isHost) {
            return { mounts, shared: new Set(), home };
        }
        // Of the same file system, a folder has the same number on both. That also holds when the host is its server.
        const command = `stat -c '%i %Y %n' -- ${candidates.map(quote).join(' ')}`;
        const [there, here] = await Promise.all([ssh.exec(command), this.resolver.host.exec(command)]);
        const lines = new Set(here.stdout.split('\n'));
        const shared = there.stdout.split('\n').filter(line => line && lines.has(line)).map(line => line.replace(/^\d+ \d+ /, ''));
        return { mounts, shared: new Set(shared), home };
    }

    // #endregion

    // #region Where things run

    private async openTerminal(item: Item): Promise<void> {
        const folder = isEntry(item) ? item.isFolder ? item.path : path.posix.dirname(item.path) : undefined;
        if (nodeOf(item).isHost) {
            const cwd = folder ? vscode.Uri.from({ scheme: 'vscode-remote', authority: vscode.env.remoteAuthority, path: folder }) : undefined;
            vscode.window.createTerminal({ cwd }).show();
            return;
        }
        const { name, shellPath, shellArgs } = nodeTerminal(await this.login(item));
        // The folder may only be on the node, so it cannot be the one the terminal starts in on the host
        const terminal = vscode.window.createTerminal({ name, shellPath, shellArgs: folder ? [shellArgs[0], `PWD=${quote(folder)}; ${shellArgs[1]}`, shellArgs[2]] : shellArgs, iconPath: new vscode.ThemeIcon('server') });
        terminal.show();
    }

    private async setRunLocation(node: RunLocation | undefined, isChosen = true): Promise<void> {
        const location = this.runLocation = node && { name: node.name, address: node.address, user: node.user };
        this.status.text = `$(server-process) Runs on: ${location?.user ? `${location.user}@` : ''}${location?.name ?? this.host}`;
        this.status.tooltip = `New terminals and the commands of AI Assist run on ${location?.name ?? this.host}. Click to change that.`;
        this.status.show();
        this._onDidChangeTreeData.fire();
        const terminal = location && nodeTerminal(location);
        await vscode.commands.executeCommand('_workbench.terminal.setRunLocation', terminal && { name: terminal.name, executable: terminal.shellPath, args: terminal.shellArgs });
        // AI Assist may not be there. When it starts later, it asks.
        await vscode.commands.executeCommand('_aiAssist.setRunLocation', { host: this.host, node: location }).then(undefined, () => { });
        if (!isChosen) {
            return;
        }
        await this.context.workspaceState.update(RUN_LOCATION_KEY, location);
        if (location) {
            await this.checkLogin(location);
        }
    }

    /** The host logs in to the node for terminals and commands. Without a password only when that is set up. */
    private async checkLogin({ name, address, user }: RunLocation): Promise<void> {
        const { stdout, stderr } = await this.resolver.host.exec(`ssh -o BatchMode=yes -o ConnectTimeout=10 -- ${quote(address)} echo nazar-ok`);
        if (!stdout.includes('nazar-ok') && this.runLocation?.name === name) {
            const openTerminal = 'Open Terminal';
            const reason = stderr.trim().split('\n').at(-1);
            if (reason && /timed out|no route to host|connection refused/i.test(reason)) {
                const choose = 'Choose Where to Run';
                if (await vscode.window.showWarningMessage(`${name} does not answer. Terminals and commands of AI Assist that run there will fail. ssh says: ${reason}`, choose) === choose) {
                    await this.chooseRunLocation();
                }
                return;
            }
            const answer = await vscode.window.showWarningMessage(`${this.host} cannot log in to ${name}${user ? ` as ${user}` : ''} without asking you. Terminals ask for what is missing, but the commands of AI Assist will fail.${reason ? ` ssh says: ${reason}` : ''}`, openTerminal, CHANGE_ACCOUNT);
            if (answer === CHANGE_ACCOUNT) {
                await this.changeAccount(await this.find(name));
            }
            if (answer === openTerminal) {
                vscode.window.createTerminal(nodeTerminal({ name, address, user })).show();
            }
        }
    }

    private async chooseRunLocation(): Promise<void> {
        const current = (name: string | undefined) => this.runLocation?.name === name ? 'current' : '';
        const items = this.list().then(nodes => [
            { label: this.host, description: ['host', ...nodes.filter(node => node.isHost).map(describeUse), current(undefined)].filter(text => text).join(', '), node: undefined },
            ...nodes.filter(node => !node.isHost).map(node => ({ label: node.name, description: [this.users.get(node.name), describeState(node).label, describeUse(node), current(node.name)].filter(text => text).join(', '), node })),
        ]);
        try {
            const picked = await vscode.window.showQuickPick(items, { title: 'Where New Terminals and Commands of AI Assist Run', matchOnDescription: true });
            if (picked) {
                await this.setRunLocation(picked.node && await this.login(picked.node));
            }
        } catch (e) {
            void vscode.window.showErrorMessage(`Slurm did not list the nodes: ${e instanceof Error ? e.message : e}`);
        }
    }

    // #endregion
}

function nodeOf(item: Item): SlurmNode {
    return isEntry(item) ? item.node : item;
}
