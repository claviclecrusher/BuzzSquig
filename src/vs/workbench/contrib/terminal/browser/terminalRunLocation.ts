/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IShellLaunchConfig } from '../../../../platform/terminal/common/terminal.js';

/** Starts a shell on another machine than the one of the window, such as a node of a Slurm cluster. */
export interface ITerminalRunLocation {
	/** The name of the machine, which the terminal gets when it has none. */
	readonly name: string;
	readonly executable: string;
	readonly args: string[];
}

let runLocation: ITerminalRunLocation | undefined;

// From the built-in extension for SSH
CommandsRegistry.registerCommand('_workbench.terminal.setRunLocation', (_accessor, location: ITerminalRunLocation | undefined) => {
	runLocation = location ?? undefined;
});

/**
 * Lets a new terminal start at the place that the user chose. Terminals that ask for a certain shell or have
 * a purpose of their own, such as tasks, stay on the machine of the window.
 */
export function applyRunLocation(config: IShellLaunchConfig, location = runLocation): IShellLaunchConfig {
	if (!location || config.executable || config.customPtyImplementation || config.attachPersistentProcess || config.extHostTerminalId && config.hideFromUser || config.isFeatureTerminal || config.type) {
		return config;
	}
	return { ...config, name: config.name ?? location.name, icon: config.icon ?? Codicon.server, executable: location.executable, args: location.args };
}
