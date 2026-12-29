/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { setApiKey } from './apiKey';
import { addressFromEnvironment, describeProblem, hasClaudeCredentials, listProviderModels } from './model';
import { runsOnServer } from './place';
import { Provider, providerNames, providers, secretName, Settings } from './settings';

/** Messages from the webview. */
type FromView = { readonly type: 'ready' } | { readonly type: 'set' | 'check' | 'remove'; readonly provider: Provider };

/** What trying out a key showed. */
interface Check {
	readonly state: 'checking' | 'ok' | 'failed';
	readonly text: string;
}

/** What the webview shows for a provider. */
interface Row {
	readonly provider: Provider;
	readonly name: string;
	readonly stored: boolean;
	readonly canCheck: boolean;
	readonly key: string;
	readonly note: string;
	readonly check: Check | undefined;
}

/** The end of a key, to tell keys apart. A short key would be given away by it. */
function masked(key: string): string {
	return key.length >= 16 ? `••••••••${key.slice(-4)}` : '••••••••';
}

/** Where a key goes when that is not the provider, else an empty text. */
function describeAddress(provider: Provider): string {
	const elsewhere = addressFromEnvironment(provider);
	return !elsewhere ? '' : runsOnServer()
		? vscode.l10n.t("The key goes to {0}, the address in {1} on the SSH server.", elsewhere.address, elsewhere.variable)
		: vscode.l10n.t("The key goes to {0}, the address in {1} on this computer.", elsewhere.address, elsewhere.variable);
}

/** The tab "API Keys": which keys are stored, and what can be done with them. The keys themselves do not get into the page. */
export class KeysPanel implements vscode.Disposable {

	private panel: vscode.WebviewPanel | undefined;
	private readonly checks = new Map<Provider, Check>();
	private readonly subscriptions: vscode.Disposable;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly settings: Settings,
		private readonly onDidChangeKey: () => Promise<void>,
	) {
		this.subscriptions = vscode.Disposable.from(
			// Also when another window or "Set API Key…" changed it.
			context.secrets.onDidChange(({ key }) => this.forgetChecks(providers.filter(provider => secretName(provider) === key))),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('aiAssist.local.baseUrl')) {
					this.forgetChecks(['local']);
				}
				if (event.affectsConfiguration('aiAssist.connector.baseUrl')) {
					this.forgetChecks(['connector']);
				}
			}),
		);
	}

	dispose(): void {
		this.subscriptions.dispose();
		this.panel?.dispose();
	}

	show(): void {
		if (this.panel) {
			this.panel.reveal();
			return;
		}
		const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
		const panel = this.panel = vscode.window.createWebviewPanel('aiAssist.apiKeys', vscode.l10n.t("API Keys"), vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media] });
		panel.iconPath = new vscode.ThemeIcon('key');
		panel.onDidDispose(() => {
			this.panel = undefined;
			this.checks.clear();
		});
		panel.webview.onDidReceiveMessage((message: FromView) => this.onMessage(message));
		const { webview } = panel;
		const nonce = crypto.randomBytes(16).toString('base64');
		const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
		webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${resource('keys.css')}" rel="stylesheet">
</head>
<body>
<main id="keys"></main>
<script nonce="${nonce}" src="${resource('keys.js')}"></script>
</body>
</html>`;
	}

	private async onMessage(message: FromView): Promise<void> {
		if (message.type === 'ready') {
			await this.update();
		} else if (providers.includes(message.provider)) {
			switch (message.type) {
				case 'set': return this.set(message.provider);
				case 'check': return this.check(message.provider);
				case 'remove': return this.remove(message.provider);
			}
		}
	}

	private async set(provider: Provider): Promise<void> {
		if (await setApiKey(this.settings, provider)) {
			await this.onDidChangeKey();
		}
	}

	private async remove(provider: Provider): Promise<void> {
		const remove = vscode.l10n.t("Remove");
		const answer = await vscode.window.showWarningMessage(
			vscode.l10n.t("Remove the {0} API key?", providerNames[provider]),
			{ modal: true, detail: this.settings.baseUrl(provider) !== undefined ? undefined : vscode.l10n.t("It is deleted from this computer only. To make it invalid, delete it on the {0} Platform.", providerNames[provider]) },
			remove,
		);
		if (answer === remove) {
			await this.settings.setKey(provider, '');
			await this.onDidChangeKey();
		}
	}

	/** Asks the provider for its models, which costs nothing. */
	private async check(provider: Provider): Promise<void> {
		if (this.checks.get(provider)?.state === 'checking') {
			return;
		}
		const checking: Check = { state: 'checking', text: vscode.l10n.t("Checking…") };
		this.checks.set(provider, checking);
		await this.update();
		let result: Check;
		try {
			const key = await this.settings.key(provider);
			await listProviderModels(provider, key, this.settings.baseUrl(provider));
			result = { state: 'ok', text: provider === 'local' ? vscode.l10n.t("The server answers") : !key ? vscode.l10n.t("The credentials work") : vscode.l10n.t("The key works") };
		} catch (error) {
			result = { state: 'failed', text: describeProblem(error, provider).message };
		}
		// Not when the key changed in the meantime.
		if (this.checks.get(provider) === checking) {
			this.checks.set(provider, result);
			await this.update();
		}
	}

	private forgetChecks(changed: readonly Provider[]): void {
		for (const provider of changed) {
			this.checks.delete(provider);
		}
		this.update();
	}

	private async row(provider: Provider): Promise<Row> {
		const key = await this.settings.key(provider);
		const row = { provider, name: providerNames[provider], stored: !!key, check: this.checks.get(provider) };
		if (provider === 'local') {
			const address = this.settings.localBaseUrl;
			return { ...row, canCheck: !!address, key: key ? masked(key) : vscode.l10n.t("No key. Most local servers need none."), note: address };
		}
		if (key) {
			return { ...row, canCheck: true, key: masked(key), note: provider === 'connector' ? this.settings.connectorBaseUrl : describeAddress(provider) };
		}
		if (provider === 'claude' && await hasClaudeCredentials()) {
			return {
				...row, canCheck: true, key: vscode.l10n.t("No key stored here"),
				note: [describeAddress(provider), runsOnServer()
					? vscode.l10n.t("In use: the credentials found on the SSH server (ANTHROPIC_API_KEY or ant auth login). A key added here goes first.")
					: vscode.l10n.t("In use: the credentials found on this computer (ANTHROPIC_API_KEY or ant auth login). A key added here goes first."),
				].filter(line => line).join('\n'),
			};
		}
		return { ...row, canCheck: false, key: vscode.l10n.t("No key"), note: provider === 'connector' ? vscode.l10n.t("Claude Code on your own server, through its subscription.") : '' };
	}

	private async update(): Promise<void> {
		if (this.panel) {
			const rows = await Promise.all(providers.map(provider => this.row(provider)));
			this.panel?.webview.postMessage({ type: 'state', rows });
		}
	}
}
