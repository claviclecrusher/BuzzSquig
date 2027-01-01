import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import SSHConfig, { Directive, Line, Section } from 'ssh-config';
import * as vscode from 'vscode';
import { exists as fileExists, normalizeToSlash, untildify } from '../common/files';
import { isWindows } from '../common/platform';
import SSHDestination from './sshDestination';

export type HostConfiguration = {
    // Only a few directives might return an array
    // https://github.com/cyjake/ssh-config/blob/master/src/ssh-config.ts#L10
    CanonicalDomains?: string | string[];
    GlobalKnownHostsFile?: string | string[];
    Host?: string | string[];
    IPQoS?: string | string[];
    Match?: string | string[];
    ProxyCommand?: string | string[];
    SendEnv?: string | string[];
    UserKnownHostsFile?: string | string[];

    // https://github.com/cyjake/ssh-config/blob/master/src/ssh-config.ts#L169
    IdentityFile?: string[];
    LocalForward?: string[];
    RemoteForward?: string[];
    DynamicForward?: string[];
    CertificateFile?: string[];
} & Record<string, string>;

/** A host of the SSH configuration and where it leads to. */
export interface ConfiguredServer {
    readonly name: string;
    readonly address: string;
}

const systemSSHConfig = isWindows ? path.resolve(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'ssh\\ssh_config') : '/etc/ssh/ssh_config';
export const defaultSSHConfigPath = path.resolve(os.homedir(), '.ssh/config');

export function getSSHConfigPath() {
    const sshConfigPath = vscode.workspace.getConfiguration('remote.SSH').get<string>('configFile');
    return sshConfigPath ? untildify(sshConfigPath) : defaultSSHConfigPath;
}

/** Whether `uri` is the SSH configuration. On Windows its path has the letter of the drive in lower case, unlike the one of the home folder. */
export function isSSHConfigFile(uri: vscode.Uri): boolean {
    return uri.fsPath === vscode.Uri.file(getSSHConfigPath()).fsPath;
}

function isDirective(line: Line): line is Directive {
    return line.type === SSHConfig.DIRECTIVE;
}

function isHostSection(line: Line): line is Section {
    return isDirective(line) && line.param === 'Host' && !!line.value && !!(line as Section).config;
}

function isSection(line: Line): line is Section {
    return isDirective(line) && !!(line as Section).config;
}

function isIncludeDirective(line: Line): line is Section {
    return isDirective(line) && line.param === 'Include' && !!line.value;
}

// Special names declared by system-wide config fragments, e.g. `.host` and `machine/.host` in systemd.
// They aren't regular SSH aliases the user configured, so they shouldn't be listed.
function isSpecialHost(value: string) {
    return /(^|\/)\./.test(value);
}

/** The blocks around those that come from a file which is included inside of a block. */
const enclosing = new WeakMap<Line, readonly Section[]>();

/** The names of a `Host` line. */
function namesOf({ value }: Section): string[] {
    return Array.isArray(value) ? value.map(({ val }) => val) : [value];
}

/** Whether a `Host` or `Match` block applies to `host`. */
function appliesTo(block: Section, host: string, matchExec: boolean): boolean {
    const probe = new SSHConfig();
    probe.push({ ...block, config: SSHConfig.parse('Applies yes') });
    return probe.compute(host, { matchExec }).Applies === 'yes';
}

const SSH_CONFIG_PROPERTIES: Record<string, string> = {
    'forwardagent': 'ForwardAgent',
    'globalknownhostsfile': 'GlobalKnownHostsFile',
    'gssapiauthentication': 'GSSAPIAuthentication',
    'gssapidelegatecredentials': 'GSSAPIDelegateCredentials',
    'host': 'Host',
    'hostkeyalias': 'HostKeyAlias',
    'hostname': 'HostName',
    'identitiesonly': 'IdentitiesOnly',
    'identityagent': 'IdentityAgent',
    'identityfile': 'IdentityFile',
    'include': 'Include',
    'match': 'Match',
    'port': 'Port',
    'preferredauthentications': 'PreferredAuthentications',
    'proxycommand': 'ProxyCommand',
    'proxyjump': 'ProxyJump',
    'sendenv': 'SendEnv',
    'serveralivecountmax': 'ServerAliveCountMax',
    'serveraliveinterval': 'ServerAliveInterval',
    'user': 'User',
    'userknownhostsfile': 'UserKnownHostsFile',
};

function normalizeProp(prop: Directive) {
    prop.param = SSH_CONFIG_PROPERTIES[prop.param.toLowerCase()] || prop.param;
}

function normalizeSSHConfig(config: SSHConfig) {
    for (const line of config) {
        if (isDirective(line)) {
            normalizeProp(line);
        }
        if (isSection(line)) {
            normalizeSSHConfig(line.config);
        }
    }
    return config;
}

async function resolveInclude(line: Section, userConfig: boolean): Promise<SSHConfig[]> {
    // Several files on one line come as an array
    const values = Array.isArray(line.value) ? line.value.map(({ val }) => val) : line.value.split(',').map(s => s.trim());
    const configs: SSHConfig[] = [];
    for (const value of values) {
        const cwd = path.dirname(userConfig ? defaultSSHConfigPath : systemSSHConfig);
        const files: string[] = [];
        for await (const p of fs.promises.glob(normalizeToSlash(untildify(value)), { cwd })) {
            const file = path.resolve(cwd, p);
            // A pattern such as `config.d/*` can also match a folder
            if (!(await fs.promises.stat(file).catch(() => undefined))?.isDirectory()) {
                files.push(file);
            }
        }
        // The first value of a setting counts, so the order matters. Like OpenSSH, by name.
        for (const file of files.sort()) {
            configs.push(await parseSSHConfigFromFile(file, userConfig));
        }
    }
    return configs;
}

