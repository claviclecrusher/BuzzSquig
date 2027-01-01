import type { ServerValidation, ServerVersion } from './server-config/types';

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ILogger } from './common/logger';
import type { SSHClient } from './ssh/sshClient';
import { getServerConfig } from './server-config/get-server-config';
import { fetchRelease } from './fetchRelease';
import { downloadWithRetries } from './common/fetch';
import { sanitizeExtensionIds } from './utils/sanitize-extension-ids';
import { Platform as HostPlatform, RemotePlatform } from './common/platform';
import { quote } from './common/quote';

/**
 * Reads the script template scripts/<templateName>, next to this bundle, and
 * replaces every %%KEY%% occurrence with the matching value from `variables`.
 */
function compileTemplate(templateName: string, variables: Record<string, string>): string {
    const templatePath = path.join(__dirname, 'scripts', templateName);
    let content = fs.readFileSync(templatePath, 'utf8');
    for (const [key, value] of Object.entries(variables)) {
        content = content.replace(new RegExp(`%%${key}%%`, 'g'), () => value);
    }
    return content;
}

/**
 * Matches a hostname against a pattern that may contain wildcards.
 * Returns a specificity score: higher scores indicate more specific matches.
 * Returns -1 if no match.
 */
function matchHostnamePattern(hostname: string, pattern: string): number {
    // Exact match has highest priority
    if (hostname === pattern) {
        return 1000;
    }

    // Catch-all wildcard has lowest priority
    if (pattern === '*') {
        return 1;
    }

    // Convert wildcard pattern to regex
    // Escape special regex characters except *
    const regexPattern = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');

    const regex = new RegExp(`^${regexPattern}$`);

    if (regex.test(hostname)) {
        // Calculate specificity based on the number of non-wildcard characters
        // More specific patterns (more characters) get higher scores
        const nonWildcardChars = pattern.replace(/\*/g, '').length;
        return 10 + nonWildcardChars;
    }

    return -1;
}

/**
 * Finds the best matching path for a hostname from a map of patterns to paths.
 * Supports wildcards with priority: exact match > specific wildcard > general wildcard.
 */
export function findServerInstallPath(hostname: string, pathMap: Record<string, string>): string | undefined {
    let bestMatch: { pattern: string; path: string; score: number } | undefined;

    for (const [pattern, path] of Object.entries(pathMap)) {
        const score = matchHostnamePattern(hostname, pattern);

        if (score > 0) {
            if (!bestMatch || score > bestMatch.score) {
                bestMatch = { pattern, path, score };
            }
        }
    }

    return bestMatch?.path;
}

/** What is asked for when the server is installed or started on a host. */
export interface ServerInstallInputs {
    serverDownloadUrlTemplate: string | undefined;
    serverVersion: ServerVersion;
    extensionIds: string[];
    envVariables: string[];
    sendEnvVars: Record<string, string>;
    /** The platform given in the settings. Without it the host is asked. */
    remotePlatform: RemotePlatform | undefined;
    useSocketPath: boolean;
    customInstallPath: string | undefined;
    localServerDownload: 'auto' | 'always' | 'off';
}

export type ServerInstallOptions = {
    id: string;
    quality: string;
    commit: string;
    version: string;
    release?: string;
    extensionIds: string[];
    envVariables: string[];
    sendEnvVars: Record<string, string>;
    useSocketPath: boolean;
    serverApplicationName: string;
    serverDataFolderName: string;
    serverDownloadUrlTemplate: string;
    customInstallPath?: string;
    serverValidation: ServerValidation;
    serverPlatform: Platform;
    serverArch: Architecture;
    /** SHA-256 of the archive of the server. Without it the archive is not checked. */
    serverChecksum?: string;
    scriptPreventExit: boolean;
    localServerDownload: 'auto' | 'always' | 'off';
};

export type ServerInstallResult = {
    exitCode: number;
    listeningOn: number | string;
    connectionToken: string;
    logFile: string;
    osReleaseId: string;
    arch: string;
    platform: string;
    tmpDir: string;
    [key: string]: unknown;
};

export class ServerInstallError extends Error {
    constructor(message: string) {
        super(message);
    }
}

const DEFAULT_DOWNLOAD_URL_TEMPLATE = 'https://github.com/VSCodium/vscodium/releases/download/${version}.${release}/vscodium-reh-${os}-${arch}-${version}.${release}.tar.gz';

