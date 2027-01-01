/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The part of the opened folders that the views show and AI Assist reads: a Git repository, any folder, or everything.

/** The innermost of `repositories` that `uri` is in. All are addresses without a slash at the end. */
export function repositoryOf(uri: string, repositories: ReadonlySet<string>): string | undefined {
	for (let folder = uri; folder; folder = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))) {
		if (repositories.has(folder)) {
			return folder;
		}
	}
	return undefined;
}

export function isInFolder(uri: string, folder: string): boolean {
	return uri === folder || uri.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
}

export class CoreProject {

	constructor(
		/** Missing when it is everything that is open. */
		readonly uri: string | undefined,
		readonly name: string,
		private readonly _repositories: ReadonlySet<string>,
	) { }

	/** A repository inside of another is a project of its own. In a folder that is none, everything counts. */
	contains(uri: string): boolean {
		return this.uri === undefined || isInFolder(uri, this.uri) && (!this._repositories.has(this.uri) || repositoryOf(uri, this._repositories) === this.uri);
	}

	/** Whether it has a part in `folder`, or `folder` one in it. */
	touches(folder: string): boolean {
		return this.uri === undefined || isInFolder(this.uri, folder) || isInFolder(folder, this.uri);
	}
}

/** The items of a map from addresses that belong to the project. */
export function inProject<T>(files: ReadonlyMap<string, T>, project: CoreProject): ReadonlyMap<string, T> {
	return project.uri === undefined ? files : new Map([...files].filter(([uri]) => project.contains(uri)));
}
