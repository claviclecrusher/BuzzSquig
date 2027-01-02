/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/** The connections a model can come from. */
export type Provider = 'claude' | 'openai' | 'local' | 'connector';

export const providers: readonly Provider[] = ['claude', 'openai', 'local', 'connector'];

export const providerNames: Record<Provider, string> = { claude: 'Claude', openai: 'OpenAI', local: 'Local', connector: 'Connector' };

/** What a model is picked for. The choice is remembered per purpose. */
export type Purpose = 'chat' | 'edit' | 'completion';

const purposes: readonly Purpose[] = ['chat', 'edit', 'completion'];

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A model the user can pick: one model of one connection. */
export interface ModelChoice {
	/** `provider:model` */
	readonly id: string;
	readonly provider: Provider;
	readonly model: string;
	readonly label: string;
}

/** A model as an OpenAI-compatible server reports it. */
export interface ServerModel {
	readonly id: string;
	/** The model that `id` stands for now, such as `claude-opus-5-6`. Only the Connector reports it. */
	readonly resolved?: string;
}

/** A resolved model with what is needed to call it. */
export interface ModelPick extends ModelChoice {
	/** The stored API key, if any. */
	readonly key: string | undefined;
	/** Base address, for the local connection and the Connector. */
	readonly baseUrl: string | undefined;
	readonly effort: Effort;
}

export const secretName = (provider: Provider) => `aiAssist.key.${provider}`;
const connectorModelsName = 'aiAssist.connector.models';
const rememberedName = (purpose: Purpose) => `aiAssist.model.${purpose}`;

/** The parts of the id of a Claude model: "opus" and "5.6" for `claude-opus-5-6`. */
function claudeModel(model: string): { readonly family: string; readonly version: string } | undefined {
	const match = /^claude-(?<family>[a-z]+)-(?<major>\d{1,2})(?:-(?<minor>\d{1,2}))?$/.exec(model);
	if (!match?.groups) {
		return undefined;
	}
	const { family, major, minor } = match.groups;
	return { family, version: minor ? `${major}.${minor}` : major };
}

/**
 * The name shown for a model: "Claude Opus 5.6" for `claude-opus-5-6`, "cn-opus-5.6" for the Connector's
 * `connector-opus` that stands for it, else the provider and the id.
 */
function modelLabel(provider: Provider, model: string, resolved?: string): string {
	if (provider === 'connector') {
		const claude = claudeModel((resolved ?? '').replace(/-\d{8}$/, ''));
		return claude ? `cn-${claude.family}-${claude.version}` : `cn-${model.replace(/^connector-/, '')}`;
	}
	const claude = provider === 'claude' ? claudeModel(model) : undefined;
	if (claude) {
		return `Claude ${claude.family[0].toUpperCase()}${claude.family.slice(1)} ${claude.version}`;
	}
	return `${providerNames[provider]} · ${model}`;
}

/** Settings, stored API keys and the list of models on offer. */
export class Settings {