export type Platform = 'alpine' | 'darwin' | 'dragonfly' | 'freebsd' | 'linux' | 'windows';
export type Architecture = 'arm64' | 'armhf' | 'loong64' | 'ppc64le' | 'riscv64' | 's390x' | 'x64';
export type Shell = 'cmd' | 'powershell' | 'bash';

export type DetectedPlatform = {
    detectedPlatform: Platform;
    detectedArch: Architecture;
    detectedShell: Shell;
};

export function parseKernelName(stdout: string): Platform {
    if(/MINGW|MSYS|CYGWIN/i.test(stdout)) {
        return 'windows';
    }

    switch (stdout) {
        case 'Darwin':
            return 'darwin';
        case 'Linux':
            return 'linux';
        case 'FreeBSD':
            return 'freebsd';
        case 'DragonFly':
            return 'dragonfly';
        default:
            throw new ServerInstallError(`Platform not supported: ${stdout}`);
    }
}

export function parseMachineArch(stdout: string): Architecture {
    switch (stdout) {
        case 'x86_64':
        case 'amd64':
            return 'x64';
        case 'armv7l':
        case 'armv8l':
            return 'armhf';
        case 'arm64':
        case 'aarch64':
            return 'arm64';
        case 'ppc64le':
            return 'ppc64le';
        case 'riscv64':
            return 'riscv64';
        case 'loongarch64':
            return 'loong64';
        case 's390x':
            return 's390x';
        default:
            throw new ServerInstallError(`Architecture not supported: ${stdout}`);
    }
}

/**
 * Runs `echo` with values between marks, and returns them. Login files such as `.bashrc` can print something too,
 * which is before the marks. Without the marks in the answer, as when the shell reports an error, returns nothing.
 */
async function echoValues(conn: Pick<SSHClient, 'exec'>, ...values: string[]): Promise<{ values: string[] | undefined; stdout: string; stderr: string }> {
    const answer = await conn.exec(`echo "nazar==${values.join('~')}==nazar"`);
    return { ...answer, values: valuesOf(answer.stdout, values.length) };
}

function valuesOf(stdout: string, count: number): string[] | undefined {
    const found = /nazar==(?<values>.*?)==nazar/.exec(stdout.replace(/\r?\n/g, ' '))?.groups?.values.split('~').map(value => value.trim());
    return found?.length === count ? found : undefined;
}

/** Runs `uname`. Shells such as csh do not know `$(uname)`, but all pass it on to another one. */
async function askUname(conn: Pick<SSHClient, 'exec'>, option: '-s' | '-m'): Promise<{ value: string | undefined; stdout: string; stderr: string }> {
    const answer = await conn.exec(`sh -c 'echo "nazar==$(uname ${option})==nazar"'`);
    return { ...answer, value: valuesOf(answer.stdout, 1)?.[0] };
}

export async function detectPlatform(conn: Pick<SSHClient, 'exec'>, platform: RemotePlatform | undefined, logger: ILogger): Promise<DetectedPlatform> {
    let detectedPlatform: Platform | undefined;
    let detectedShell: Shell = 'bash';
    let machine: string | undefined;

    // Everything at once, which the usual shells of Linux and macOS understand. Each command is a round trip or two.
    if (!platform) {
        const [comspec, pshome, kernel, arch] = (await echoValues(conn, '%COMSPEC%', '$PSHOME', '$(uname -s)', '$(uname -m)')).values ?? [];
        if (comspec === '%COMSPEC%' && !pshome && kernel && arch) {
            detectedPlatform = parseKernelName(kernel);
            machine = arch;
        }
    }

    // One after the other: Windows, and shells that did not understand the command above
    if (detectedPlatform) {
        // known
    } else if (!platform || platform === 'windows') {
        const [comspec, pshome] = (await echoValues(conn, '%COMSPEC%', '$PSHOME')).values ?? [];

        if (comspec && comspec !== '%COMSPEC%') {
            detectedPlatform = 'windows';
            detectedShell = 'cmd';
        } else if (pshome) {
            detectedShell = 'powershell';
            detectedPlatform = /^[A-Za-z]:\\/.test(pshome) ? 'windows' : 'linux';
        } else if (!platform) {
            const { value, stdout, stderr } = await askUname(conn, '-s');

            if (value) {
                detectedPlatform = parseKernelName(value);
            } else if (stderr) {
                throw new ServerInstallError(`Cannot execute "uname -s", yields: ${stderr}`);
            } else {
                throw new ServerInstallError(`Platform not found: ${stdout}`);
            }
        } else {
            detectedPlatform = 'windows';
        }
    } else if (platform === 'macos') {
        detectedPlatform = 'darwin';
    } else {
        detectedPlatform = 'linux';
    }

    logger.trace(`Detected platform: ${detectedPlatform}, ${detectedShell}`);

    let detectedArch: Architecture;

    if (detectedPlatform === 'windows') {
        detectedArch = 'x64';
    } else if (machine) {
        detectedArch = parseMachineArch(machine);
    } else {
        const { value, stdout, stderr } = await askUname(conn, '-m');

        if (value) {
            detectedArch = parseMachineArch(value);
        } else if (stderr) {
            throw new ServerInstallError(`Cannot execute "uname -m", yields: ${stderr}`);
        } else {
            throw new ServerInstallError(`Architecture not found: ${stdout}`);
        }
    }

    logger.trace(`Detected architecture: ${detectedArch}`);

    return { detectedPlatform, detectedArch, detectedShell };
}

