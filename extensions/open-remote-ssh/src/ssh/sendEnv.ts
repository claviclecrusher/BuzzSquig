import { ILogger } from '../common/logger';
import type { HostConfiguration } from './sshConfig';

/**
 * Convert a glob-style pattern (used in SendEnv) to a regular expression.
 * Supports * (matches any characters) and ? (matches single character).
 */
function globToRegex(pattern: string): RegExp {
    // Escape special regex characters except * and ?
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    // Convert glob wildcards to regex
    const regexPattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${regexPattern}$`);
}

/**
 * Filter environment variables based on SendEnv patterns.
 * Patterns can include wildcards like LC_* or exact names like LANG.
 */
function filterEnvBySendEnv(sendEnvPatterns: string[]): Record<string, string> {
    const result: Record<string, string> = {};

    for (const pattern of sendEnvPatterns) {
        const regex = globToRegex(pattern);
        for (const [key, value] of Object.entries(process.env)) {
            if (regex.test(key) && value !== undefined) {
                result[key] = value;
            }
        }
    }

    return result;
}

/** The variables of this computer that `SendEnv` of the SSH configuration names. */
export function getSendEnvVars(hostConfig: HostConfiguration, logger: ILogger): Record<string, string> {
    const patterns = [hostConfig['SendEnv'] || []].flat();
    if (!patterns.length) {
        return {};
    }

    const variables = filterEnvBySendEnv(patterns);
    const names = Object.keys(variables);
    if (names.length) {
        logger.info(`SendEnv: Sending ${names.length} environment variable(s) to remote: ${names.join(', ')}`);
    } else {
        logger.trace(`SendEnv: No local environment variables matched patterns: ${patterns.join(', ')}`);
    }
    return variables;
}
