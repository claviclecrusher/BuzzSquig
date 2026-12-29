/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IUpdate } from './update.js';

/** The part of a release in the GitHub API that is needed to update from it. */
export interface IGitHubRelease {
	readonly tag_name: string;
	/** The date of the released commit, not the time of the release. */
	readonly created_at: string;
	readonly assets: readonly {
		readonly name: string;
		readonly browser_download_url: string;
		/** Like `sha256:<hex>` */
		readonly digest?: string | null;
	}[];
}

/**
 * Returns the update to a release of the build workflow, or `undefined` if the release is not newer than the
 * running build or has no installer for it.
 *
 * All builds can have the same version number, so the dates of their commits decide which one is newer.
 */
export function getUpdateFromRelease(release: IGitHubRelease, current: { readonly commit?: string; readonly date?: string }, arch: string): IUpdate | undefined {
	const commit = /^build-([0-9a-f]{40})$/.exec(release.tag_name)?.[1];
	const timestamp = Date.parse(release.created_at);
	if (!commit || commit === current.commit || !current.date || !(timestamp > Date.parse(current.date))) {
		return undefined;
	}

	for (const asset of release.assets) {
		const name = /^BuzzSquigUserSetup-(\w+)-(\d+\.\d+\.\d+)\.exe$/.exec(asset.name);
		const sha256hash = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '')?.[1];
		if (name?.[1] === arch && sha256hash) {
			return { version: commit, productVersion: name[2], timestamp, url: asset.browser_download_url, sha256hash };
		}
	}

	return undefined;
}
