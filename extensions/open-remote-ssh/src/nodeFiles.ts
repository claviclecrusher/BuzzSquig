import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import * as vscode from 'vscode';

/** The scheme of files on the nodes of a cluster. The authority is the name of the node. */
export const NODE_SCHEME = 'slurm-node';

const NO_SUCH_FILE = 2;
const PERMISSION_DENIED = 3;

function typeOf(stats: Stats): vscode.FileType {
    return stats.isDirectory() ? vscode.FileType.Directory : stats.isFile() ? vscode.FileType.File : vscode.FileType.Unknown;
}

/**
 * The files on the nodes, over SFTP, to look at them and to change their text. Nothing is deleted or moved
 * from here. Changes by others show when the user comes back to the window, or opens the file again.
 */
export class NodeFiles implements vscode.FileSystemProvider {

    private readonly _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this._onDidChangeFile.event;

    constructor(private readonly open: (node: string) => Promise<SFTPWrapper>) {
    }

    private async run<T>(uri: vscode.Uri, operation: (sftp: SFTPWrapper, callback: (error: Error | null | undefined, result?: T) => void) => void): Promise<T> {
        let sftp: SFTPWrapper;
        try {
            sftp = await this.open(uri.authority);
        } catch (e) {
            throw vscode.FileSystemError.Unavailable(e instanceof Error ? e.message : String(e));
        }
        return new Promise((resolve, reject) => operation(sftp, (error, result) => {
            if (!error) {
                return resolve(result as T);
            }
            const { code } = error as { code?: number };
            reject(code === NO_SUCH_FILE ? vscode.FileSystemError.FileNotFound(uri) : code === PERMISSION_DENIED ? vscode.FileSystemError.NoPermissions(uri) : vscode.FileSystemError.Unavailable(error.message));
        }));
    }

    watch(): vscode.Disposable {
        return new vscode.Disposable(() => { });
    }

    /** Has the editor look at the open files again, on the nodes where `isConnected`. It only reads those that have another time or size. */
    async checkOpened(isConnected: (node: string) => Promise<boolean>): Promise<void> {
        const opened = vscode.workspace.textDocuments.map(({ uri }) => uri).filter(({ scheme }) => scheme === NODE_SCHEME);
        for (const node of new Set(opened.map(({ authority }) => authority))) {
            if (await isConnected(node)) {
                this._onDidChangeFile.fire(opened.filter(({ authority }) => authority === node).map(uri => ({ type: vscode.FileChangeType.Changed, uri })));
            }
        }
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const stats = await this.run<Stats>(uri, (sftp, callback) => sftp.stat(uri.path, callback));
        // The protocol has no time of creation
        return { type: typeOf(stats), size: stats.size, mtime: stats.mtime * 1000, ctime: 0 };
    }

    async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        const entries = await this.run<FileEntryWithStats[]>(uri, (sftp, callback) => sftp.readdir(uri.path, callback));
        return Promise.all(entries.map(async ({ filename, attrs }): Promise<[string, vscode.FileType]> => {
            if (!attrs.isSymbolicLink()) {
                return [filename, typeOf(attrs)];
            }
            const target = await this.stat(vscode.Uri.joinPath(uri, filename)).catch(() => undefined);
            return [filename, vscode.FileType.SymbolicLink | (target?.type ?? vscode.FileType.Unknown)];
        }));
    }

    readFile(uri: vscode.Uri): Promise<Uint8Array> {
        return this.run<Buffer>(uri, (sftp, callback) => sftp.readFile(uri.path, callback));
    }

    async writeFile(uri: vscode.Uri, content: Uint8Array, options: { readonly create: boolean; readonly overwrite: boolean }): Promise<void> {
        const exists = await this.stat(uri).then(() => true, error => {
            if ((error as vscode.FileSystemError).code === 'FileNotFound') {
                return false;
            }
            throw error;
        });
        if (exists && !options.overwrite) {
            throw vscode.FileSystemError.FileExists(uri);
        }
        if (!exists && !options.create) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        await this.run<void>(uri, (sftp, callback) => sftp.writeFile(uri.path, Buffer.from(content), callback));
        this._onDidChangeFile.fire([{ type: exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
    }

    createDirectory(uri: vscode.Uri): Promise<void> {
        return this.run<void>(uri, (sftp, callback) => sftp.mkdir(uri.path, callback));
    }

    delete(uri: vscode.Uri): never {
        throw vscode.FileSystemError.NoPermissions(`${uri.path} was not deleted. Do that in a terminal on the node.`);
    }

    rename(uri: vscode.Uri): never {
        throw vscode.FileSystemError.NoPermissions(`${uri.path} was not moved. Do that in a terminal on the node.`);
    }
}
