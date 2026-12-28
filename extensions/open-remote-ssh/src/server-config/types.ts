export type ServerVersion = 'closest' | 'latest' | 'match' | string;
export type ServerValidation = 'force' | 'skip' | 'strict';

export type IServerConfig = {
    version: string;
    commit: string;
    quality: string;
    release: string;
    serverApplicationName: string;
    serverDataFolderName: string;
    serverDownloadUrlTemplate?: string;
    serverValidation: ServerValidation;
    /** SHA-256 of the archives of the server that was built together with this editor, by platform and architecture, such as `linux-x64`. */
    serverChecksums?: Record<string, string>;
};
