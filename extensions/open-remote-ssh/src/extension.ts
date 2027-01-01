import * as vscode from 'vscode';
import * as os from 'os';
import { Log } from './common/logger';
import { RemoteSSHResolver, REMOTE_SSH_AUTHORITY } from './authResolver';
import { connectToNode, connectToConfiguredHost, openSSHConfigFile, promptOpenRemoteSSHWindow } from './commands';
import { HostTreeDataProvider } from './hostTreeView';
import { getRemoteWorkspaceLocationData, RecentHosts, RemoteLocationHistory } from './remoteLocationHistory';
import { KnownNodes, SlurmNodes } from './slurmNodes';
import { readServerInfo, type ServerInfo } from './ssh/serverInfo';
import SSHConfiguration from './ssh/sshConfig';
import SSHDestination from './ssh/sshDestination';

export async function activate(context: vscode.ExtensionContext) {
    const extensionId = context.extension.id;
    const packageJSON = context.extension.packageJSON;

    const logger = new Log('Remote - SSH');
    context.subscriptions.push(logger);

    logger.info(`${extensionId}/${packageJSON.version} (${os.release()} ${os.platform()} ${os.arch()}) vscode/${vscode.version} (${vscode.env.appName})`);

    const recentHosts = new RecentHosts(context);
    const remoteSSHResolver = new RemoteSSHResolver(context, logger, recentHosts);
    context.subscriptions.push(vscode.workspace.registerRemoteAuthorityResolver(REMOTE_SSH_AUTHORITY, remoteSSHResolver));
    context.subscriptions.push(remoteSSHResolver);

    const serverInfo = new Promise<ServerInfo | undefined>(resolve => context.subscriptions.push(remoteSSHResolver.onDidConnect(async () => {
        try {
            resolve(await readServerInfo(remoteSSHResolver.host, remoteSSHResolver.address!));
        } catch (e) {
            logger.error(`Couldn't read what the server is`, e);
            resolve(undefined);
        }
    })));

    const knownNodes = new KnownNodes(context);
    context.subscriptions.push(new SlurmNodes(context, remoteSSHResolver, logger, knownNodes));

    const locationHistory = new RemoteLocationHistory(context);
    const locationData = getRemoteWorkspaceLocationData();
    if (locationData) {
        await locationHistory.addLocation(locationData[0], locationData[1]);
    }

    const hostTreeDataProvider = new HostTreeDataProvider(locationHistory);
    context.subscriptions.push(vscode.window.createTreeView('sshHosts', { treeDataProvider: hostTreeDataProvider }));
    context.subscriptions.push(hostTreeDataProvider);

    context.subscriptions.push(vscode.commands.registerCommand('openremotessh.openEmptyWindow', () => promptOpenRemoteSSHWindow(recentHosts, false)));
    context.subscriptions.push(vscode.commands.registerCommand('openremotessh.openEmptyWindowInCurrentWindow', () => promptOpenRemoteSSHWindow(recentHosts, true)));
    context.subscriptions.push(vscode.commands.registerCommand('openremotessh.openConfigFile', () => openSSHConfigFile()));
    context.subscriptions.push(vscode.commands.registerCommand('openremotessh.showLog', () => logger.show()));

    // For the Welcome page
    context.subscriptions.push(vscode.commands.registerCommand('_openremotessh.getServerInfo', () => serverInfo));
    context.subscriptions.push(vscode.commands.registerCommand('_openremotessh.getServers', async () => (await SSHConfiguration.loadFromFS()).getServers().map(server => {
        const nodes = knownNodes.get(server.name).map(({ login, gpus, cpus, isHost }) => ({ name: login.name, user: isHost ? undefined : login.user, gpus, cpus, isHost }));
        return nodes.length ? { ...server, nodes } : server;
    })));
    context.subscriptions.push(vscode.commands.registerCommand('_openremotessh.connect', (host: string, newWindow: boolean) => connectToConfiguredHost(recentHosts, host, !newWindow)));
    context.subscriptions.push(vscode.commands.registerCommand('_openremotessh.connectToNode', (host: string, name: string, newWindow: boolean) => {
        const node = knownNodes.get(host).find(({ login }) => login.name === name);
        return !node || node.isHost ? connectToConfiguredHost(recentHosts, host, !newWindow) : connectToNode(new SSHDestination(host), node.login, !newWindow);
    }));
}

export function deactivate() {
}