export async function installCodeServer(
    conn: SSHClient,
    inputs: ServerInstallInputs,
    logger: ILogger,
    onProgress: (message: string) => void
): Promise<ServerInstallResult> {
    const { detectedPlatform, detectedArch, detectedShell } = await detectPlatform(conn, inputs.remotePlatform, logger);

    const scriptId = crypto.randomBytes(12).toString('hex');
    const installOptions = await buildServerInstallOptions(
        scriptId,
        detectedPlatform === 'windows' ? { ...inputs, localServerDownload: 'off' } : inputs,
        detectedPlatform,
        detectedArch,
        false,
        logger,
    );

    const commandOutput = await runInstallScript(conn, detectedShell, installOptions, logger, onProgress);

    return parseInstallOutput(commandOutput, installOptions, logger);
}

/** The install script without what the variables of SendEnv hold, which can be secrets. */
function withoutValues(script: string, variables: Record<string, string>): string {
    for (const value of Object.values(variables).filter(value => value)) {
        script = script.replaceAll(`=${quote(value, HostPlatform.Linux)}`, '="***"').replaceAll(`="${value.replace(/"/g, '`"')}"`, '="***"');
    }
    return script;
}

async function runInstallScript(
    conn: SSHClient,
    shell: Shell,
    installOptions: ServerInstallOptions,
    logger: ILogger,
    onProgress: (message: string) => void
): Promise<{ stdout: string; stderr: string }> {
    if (installOptions.serverPlatform === 'windows') {
        const installServerScript = generatePowerShellInstallScript(installOptions);

        logger.trace('Server install command:', withoutValues(installServerScript, installOptions.sendEnvVars));

        const installDir = `$HOME\\${installOptions.serverDataFolderName}\\install`;
        const installScript = `${installDir}\\${installOptions.commit}.ps1`;
        const endRegex = new RegExp(`${installOptions.id}: end`);

        // investigate if it's possible to use `-EncodedCommand` flag
        // https://devblogs.microsoft.com/powershell/invoking-powershell-with-complex-expressions-using-scriptblocks/
        // eslint-disable-next-line no-useless-assignment
        let command = '';

        if (shell === 'powershell') {
            command = `md -Force ${installDir}; echo @'\n${installServerScript}\n'@ | Set-Content ${installScript}; powershell -ExecutionPolicy ByPass -File "${installScript}"`;
        } else if (shell === 'bash') {
            command = `mkdir -p ${installDir.replace(/\\/g, '/')} && echo '\n${installServerScript.replace(/'/g, '\'"\'"\'')}\n' > ${installScript.replace(/\\/g, '/')} && powershell -ExecutionPolicy ByPass -File "${installScript}"`;
        } else if (shell === 'cmd') {
            const script = installServerScript.trim()
                // escape double quotes (from powershell/cmd)
                .replace(/"/g, '"""')
                // escape single quotes (from cmd)
                .replace(/'/g, `''`)
                // escape redirect (from cmd)
                .replace(/>/g, `^>`)
                // escape new lines (from powershell/cmd)
                .replace(/\n/g, '\'`n\'');

            command = `powershell "md -Force ${installDir}" && powershell "echo '${script}'" > ${installScript.replace('$HOME', '%USERPROFILE%')} && powershell -ExecutionPolicy ByPass -File "${installScript.replace('$HOME', '%USERPROFILE%')}"`;

            logger.trace('Command length (8191 max):', command.length);

            if (command.length > 8191) {
                throw new ServerInstallError(`Command line too long`);
            }
        } else {
            throw new ServerInstallError(`Not supported shell: ${shell}`);
        }

        return await conn.execPartial(command, (stdout: string) => endRegex.test(stdout));
    } else {
        const installServerScript = generateBashInstallScript(installOptions);

        logger.trace('Server install command:', withoutValues(installServerScript, installOptions.sendEnvVars));
        // Use base64 encoding to avoid shell quoting issues across different login shells (bash, csh, tcsh, fish).
        // csh cannot handle multi-line strings inside single quotes with -c, so piping via base64 is the most portable approach.
        // The one of Debian takes only short words.
        const base64Script = Buffer.from(installServerScript).toString('base64').replace(/.{900}/g, '$& ');
        let transfer: Promise<void> | undefined;
        let transferError: Error | undefined;
        const run = (shell: string) => conn.execPartial(`echo ${base64Script} | tr -d ' ' | base64 -d | ${shell}`, (stdout: string) => {
            const request = transfer ? undefined : parseLocalDownloadMarker(stdout, installOptions.id);
            if (request) {
                transfer = transferServer(conn, installOptions, request, logger, onProgress).catch(e => { transferError = e; });
            }
            return stdout.includes(`${installOptions.id}: end`);
        });
        let output = await run('bash -l');
        if (!output.stdout.includes(`${installOptions.id}: running`)) {
            // A login file can end bash, or replace it with a shell that does not understand the script, such as `exec fish`
            logger.info('The login files of the host did not let the install script run. Trying again without them.', withoutValues(output.stderr.trim(), installOptions.sendEnvVars));
            output = await run('bash');
        }
        if (transferError) {
            if (/\b404\b/.test(transferError.message)) {
                throw new ServerInstallError(describeMissingServer(installOptions));
            }
            throw new ServerInstallError(`The part of the editor that runs on the server could not be downloaded there, nor on this computer to copy it: ${transferError.message}`);
        }
        return output;
    }
}

