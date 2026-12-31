import * as vscode from 'vscode';
import * as os from 'os';
import { Log } from './common/logger';
import { RemoteSSHResolver, REMOTE_SSH_AUTHORITY } from './authResolver';
import { connectToConfiguredHost, openSSHConfigFile, promptOpenRemoteSSHWindow } from './commands';
import { HostTreeDataProvider } from './hostTreeView';
import { getRemoteWorkspaceLocationData, RecentHosts, RemoteLocationHistory } from './remoteLocationHistory';
import { SlurmNodes } from './slurmNodes';
import SSHConfiguration from './ssh/sshConfig';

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

    context.subscriptions.push(new SlurmNodes(context, remoteSSHResolver, logger));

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
    context.subscriptions.push(vscode.commands.registerCommand('_openremotessh.getServers', async () => (await SSHConfiguration.loadFromFS()).getServers()));
    context.subscriptions.push(vscode.commands.registerCommand('_openremotessh.connect', (host: string, newWindow: boolean) => connectToConfiguredHost(recentHosts, host, !newWindow)));
}

export function deactivate() {
}
