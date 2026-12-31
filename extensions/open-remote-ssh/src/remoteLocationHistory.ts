import * as vscode from 'vscode';
import { REMOTE_SSH_AUTHORITY } from './authResolver';
import SSHDestination from './ssh/sshDestination';

export class RemoteLocationHistory {
    private static STORAGE_KEY = 'remoteLocationHistory_v0';

    private remoteLocationHistory: Record<string, string[]> = {};

    constructor(private context: vscode.ExtensionContext) {
        // context.globalState.update(RemoteLocationHistory.STORAGE_KEY, undefined);
        this.remoteLocationHistory = context.globalState.get(RemoteLocationHistory.STORAGE_KEY) || {};
    }

    getHistory(host: string): string[] {
        return this.remoteLocationHistory[host] || [];
    }

    async addLocation(host: string, path: string) {
        const hostLocations = this.remoteLocationHistory[host] || [];

        if (!hostLocations.includes(path)) {
            hostLocations.unshift(path);
            this.remoteLocationHistory[host] = hostLocations;

            await this.context.globalState.update(RemoteLocationHistory.STORAGE_KEY, this.remoteLocationHistory);
        }
    }

    async removeLocation(host: string, path: string) {
        let hostLocations = this.remoteLocationHistory[host] || [];
        hostLocations = hostLocations.filter(l => l !== path);
        this.remoteLocationHistory[host] = hostLocations;

        await this.context.globalState.update(RemoteLocationHistory.STORAGE_KEY, this.remoteLocationHistory);
    }
}

/**
 * The addresses that were typed to connect and worked, the last one first. Hosts of the SSH configuration are not
 * among them. Also remembers for which of them the next window offers to pick a folder.
 */
export class RecentHosts {
    private static readonly HOSTS_KEY = 'recentHosts';
    private static readonly PICK_FOLDER_KEY = 'pickFolder';
    private static readonly MAX_HOSTS = 10;
    /** Longer ago, the window that opens now is not the one the user asked for. */
    private static readonly PICK_FOLDER_TIME = 10 * 60 * 1000;

    constructor(private readonly context: vscode.ExtensionContext) {
    }

    list(): string[] {
        return this.context.globalState.get<string[]>(RecentHosts.HOSTS_KEY, []);
    }

    async add(host: string): Promise<void> {
        await this.context.globalState.update(RecentHosts.HOSTS_KEY, [host, ...this.list().filter(other => other !== host)].slice(0, RecentHosts.MAX_HOSTS));
    }

    async remove(host: string): Promise<void> {
        await this.context.globalState.update(RecentHosts.HOSTS_KEY, this.list().filter(other => other !== host));
    }

    /** The user connects to `host` without a folder. */
    async willPickFolder(host: string): Promise<void> {
        await this.context.globalState.update(RecentHosts.PICK_FOLDER_KEY, { host, at: Date.now() });
    }

    /** Whether this window, connected to `host`, is the one that was asked for. True only once. */
    async takePickFolder(host: string): Promise<boolean> {
        const asked = this.context.globalState.get<{ host: string; at: number }>(RecentHosts.PICK_FOLDER_KEY);
        if (asked?.host !== host) {
            return false;
        }
        await this.context.globalState.update(RecentHosts.PICK_FOLDER_KEY, undefined);
        return Date.now() - asked.at < RecentHosts.PICK_FOLDER_TIME;
    }
}

export function getRemoteWorkspaceLocationData(): [string, string] | undefined {
    let location = vscode.workspace.workspaceFile;
    if (location && location.scheme === 'vscode-remote' && location.authority.startsWith(REMOTE_SSH_AUTHORITY) && location.path.endsWith('.code-workspace')) {
        const [, host] = location.authority.split('+');
        const sshDest = SSHDestination.parseEncoded(host);
        // The list of folders has no place for the ones of nodes
        return sshDest.via ? undefined : [sshDest.hostname, location.path];
    }

    location = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (location && location.scheme === 'vscode-remote' && location.authority.startsWith(REMOTE_SSH_AUTHORITY)) {
        const [, host] = location.authority.split('+');
        const sshDest = SSHDestination.parseEncoded(host);
        // The list of folders has no place for the ones of nodes
        return sshDest.via ? undefined : [sshDest.hostname, location.path];
    }

    return undefined;
}