/**
 * Downloads the server on this computer and copies it to the host, for hosts without internet access. The
 * install script waits until the marker file exists, so it is created on failure too, without the archive.
 */
async function transferServer(
    conn: SSHClient,
    installOptions: ServerInstallOptions,
    request: LocalDownloadRequest,
    logger: ILogger,
    onProgress: (message: string) => void
): Promise<void> {
    const url = resolveServerDownloadUrl(installOptions, request.serverPlatform, request.serverArch);
    const localPath = path.join(os.tmpdir(), `nazar-server-${installOptions.id}.tar.gz`);
    try {
        logger.info(`The host cannot download the server. Downloading ${url} on this computer`);
        onProgress('Downloading its editor part on this computer...');
        await downloadWithRetries(url, localPath);
        onProgress('Copying the editor part to it...');
        await conn.upload(localPath, `${request.serverDir}/vscode-server.tar.gz`);
    } finally {
        await fs.promises.rm(localPath, { force: true });
        await conn.exec(`touch "${request.serverDir}/.server-local-download.done"`);
    }
}

function parseInstallOutput(
    commandOutput: { stdout: string; stderr: string },
    installOptions: ServerInstallOptions,
    logger: ILogger
): ServerInstallResult {
    if (commandOutput.stderr) {
        logger.trace('Server install command stderr:', commandOutput.stderr);
    }
    logger.trace('Server install command stdout:', commandOutput.stdout);

    const resultMap = parseServerInstallOutput(commandOutput.stdout, installOptions.id);
    if (!resultMap) {
        // Not a ServerInstallError: the connection was lost while the script ran, so trying again can help
        throw new Error('The connection was closed before the remote server was ready');
    }

    if (parseInt(resultMap.exitCode, 10) !== 0) {
        throw new ServerInstallError(describeInstallFailure(commandOutput, installOptions));
    }

    return toInstallResult(resultMap, installOptions);
}

