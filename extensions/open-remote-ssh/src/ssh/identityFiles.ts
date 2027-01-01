import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import type { ParsedKey } from 'ssh2';
import * as ssh2 from 'ssh2';
import { untildify } from '../common/files';
import { ILogger } from '../common/logger';
import { isWindows } from '../common/platform';

const homeDir = os.homedir();
const PATH_SSH_CLIENT_ID_DSA = path.join(homeDir, '.ssh', '/id_dsa');
const PATH_SSH_CLIENT_ID_ECDSA = path.join(homeDir, '.ssh', '/id_ecdsa');
const PATH_SSH_CLIENT_ID_RSA = path.join(homeDir, '.ssh', '/id_rsa');
const PATH_SSH_CLIENT_ID_ED25519 = path.join(homeDir, '.ssh', '/id_ed25519');
const PATH_SSH_CLIENT_ID_XMSS = path.join(homeDir, '.ssh', '/id_xmss');
const PATH_SSH_CLIENT_ID_ECDSA_SK = path.join(homeDir, '.ssh', '/id_ecdsa_sk');
const PATH_SSH_CLIENT_ID_ED25519_SK = path.join(homeDir, '.ssh', '/id_ed25519_sk');

const DEFAULT_IDENTITY_FILES: string[] = [
    PATH_SSH_CLIENT_ID_RSA,
    PATH_SSH_CLIENT_ID_ECDSA,
    PATH_SSH_CLIENT_ID_ECDSA_SK,
    PATH_SSH_CLIENT_ID_ED25519,
    PATH_SSH_CLIENT_ID_ED25519_SK,
    PATH_SSH_CLIENT_ID_XMSS,
    PATH_SSH_CLIENT_ID_DSA,
];

export interface SSHKey {
    filename: string;
    parsedKey?: ParsedKey;
    fingerprint?: string;
    agentSupport?: boolean;
    isPrivate?: boolean;
}

/** Where the agent listens. `IdentityAgent` is `none`, the name of an environment variable, or a path; without it the usual agent is used. */
export function agentSocketOf(identityAgent: string | undefined, interpolate: (value: string) => string): string | undefined {
    if (identityAgent?.toLowerCase() === 'none') {
        return undefined;
    }
    const variable = identityAgent === 'SSH_AUTH_SOCK' ? identityAgent : identityAgent?.match(/^\$(?<name>\w+)$/)?.groups?.name;
    if (variable && variable !== 'SSH_AUTH_SOCK') {
        return process.env[variable] || undefined;
    }
    const socket = (!variable && identityAgent ? interpolate(identityAgent) : undefined) || process.env['SSH_AUTH_SOCK'] || (isWindows ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    return socket ? untildify(socket) : undefined;
}

// From https://github.com/openssh/openssh-portable/blob/acb2059febaddd71ee06c2ebf63dcf211d9ab9f2/sshconnect2.c#L1689-L1690
export async function gatherIdentityFiles(identityFiles: string[], sshAgentSock: string | undefined, identitiesOnly: boolean, logger: ILogger) {
    identityFiles = identityFiles.map(untildify).map(i => i.replace(/\.pub$/, ''));
    if (identityFiles.length === 0) {
        identityFiles.push(...DEFAULT_IDENTITY_FILES);
    }

    // In the order of the configuration, whichever file is read first: the server only allows a few attempts
    const fileKeys = (await Promise.all(identityFiles.map(async (keyPath): Promise<SSHKey | undefined> => {
        const publicKeyPath = keyPath + '.pub';

        let buffer: Buffer | undefined;

        try {
            buffer = await fs.promises.readFile(publicKeyPath);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                 logger.error(`Error while loading SSH key ${publicKeyPath}:`, error);
            }
        }

        if(buffer) {
            const result = ssh2.utils.parseKey(buffer);

            if (result instanceof Error || !result) {
                // .pub file exists but isn't a valid SSH key (e.g. PGP key),
                // fall back to reading the private key file directly
                logger.error(`Error while loading SSH key ${publicKeyPath}, falling back to private key file`, result ?? 'unknown error');
            } else {
                const parsedKey = Array.isArray(result) ? result[0] : result;
                const fingerprint = crypto.createHash('sha256').update(parsedKey.getPublicSSH()).digest('base64');

                return {
                    filename: keyPath,
                    parsedKey,
                    fingerprint,
                };
            }
        }

        try {
            buffer = await fs.promises.readFile(keyPath);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                 logger.error(`Error while loading SSH key ${keyPath}:`, error);
            }

            return undefined;
        }

        const result = ssh2.utils.parseKey(buffer);

        if (result instanceof Error || !result) {
            if (result?.message.includes('but no passphrase given')) {
                // needs a passphrase
                // let's add it to the list and the AuthResolver deals with it
                return {
                    filename: keyPath,
                };
            }
            logger.error(`Error while loading SSH key ${keyPath}:`, result);

            return undefined;
        }

        const parsedKey = Array.isArray(result) ? result[0] : result;
        const fingerprint = crypto.createHash('sha256').update(parsedKey.getPublicSSH()).digest('base64');

        return {
            filename: keyPath,
            parsedKey,
            fingerprint,
            isPrivate: true,
        };
    }))).filter(key => key !== undefined);

    let sshAgentParsedKeys: ParsedKey[] = [];
    try {
        if (!sshAgentSock) {
            throw new Error(`There is no agent: SSH_AUTH_SOCK is not defined, or IdentityAgent turns it off`);
        }

        sshAgentParsedKeys = await new Promise<ParsedKey[]>((resolve, reject) => {
            const sshAgent = new ssh2.OpenSSHAgent(sshAgentSock);
            sshAgent.getIdentities((err, publicKeys) => {
                if (err) {
                    reject(err);
                } else {
                    resolve((publicKeys || []) as ParsedKey[]);
                }
            });
        });
    } catch (e) {
        logger.error(`Couldn't get identities from OpenSSH agent`, e);
    }

    const sshAgentKeys: SSHKey[] = sshAgentParsedKeys.map(parsedKey => {
        const fingerprint = crypto.createHash('sha256').update(parsedKey.getPublicSSH()).digest('base64');
        return {
            filename: parsedKey.comment,
            parsedKey,
            fingerprint,
            agentSupport: true
        };
    });

    const agentKeys: SSHKey[] = [];
    const preferredIdentityKeys: SSHKey[] = [];

    for (const agentKey of sshAgentKeys) {
        const { parsedKey: { type }, fingerprint } = agentKey as { parsedKey: ParsedKey; fingerprint: string };
        const foundIdx = fileKeys.findIndex(k => type === k.parsedKey?.type && fingerprint === k.fingerprint);

        if (foundIdx >= 0) {
            preferredIdentityKeys.push({ ...fileKeys[foundIdx], agentSupport: true });
            fileKeys.splice(foundIdx, 1);
        } else if (!identitiesOnly) {
            agentKeys.push(agentKey);
        }
    }

    preferredIdentityKeys.push(...agentKeys);
    preferredIdentityKeys.push(...fileKeys);

    logger.trace(`Identity keys:`, preferredIdentityKeys.length ? preferredIdentityKeys.map(k => `${k.filename} ${k.parsedKey?.type} SHA256:${k.fingerprint}`).join('\n') : 'None');

    return preferredIdentityKeys;
}
