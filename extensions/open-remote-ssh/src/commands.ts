import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { getRemoteAuthority } from './authResolver';
import SSHConfiguration, { getSSHConfigPath, isSSHConfigFile } from './ssh/sshConfig';
import { exists as fileExists } from './common/files';
import type { NodeLogin } from './ssh/slurm';
import SSHDestination from './ssh/sshDestination';
import { RecentHosts } from './remoteLocationHistory';

export async function promptOpenRemoteSSHWindow(recentHosts: RecentHosts, reuseWindow: boolean) {
    const host = await promptForHost(recentHosts);

    if (!host) {
        return;
    }

    const sshDest = SSHDestination.parse(host);
    await recentHosts.willPickFolder(sshDest.toString());
    openRemoteSSHWindow(sshDest.toEncodedString(), reuseWindow);
}

/** Connects to a host of the SSH configuration without opening a folder. */
export async function connectToConfiguredHost(recentHosts: RecentHosts, host: string, reuseWindow: boolean) {
    const sshDest = new SSHDestination(host);
    // An earlier attempt with "Connect to Server..." may still be waiting to offer the folders.
    await recentHosts.takePickFolder(sshDest.toString());
    openRemoteSSHWindow(sshDest.toEncodedString(), reuseWindow);
}

/** Opens a window on a node of the Slurm cluster of `host`. */
export function connectToNode(host: SSHDestination, { name, hostname, user, port }: NodeLogin, reuseWindow: boolean) {
    openRemoteSSHWindow(new SSHDestination(name, host.user, host.port, host.hostname, hostname === name ? undefined : hostname, user, port === 22 ? undefined : port).toEncodedString(), reuseWindow);
}

/**
 * Asks for a server: one of the SSH configuration, one that was used before, or any address. Whatever is
 * typed is offered as the first item, so typing an address and pressing enter works.
 */
async function promptForHost(recentHosts: RecentHosts): Promise<string | undefined> {
    let configuredHosts: string[] = [];
    try {
        configuredHosts = (await SSHConfiguration.loadFromFS()).getAllConfiguredHosts();
    } catch {
        // Without a readable configuration, an address can still be typed.
    }

    const forget: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('close'), tooltip: 'Remove from This List' };
    const configure: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('gear'), tooltip: 'Open SSH Configuration File' };

    const itemsFor = (value: string): vscode.QuickPickItem[] => {
        const typed = value.trim();
        const recent = recentHosts.list().filter(host => !configuredHosts.includes(host));
        const items: vscode.QuickPickItem[] = [];
        if (typed && !configuredHosts.includes(typed) && !recent.includes(typed)) {
            const problem = SSHDestination.problem(typed);
            items.push({ label: typed, description: problem ?? 'Connect to this server', alwaysShow: true });
        }
        if (recent.length) {
            items.push({ label: 'recently used', kind: vscode.QuickPickItemKind.Separator }, ...recent.map(label => ({ label, buttons: [forget] })));
        }
        if (configuredHosts.length) {
            items.push({ label: 'SSH configuration', kind: vscode.QuickPickItemKind.Separator }, ...configuredHosts.map(label => ({ label })));
        }
        return items;
    };

    return new Promise<string | undefined>(resolve => {
        const quickPick = vscode.window.createQuickPick();
        quickPick.title = 'Connect to Server';
        quickPick.placeholder = 'Address of the server, such as name@192.168.0.10 or name@server.example.com:2222';
        quickPick.buttons = [configure];
        quickPick.ignoreFocusOut = true;
        quickPick.items = itemsFor('');

        quickPick.onDidChangeValue(value => quickPick.items = itemsFor(value));

        quickPick.onDidTriggerButton(() => {
            quickPick.hide();
            void openSSHConfigFile();
        });

        quickPick.onDidTriggerItemButton(async ({ item }) => {
            await recentHosts.remove(item.label);
            quickPick.items = itemsFor(quickPick.value);
        });

        quickPick.onDidAccept(() => {
            const picked = quickPick.selectedItems[0]?.label ?? quickPick.value.trim();
            if (!picked || (!configuredHosts.includes(picked) && SSHDestination.problem(picked))) {
                // The item says what is wrong.
                return;
            }
            resolve(picked);
            quickPick.hide();
        });

        quickPick.onDidHide(() => {
            resolve(undefined);
            quickPick.dispose();
        });

        quickPick.show();
    });
}

/** After connecting without a folder: offers the folders of the server, unless the user did not just ask for this window. */
export async function pickFolderAfterConnecting(recentHosts: RecentHosts, destination: SSHDestination): Promise<void> {
    const host = destination.toString();
    if (vscode.workspace.workspaceFolders?.length || !await recentHosts.takePickFolder(host)) {
        return;
    }
    // Answers as soon as the files of the server can be read.
    await vscode.workspace.fs.stat(vscode.Uri.from({ scheme: 'vscode-remote', authority: getRemoteAuthority(destination.toEncodedString()), path: '/' }));
    await vscode.commands.executeCommand('workbench.action.files.openFolder');
}

export function openRemoteSSHWindow(host: string, reuseWindow: boolean) {
    vscode.commands.executeCommand('vscode.newWindow', { remoteAuthority: getRemoteAuthority(host), reuseWindow });
}

export function openRemoteSSHLocationWindow(host: string, path: string, reuseWindow: boolean) {
    vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.from({ scheme: 'vscode-remote', authority: getRemoteAuthority(host), path }), { forceNewWindow: !reuseWindow });
}

// A new Windows account has no .ssh folder.
async function ensureSSHConfigFile(sshConfigPath: string) {
    if (!await fileExists(sshConfigPath)) {
        await fs.promises.mkdir(path.dirname(sshConfigPath), { recursive: true, mode: 0o700 });
        await fs.promises.appendFile(sshConfigPath, '', { mode: 0o600 });
    }
}

export async function addNewHost() {
    const sshConfigPath = getSSHConfigPath();
    await ensureSSHConfigFile(sshConfigPath);

    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(sshConfigPath), { preview: false });

    const textEditor = vscode.window.activeTextEditor;
    if (!textEditor || !isSSHConfigFile(textEditor.document.uri)) {
        return;
    }

    const textDocument = textEditor.document;
    const lastLine = textDocument.lineAt(textDocument.lineCount - 1);

    if (!lastLine.isEmptyOrWhitespace) {
        await textEditor.edit((editBuilder: vscode.TextEditorEdit) => {
            editBuilder.insert(lastLine.range.end, '\n');
        });
    }

    const snippet = '\nHost ${1:dev}\n\tHostName ${2:dev.example.com}\n\tUser ${3:john}';

    await textEditor.insertSnippet(
        new vscode.SnippetString(snippet),
        new vscode.Position(textDocument.lineCount, 0)
    );
}

export async function openSSHConfigFile() {
    const sshConfigPath = getSSHConfigPath();
    await ensureSSHConfigFile(sshConfigPath);
    vscode.commands.executeCommand('vscode.open', vscode.Uri.file(sshConfigPath));
}