/** What the install script printed when it succeeded, as the result of the installation. */
export function toInstallResult(resultMap: Record<string, string>, { envVariables, serverArch }: ServerInstallOptions): ServerInstallResult {
    const listeningOn = resultMap.listeningOn.match(/^\d+$/)
        ? parseInt(resultMap.listeningOn, 10)
        : resultMap.listeningOn;

    const remoteEnvVars = Object.fromEntries(Object.entries(resultMap).filter(([key,]) => envVariables.includes(key)));

    return {
        exitCode: parseInt(resultMap.exitCode, 10),
        listeningOn,
        connectionToken: resultMap.connectionToken,
        logFile: resultMap.logFile,
        osReleaseId: resultMap.osReleaseId,
        arch: resultMap.arch || serverArch,
        platform: resultMap.platform,
        tmpDir: resultMap.tmpDir,
        ...remoteEnvVars
    };
}

function describeMissingServer(options: Pick<ServerInstallOptions, 'commit' | 'serverPlatform' | 'serverArch'>): string {
    return `There is no remote server for this version of the editor (commit ${options.commit}, ${options.serverPlatform}-${options.serverArch}). Install a released version, or set remote.SSH.serverDownloadUrlTemplate.`;
}

/**
 * The reason why the install script failed, from the errors that it and the download tool printed.
 */
export function describeInstallFailure({ stdout, stderr }: { stdout: string; stderr: string }, options: Pick<ServerInstallOptions, 'commit' | 'serverPlatform' | 'serverArch'>): string {
    if (/Error downloading server/.test(stdout) && /\b404\b/.test(stderr + stdout)) {
        return describeMissingServer(options);
    }
    const lines = stdout.split(/\r?\n/);
    const first = lines.findIndex(line => /^Error\b/.test(line));
    if (first < 0) {
        return `The remote server could not be installed: the install script failed without a message. ${stderr.trim()}`.trim();
    }
    const last = lines.findIndex((line, index) => index > first && /^[0-9a-f]{24}: start$/.test(line));
    const reason = lines.slice(first, last < 0 ? first + 1 : last).filter(line => line.trim()).join('\n');
    const detail = /Error downloading server/.test(reason) && stderr.trim() ? `\n${stderr.trim().split(/\r?\n/).slice(-3).join('\n')}` : '';
    return `The remote server could not be installed. ${reason}${detail}`;
}

export function parseServerInstallOutput(output: string, scriptId: string): Record<string, string> | undefined {
    return valuesBetween(output, `${scriptId}: start`, `${scriptId}: end`);
}

/** The values that a script printed as `key==value==` lines between two marks. */
function valuesBetween(output: string, startMark: string, endMark: string): Record<string, string> | undefined {
    const start = output.indexOf(startMark);
    if (start < 0) {
        return undefined;
    }

    const end = output.indexOf(endMark, start + startMark.length);
    if (end < 0) {
        return undefined;
    }

    const values: Record<string, string> = {};
    for (const line of output.substring(start + startMark.length, end).split(/\r?\n/)) {
        const [key, value] = line.split('==');
        values[key] = value;
    }
    return values;
}

