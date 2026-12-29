export const isWindows = process.platform === 'win32';
export const isMacintosh = process.platform === 'darwin';

export const enum Platform {
	Mac,
	Linux,
	Windows
}

export const platform = isMacintosh ? Platform.Mac : isWindows ? Platform.Windows : Platform.Linux;

/**
 * Platform values accepted by the `remote.SSH.remotePlatform` setting.
 */
export type RemotePlatform = 'linux' | 'macos' | 'windows';
