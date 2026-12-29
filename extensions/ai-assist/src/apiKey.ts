/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { addressFromEnvironment, describeProblem, listProviderModels } from './model';
import { runsOnServer } from './place';
import { Provider, providerNames, providers, Settings } from './settings';

const keyPages: Partial<Record<Provider, string>> = {
	claude: 'https://platform.claude.com/keys/api-keys',
	openai: 'https://platform.openai.com/api-keys',
};

async function pickProvider(): Promise<Provider | undefined> {
	const details: Record<Provider, string> = {
		claude: vscode.l10n.t("API key of the Claude Platform"),
		openai: vscode.l10n.t("API key of the OpenAI Platform"),
		local: vscode.l10n.t("Ollama, LM Studio, llama.cpp; most need no key"),
		connector: vscode.l10n.t("Claude Code on your own server, through its subscription"),
	};
	const picked = await vscode.window.showQuickPick(
		providers.map(provider => ({ label: providerNames[provider], description: details[provider], provider })),
		{ title: vscode.l10n.t("Set API Key"), placeHolder: vscode.l10n.t("Which models do you want to use?") },
	);
	return picked?.provider;
}

/**
 * Asks for the key of `provider`, or first for the provider, and tries the key out before it is stored. An
 * empty key removes the stored one. Returns the provider whose key changed.
 */
export async function setApiKey(settings: Settings, provider?: Provider): Promise<Provider | undefined> {
	provider ??= await pickProvider();
	if (!provider) {
		return undefined;
	}
	const has = !!(await settings.key(provider));
	const baseUrl = provider === 'connector' ? await askForAddress(settings.connectorBaseUrl) : settings.baseUrl(provider);
	if (provider === 'connector' && !baseUrl) {
		return undefined;
	}
	const result = await askForKey(settings, provider, has, baseUrl);
	if (!result) {
		return undefined;
	}
	if (provider === 'connector' && baseUrl && baseUrl !== settings.connectorBaseUrl) {
		await settings.setConnectorBaseUrl(baseUrl);
	}
	await settings.setKey(provider, result.key);
	if (result.unchecked) {
		vscode.window.showWarningMessage(vscode.l10n.t("The key is stored, but could not be tried out. {0}", result.unchecked));
	} else if (provider === 'openai' && result.key) {
		await pickOpenAiModels(settings, result.models);
	} else if (provider === 'connector' && !has && result.models.length) {
		await settings.remember('chat', `connector:${result.models.find(model => /opus/.test(model)) ?? result.models[0]}`);
	}
	return provider;
}

interface KeyResult {
	readonly key: string;
	/** What the provider offers with this key. */
	readonly models: readonly string[];
	/** Why it is not known whether the key works. */
	readonly unchecked?: string;
}

/** Asks where the Connector is. Its paths start with /v1, which an address without a path gets by itself. */
async function askForAddress(current: string): Promise<string | undefined> {
	const parse = (value: string) => {
		const url = URL.parse(value.trim());
		return url && /^https?:$/.test(url.protocol) ? url : undefined;
	};
	const value = await vscode.window.showInputBox({
		title: vscode.l10n.t("Connector Address"),
		prompt: runsOnServer()
			? vscode.l10n.t("AI Assist runs on the SSH server, so that server has to reach this address.")
			: vscode.l10n.t("Where the Connector runs."),
		placeHolder: 'http://localhost:8787/v1',
		value: current,
		ignoreFocusOut: true,
		validateInput: value => parse(value) ? undefined : vscode.l10n.t("Enter an address that starts with http:// or https://."),
	});
	const url = value === undefined ? undefined : parse(value);
	if (!url) {
		return undefined;
	}
	if (url.pathname === '/') {
		url.pathname = '/v1';
	}
	return url.href.replace(/\/+$/, '');
}

function askForKey(settings: Settings, provider: Provider, has: boolean, baseUrl: string | undefined): Promise<KeyResult | undefined> {
	const name = providerNames[provider];
	const page = keyPages[provider];
	const getKey: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('link-external'), tooltip: vscode.l10n.t("Get a Key in the Browser") };
	const elsewhere = addressFromEnvironment(provider);
	const input = vscode.window.createInputBox();
	input.title = vscode.l10n.t("{0} API Key", name);
	input.placeholder = vscode.l10n.t("Paste the key");
	// Its address can change without the key; the key is removed in the tab.
	const keeps = has && provider === 'connector';
	input.prompt = keeps
		? vscode.l10n.t("A key is stored. Enter a new one, or leave empty to keep it.")
		: has
		? vscode.l10n.t("A key is stored. Enter a new one, or leave empty to remove it.")
		: vscode.l10n.t("The key is stored encrypted on your computer and is only sent to {0}.", elsewhere ? `${elsewhere.address} (${elsewhere.variable})` : name);
	input.password = true;
	input.ignoreFocusOut = true;
	input.buttons = page ? [getKey] : [];
	return new Promise(resolve => {
		input.onDidTriggerButton(() => page && vscode.env.openExternal(vscode.Uri.parse(page)));
		input.onDidChangeValue(() => input.validationMessage = undefined);
		input.onDidAccept(async () => {
			if (input.busy) {
				return;
			}
			const key = input.value.trim() || (keeps ? await settings.key(provider) : '') || '';
			if (!key) {
				if (has || provider === 'local') {
					resolve({ key, models: [] });
					input.hide();
				}
				return;
			}
			input.busy = true;
			input.enabled = false;
			try {
				resolve({ key, models: await listProviderModels(provider, key, baseUrl) });
				input.hide();
			} catch (error) {
				const problem = describeProblem(error, provider);
				if (problem.kind === 'badKey') {
					input.validationMessage = vscode.l10n.t("{0} does not accept this key. Check that you copied all of it.", name);
				} else {
					resolve({ key, models: [], unchecked: problem.message });
					input.hide();
				}
			} finally {
				input.busy = false;
				input.enabled = true;
			}
		});
		input.onDidHide(() => {
			resolve(undefined);
			input.dispose();
		});
		input.show();
	});
}

/** Without a model in the settings the key would have no effect. */
async function pickOpenAiModels(settings: Settings, models: readonly string[]): Promise<void> {
	if (settings.hasModels('openai') || !models.length) {
		return;
	}
	const picked = await vscode.window.showQuickPick([...models], {
		title: vscode.l10n.t("OpenAI Models"),
		placeHolder: vscode.l10n.t("Which ones should the model menu offer?"),
		canPickMany: true,
		ignoreFocusOut: true,
	});
	if (picked?.length) {
		await settings.setModels('openai', picked);
		await settings.remember('chat', `openai:${picked[0]}`);
	}
}