export function generateBashInstallScript({ id, quality, version, commit, release, extensionIds, envVariables, sendEnvVars, useSocketPath, serverApplicationName, serverDataFolderName, serverDownloadUrlTemplate, customInstallPath, serverValidation, serverPlatform, serverArch, serverChecksum, scriptPreventExit, localServerDownload }: ServerInstallOptions): string {
    const extensions = extensionIds.map(extId => '--install-extension ' + extId).join(' ');
    const serverDataDir = customInstallPath
        ? customInstallPath.replace(/^~(?=\/|$)/, '$HOME')
        : `$HOME/${serverDataFolderName}`;
    const listenFlag = useSocketPath
        ? `--socket-path="$TMP_DIR/vscode-server-sock-${crypto.randomUUID()}"`
        : '--port=0';
    const envVarLines = envVariables.map(envVar => `  echo "${envVar}==$${envVar}=="`).join('\n');
    const sendEnvVarLines = Object.entries(sendEnvVars).map(([key, value]) => `export ${key}=${quote(value, HostPlatform.Linux)}`).join('\n');

    return compileTemplate('server-setup.sh', {
        DISTRO_VERSION: version,
        DISTRO_COMMIT: commit,
        DISTRO_QUALITY: quality,
        DISTRO_VSCODIUM_RELEASE: release ?? '',
        SERVER_APP_NAME: serverApplicationName,
        SERVER_INITIAL_EXTENSIONS: extensions,
        SERVER_LISTEN_FLAG: listenFlag,
        SERVER_DATA_DIR: serverDataDir,
        SERVER_DATA_DIR_FLAG: customInstallPath ? '--server-data-dir="$SERVER_DATA_DIR"' : '',
        SERVER_VALIDATION_FLAG: serverValidation === 'skip' ? '--disable-client-validation' : '',
        SERVER_DOWNLOAD_URL_TEMPLATE: serverDownloadUrlTemplate.replace(/\$\{/g, '\\${'),
        SCRIPT_ID: id,
        ENV_VAR_LINES: envVarLines,
        SEND_ENV_VAR_LINES: sendEnvVarLines,
        MODIFY_PRODUCT_JSON: serverValidation === 'force' ? 'true' : 'false',
        SERVER_PLATFORM: serverPlatform,
        SERVER_ARCH: serverArch,
        SERVER_CHECKSUM: serverChecksum ?? '',
        SCRIPT_PREVENT_EXIT: String(scriptPreventExit),
        LOCAL_SERVER_DOWNLOAD: localServerDownload
    });
}

export function generatePowerShellInstallScript(options: ServerInstallOptions): string {
    const { id, quality, version, commit, release, extensionIds, envVariables, sendEnvVars, useSocketPath, serverApplicationName, serverDataFolderName, customInstallPath, serverValidation, localServerDownload } = options;
    const extensions = extensionIds.map(extId => '--install-extension ' + extId).join(' ');
    const serverDataDir = customInstallPath
        ? customInstallPath.replace(/^~(?=[\\/]|$)/, '$(Resolve-Path ~)')
        : `$(Resolve-Path ~)\\${serverDataFolderName}`;
    const listenFlag = useSocketPath
        ? `--socket-path="$TMP_DIR/vscode-server-sock-${crypto.randomUUID()}"`
        : '--port=0';
    const envVarLines = envVariables.map(envVar => `    "${envVar}==$${envVar}=="`).join('\n');
    const sendEnvVarLines = Object.entries(sendEnvVars).map(([key, value]) => `$env:${key}="${value.replace(/"/g, '`"')}"`).join('\n');

    let compiledScript = compileTemplate('server-setup.ps1', {
        DISTRO_VERSION: version,
        DISTRO_COMMIT: commit,
        DISTRO_QUALITY: quality,
        DISTRO_VSCODIUM_RELEASE: release ?? '',
        SERVER_APP_NAME: serverApplicationName,
        SERVER_INITIAL_EXTENSIONS: extensions,
        SERVER_LISTEN_FLAG: listenFlag,
        SERVER_DATA_DIR: serverDataDir,
        SERVER_DATA_DIR_FLAG: customInstallPath ? '--server-data-dir=""$SERVER_DATA_DIR""' : '',
        SERVER_VALIDATION_FLAG: serverValidation === 'skip' ? '--disable-client-validation' : '',
        SERVER_DOWNLOAD_URL: resolveServerDownloadUrl(options, 'win32', 'x64'),
        SCRIPT_ID: id,
        ENV_VAR_LINES: envVarLines,
        SEND_ENV_VAR_LINES: sendEnvVarLines,
        MODIFY_PRODUCT_JSON: serverValidation === 'force' ? '$true' : '$false',
        SERVER_CONNECTION_TOKEN: crypto.randomUUID(),
        LOCAL_SERVER_DOWNLOAD: localServerDownload
    });


    const RENAME_MAP: [RegExp, string][] = [
        // --- $SERVER_* (longer first) ---
        [/\$SERVER_DATA_DIR_FLAG(?!\w)/g,       '$df'],
        [/\$SERVER_DATA_DIR(?!\w)/g,            '$d'],
        [/\$SERVER_DOWNLOAD_URL(?!\w)/g,        '$u'],
        [/\$SERVER_VALIDATION_FLAG(?!\w)/g,     '$vf'],
        [/\$SERVER_CONNECTION_TOKEN(?!\w)/g,    '$ct'],
        [/\$SERVER_INITIAL_EXTENSIONS(?!\w)/g,  '$ei'],
        [/\$SERVER_LISTEN_FLAG(?!\w)/g,         '$lf'],
        [/\$SERVER_TOKENFILE(?!\w)/g,           '$tf'],
        [/\$SERVER_LOGFILE(?!\w)/g,             '$l'],
        [/\$SERVER_PIDFILE(?!\w)/g,             '$p'],
        [/\$SERVER_APP_NAME(?!\w)/g,            '$a'],
        [/\$SERVER_SCRIPT(?!\w)/g,              '$sc'],
        [/\$SERVER_ARCH(?!\w)/g,                '$ar'],
        [/\$SERVER_ID(?!\w)/g,                  '$id'],
        [/\$SERVER_DIR(?!\w)/g,                 '$s'],

        // --- function names ---
        [/\bGet-Content\b/gi,                   'gc'],
        [/\bSet-Content\b/gi,                   'sc'],   // Windows PowerShell 5.1 only
        [/\bRemove-Item\b/gi,                   'ri'],
        [/\bStart-Sleep\b/gi,                   'sleep'],
        [/\bSelect-String\b/gi,                 'sls'],
        [/\bGet-Process\b/gi,                   'gps'],
        [/\bInvoke-WebRequest\b/gi,             'iwr'],
        [/\bStart-Process\b/gi,                 'saps'],
        [/\bNew-Item\b/gi,                      'ni'],
        [/\bWrite-Output\b/gi,                  'echo'],

        [/\bPrint-LocalDownloadRequest\b/g,     'pld'],
        [/\bRequest-LocalDownload\b/g,          'rld'],
        [/\bAwait-LocalDownload\b/g,            'ald'],
        [/\bTest-InstalledCommit\b/g,           'tic'],
        [/\bGet-InstalledCommit\b/g,            'gic'],
        [/\bRemove-IfExists\b/g,                'rif'],
        [/\bprintInstallResults\b/g,            'pir'],
        [/\bFailAndExit\b/g,                    'fae'],
    ];

    for (const [re, rep] of RENAME_MAP) {
        compiledScript = compiledScript.replace(re, rep);
    }

    return compiledScript
            // remove comments
            .replace(/^\s*#.*$/gm, '')
            // remove empty lines
            .replace(/(\r?\n\s*){2,}/g, '\n')
            // remove leading spaces
            .replace(/^\s*/gm, '');
}

export async function buildServerInstallOptions(
    id: string,
    inputs: ServerInstallInputs,
    serverPlatform: Platform,
    serverArch: Architecture,
    scriptPreventExit: boolean,
    logger: ILogger,
): Promise<ServerInstallOptions> {
    const config = await getServerConfig();

    const serverDownloadUrlTemplate =
        inputs.serverDownloadUrlTemplate
        || config.serverDownloadUrlTemplate
        || DEFAULT_DOWNLOAD_URL_TEMPLATE;

    const bestRelease = await fetchRelease(
        serverDownloadUrlTemplate,
        config.version,
        config.release,
        inputs.serverVersion,
        logger,
    );

    return {
        id,
        version: bestRelease.version,
        commit: config.commit,
        quality: config.quality,
        release: bestRelease.build,
        extensionIds: sanitizeExtensionIds(inputs.extensionIds),
        envVariables: inputs.envVariables,
        sendEnvVars: inputs.sendEnvVars,
        useSocketPath: inputs.useSocketPath,
        serverApplicationName: config.serverApplicationName,
        serverDataFolderName: config.serverDataFolderName,
        serverDownloadUrlTemplate,
        customInstallPath: inputs.customInstallPath,
        serverValidation: config.serverValidation,
        serverPlatform,
        serverArch,
        // Another server than the one of this editor is only wanted when it is not validated.
        serverChecksum: config.serverValidation === 'strict' ? config.serverChecksums?.[`${serverPlatform}-${serverArch}`] : undefined,
        scriptPreventExit,
        localServerDownload: inputs.localServerDownload
    };
}

export interface LocalDownloadRequest {
    serverPlatform: string;
    serverArch: string;
    serverDir: string;
}

export function parseLocalDownloadMarker(output: string, scriptId: string): LocalDownloadRequest | undefined {
    const values = valuesBetween(output, `${scriptId}: local-download-request`, `${scriptId}: local-download-request-end`);
    if (!values?.platform || !values.serverArch || !values.serverDir) {
        return undefined;
    }
    return { serverPlatform: values.platform, serverArch: values.serverArch, serverDir: values.serverDir };
}

export function resolveServerDownloadUrl(options: ServerInstallOptions, os: string, arch: string): string {
    return options.serverDownloadUrlTemplate
        .replace(/\$\{quality\}/g, options.quality)
        .replace(/\$\{version\}/g, options.version)
        .replace(/\$\{commit\}/g, options.commit)
        .replace(/\$\{os\}/g, os)
        .replace(/\$\{arch\}/g, arch)
        .replace(/\$\{release\}/g, options.release ?? '');
}