	/** What the Connector offers, asked for at most once a minute. */
	private connectorModels: { readonly at: number; readonly baseUrl: string; readonly models: Promise<ServerModel[]> } | undefined;
	private localModels: { readonly at: number; readonly baseUrl: string; readonly models: string[] } | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly listServerModels: (baseUrl: string, key: string | undefined) => Promise<ServerModel[]>,
		private readonly hasClaudeCredentials: () => Promise<boolean>,
	) { }

	private get config(): vscode.WorkspaceConfiguration {
		return vscode.workspace.getConfiguration('aiAssist');
	}

	get effort(): Effort {
		return this.config.get<Effort>('claude.effort', 'medium');
	}

	get maxToolRounds(): number {
		return Math.max(1, this.config.get<number>('chat.maxToolRounds', 30));
	}

	/** What the user wants in all projects. */
	get globalRules(): string {
		return this.config.get<string>('rules', '').trim();
	}

	get completionEnabled(): boolean {
		return this.config.get<boolean>('completion.enabled', false);
	}

	setCompletionEnabled(enabled: boolean): Thenable<void> {
		return this.config.update('completion.enabled', enabled, vscode.ConfigurationTarget.Global);
	}

	/** The model for the summaries in the symbol map, or '' when none was chosen. */
	get summaryModel(): string {
		return this.config.get<string>('summary.model', '').trim();
	}

	setSummaryModel(choiceId: string): Thenable<void> {
		return this.config.update('summary.model', choiceId, vscode.ConfigurationTarget.Global);
	}

	/** Whether summaries follow the code by themselves. */
	get summaryAutoUpdate(): boolean {
		return this.config.get<boolean>('summary.autoUpdate', false);
	}

	setSummaryAutoUpdate(enabled: boolean): Thenable<void> {
		return this.config.update('summary.autoUpdate', enabled, vscode.ConfigurationTarget.Global);
	}

	/** How much of a function has to be different before its summary is written again by itself, from 0 to 1. */
	get summaryChangedPart(): number {
		return Math.min(100, Math.max(0, this.config.get<number>('summary.changedPercent', 20))) / 100;
	}

	get localBaseUrl(): string {
		return this.config.get<string>('local.baseUrl', 'http://localhost:11434/v1').trim();
	}

	get connectorBaseUrl(): string {
		return this.config.get<string>('connector.baseUrl', 'http://localhost:8787/v1').trim();
	}

	setConnectorBaseUrl(baseUrl: string): Thenable<void> {
		return this.config.update('connector.baseUrl', baseUrl, vscode.ConfigurationTarget.Global);
	}

	/** The address of `provider`, for those that do not have a fixed one. */
	baseUrl(provider: Provider): string | undefined {
		return provider === 'local' ? this.localBaseUrl : provider === 'connector' ? this.connectorBaseUrl : undefined;
	}

	key(provider: Provider): Thenable<string | undefined> {
		return this.context.secrets.get(secretName(provider));
	}

	async setKey(provider: Provider, key: string): Promise<void> {
		if (key) {
			await this.context.secrets.store(secretName(provider), key);
		} else {
			await this.context.secrets.delete(secretName(provider));
		}
	}

	/** Whether the settings name models of `provider`. */
	hasModels(provider: Provider): boolean {
		return this.configured(provider).length > 0;
	}

	setModels(provider: Provider, models: readonly string[]): Thenable<void> {
		return this.config.update(`${provider}.models`, models, vscode.ConfigurationTarget.Global);
	}

	/** The provider that needs a key before the chat can start, if any. */
	async missingKey(): Promise<Provider | undefined> {
		const [choices, key] = await Promise.all([this.choices(), this.key('claude')]);
		return choices.length && this.preferred('chat', choices).provider === 'claude' && !key && !await this.hasClaudeCredentials() ? 'claude' : undefined;
	}

	private configured(provider: Provider): string[] {
		const models = this.config.get<string[]>(`${provider}.models`, []);
		return models.map(model => String(model).trim()).filter(model => model.length > 0);
	}

	/** Models of the local server: the configured ones, or else what the server reports (cached for a minute). */
	private async local(): Promise<string[]> {
		const baseUrl = this.localBaseUrl;
		if (!baseUrl) {
			// Without an address the client would send the code to OpenAI.
			return [];
		}
		const configured = this.configured('local');
		if (configured.length) {
			return configured;
		}
		const cached = this.localModels;
		if (cached && cached.baseUrl === baseUrl && Date.now() - cached.at < 60_000) {
			return cached.models;
		}
		let models: string[] = [];
		try {
			models = (await this.listServerModels(baseUrl, await this.key('local'))).map(model => model.id);
		} catch {
			// No local server running.
		}
		if (!models.length) {
			// It offers no models. Those in use stay, or the chat would send the code to another provider.
			const inUse = [...purposes.map(purpose => this.context.globalState.get<string>(rememberedName(purpose), '')), this.summaryModel];
			models = [...new Set(inUse.filter(id => id.startsWith('local:')).map(id => id.slice('local:'.length)))];
		}
		this.localModels = { at: Date.now(), baseUrl, models };
		return models;
	}

	/**
	 * Models the Connector reports. While it does not answer, the ones it reported last stay on offer: without
	 * them the chat would go on with a model that costs money.
	 */
	private async connector(): Promise<ServerModel[]> {
		const baseUrl = this.connectorBaseUrl;
		const key = await this.key('connector');
		if (!baseUrl || !key) {
			return [];
		}
		if (this.connectorModels?.baseUrl !== baseUrl || Date.now() - this.connectorModels.at >= 60_000) {
			// Earlier versions remembered the ids only.
			const known = this.context.globalState.get<(string | ServerModel)[]>(connectorModelsName, []).map(model => typeof model === 'string' ? { id: model } : model);
			this.connectorModels = {
				at: Date.now(),
				baseUrl,
				models: this.listServerModels(baseUrl, key).then(async models => {
					await this.context.globalState.update(connectorModelsName, models);
					return models;
				}, () => known),
			};
		}
		return this.connectorModels.models;
	}

	/** Every model of every connection that can be used. */
	async choices(): Promise<ModelChoice[]> {
		const out: ModelChoice[] = [];
		const add = (provider: Provider, models: string[]) => {
			for (const model of models) {
				out.push({ id: `${provider}:${model}`, provider, model, label: modelLabel(provider, model) });
			}
		};
		// Each key comes from the computer of the user: over SSH, asking for one after the other takes a round trip each.
		const [openaiKey, local, connector] = await Promise.all([this.key('openai'), this.local(), this.connector()]);
		add('claude', this.configured('claude'));
		if (openaiKey) {
			add('openai', this.configured('openai'));
		}
		add('local', local);
		for (const { id, resolved } of connector) {
			out.push({ id: `connector:${id}`, provider: 'connector', model: id, label: modelLabel('connector', id, resolved) });
		}
		return out;
	}

	/** The model to use for `purpose`: the one asked for, else the one used last, else the first on offer. */
	async resolve(purpose: Purpose, choiceId?: string): Promise<ModelPick> {
		const choices = await this.choices();
		if (!choices.length) {
			throw new Error(vscode.l10n.t("No AI model is configured. Add one in the AI Assist settings."));
		}
		return this.pick(choices.find(c => c.id === choiceId) ?? this.preferred(purpose, choices));
	}

	/** The model for summaries and recommendations. Never another than the chosen one, which could cost money. */
	async resolveSummaryModel(): Promise<ModelPick> {
		const id = this.summaryModel;
		const choice = (await this.choices()).find(c => c.id === id);
		if (!choice) {
			throw new Error(vscode.l10n.t("The model for summaries is not available: {0}", id));
		}
		return this.pick(choice);
	}

	private async pick(choice: ModelChoice): Promise<ModelPick> {
		return {
			...choice,
			key: await this.key(choice.provider),
			baseUrl: this.baseUrl(choice.provider),
			effort: this.effort,
		};
	}

	/** The id of the model `resolve` would return for `purpose`, or undefined when none is on offer. */
	async current(purpose: Purpose): Promise<string | undefined> {
		const choices = await this.choices();
		return choices.length ? this.preferred(purpose, choices).id : undefined;
	}

	private preferred(purpose: Purpose, choices: readonly ModelChoice[]): ModelChoice {
		const remembered = this.context.globalState.get<string>(rememberedName(purpose));
		return choices.find(c => c.id === remembered)
			// Another one of the same connection when that one is gone: another connection can cost money, and gets the code.
			?? choices.find(c => remembered?.startsWith(`${c.provider}:`))
			// A completion has to be there before the user has typed it, and there are many of them.
			?? (purpose === 'completion' ? choices.find(c => /haiku/.test(c.model)) : undefined)
			?? choices[0];
	}

	remember(purpose: Purpose, choiceId: string): Thenable<void> {
		return this.context.globalState.update(rememberedName(purpose), choiceId);
	}

	/** Forgets the cached model lists of the local server and the Connector. */
	refresh(): void {
		this.connectorModels = undefined;
		this.localModels = undefined;
	}
}