/**
 * A `Host` or `Match` block has no end of its own, so an `Include` after it is in the block: ssh takes the settings of
 * that file only where the block applies. Returns the block in parts, with what is included between them.
 */
async function resolveIncludesIn(block: Section, userConfig: boolean): Promise<Line[]> {
    const parts: Line[] = [];
    let part: Section | undefined;
    const add = (line: Line) => {
        if (isSection(line)) {
            enclosing.set(line, [...enclosing.get(line) ?? [], block]);
            parts.push(line);
            part = undefined;
            return;
        }
        if (!part) {
            part = { ...block, config: new SSHConfig() };
            parts.push(part);
        }
        part.config.push(line);
    };
    for (const line of block.config) {
        if (isIncludeDirective(line)) {
            (await resolveInclude(line, userConfig)).flat().forEach(add);
        } else {
            add(line);
        }
    }
    return parts.length ? parts : [block];
}

async function parseSSHConfigFromFile(filePath: string, userConfig: boolean) {
    let content = '';
    if (await fileExists(filePath)) {
        content = (await fs.promises.readFile(filePath, 'utf8')).trim();
    }
    const config = normalizeSSHConfig(SSHConfig.parse(content));

    const lines: Line[] = [];
    for (const line of config) {
        if (isIncludeDirective(line)) {
            lines.push(...(await resolveInclude(line, userConfig)).flat());
        } else if (isSection(line)) {
            lines.push(...await resolveIncludesIn(line, userConfig));
        } else {
            lines.push(line);
        }
    }
    config.splice(0, config.length, ...lines);

    return config;
}

export default class SSHConfiguration {

    static interpolate(str: string, values: Record<string, string>): string {
        const results: string[] = [];
        for (let i = 0; i < str.length; i++) {
            if (str[i] === '%' && i + 1 < str.length) {
                const next = str[i + 1];
                if (next in values) {
                    results.push(values[next]);
                    i++;
                    continue;
                }
            }
            results.push(str[i]);
        }
        return results.join('');
    }

    /** For the paths in which OpenSSH also replaces `${NAME}` by the environment variable. One that is not set stays as it is. */
    static interpolatePath(str: string, values: Record<string, string>): string {
        return str.split(/(\$\{\w+\})/).map((part, i) => i % 2
            ? process.env[part.slice(2, -1)] ?? part
            : SSHConfiguration.interpolate(part, values)).join('');
    }

    static async loadFromFS(): Promise<SSHConfiguration> {
        const config = await parseSSHConfigFromFile(getSSHConfigPath(), true);
        config.push(...await parseSSHConfigFromFile(systemSSHConfig, false));

        return new SSHConfiguration(config);
    }

    constructor(private sshConfig: SSHConfig) {
    }

    getAllConfiguredHosts(): string[] {
        const hosts = new Set<string>();
        for (const line of this.sshConfig) {
            if (isHostSection(line)) {
                // A single `Host` line can declare several names, all of which
                // share the block's configuration.
                for (const value of namesOf(line)) {
                    const isPattern = /^!/.test(value) || /[?*]/.test(value);
                    if (!isPattern && !isSpecialHost(value)) {
                        hosts.add(value);
                    }
                }
            }
        }

        return [...hosts.keys()];
    }

    /**
     * The hosts the Welcome page shows. Leaves out the ones that log in as `git`, such as GitHub: they have no shell
     * to connect to. Commands of `Match exec` are not run just to show the page.
     */
    getServers(): ConfiguredServer[] {
        return this.getAllConfiguredHosts()
            .map(name => ({ name, config: this.compute(name, false) }))
            .filter(({ config }) => config.User !== 'git')
            .map(({ name, config }) => {
                const hostname = config.HostName ? SSHConfiguration.interpolate(config.HostName, { '%': '%', 'h': name }) : name;
                const port = config.Port ? parseInt(config.Port, 10) : 22;
                return { name, address: new SSHDestination(hostname, config.User, port === 22 ? undefined : port).toString() };
            });
    }

    getHostConfiguration(host: string): HostConfiguration {
        const config = this.compute(host, true);
        const isNone = (key: string) => String(config[key]).toLowerCase() === 'none';
        // Like OpenSSH: the first one of the two counts, also when it is `none`. Only a command can follow `ProxyJump none`.
        const [first, second] = Object.keys(config).filter(key => key === 'ProxyJump' || key === 'ProxyCommand');
        if (second && !(first === 'ProxyJump' && isNone(first))) {
            delete config[second];
        }
        for (const key of ['ProxyJump', 'ProxyCommand'].filter(isNone)) {
            delete config[key];
        }
        return config;
    }

    private compute(host: string, matchExec: boolean): HostConfiguration {
        const config = new SSHConfig();
        // A host that a file names itself is found also when the file is included in the block of another one.
        config.push(...this.sshConfig.filter(line => (isHostSection(line) && namesOf(line).includes(host)) || (enclosing.get(line) ?? []).every(block => appliesTo(block, host, matchExec))));
        return config.compute(host, { matchExec }) as HostConfiguration;
    }
}
