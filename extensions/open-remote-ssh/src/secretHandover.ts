import * as vscode from 'vscode';

interface HandedOver {
    readonly secret: string;
    /** When it stops being valid, in milliseconds. */
    readonly until: number;
}

/**
 * Hands passwords and passphrases that worked to the window that opens next. Opening a folder of the server
 * loads the window anew, which would otherwise ask for the same password right after it was typed. They are in
 * the secret storage of the editor (encrypted by the operating system) until the next window reads them, for five
 * minutes at most.
 */
export class SecretHandover implements vscode.Disposable {
    private static readonly KEY = 'handover';
    private static readonly TIME = 5 * 60 * 1000;

    private timer: NodeJS.Timeout | undefined;

    constructor(private readonly secrets: vscode.SecretStorage) {
    }

    /** What the window before this one left, by name. It is deleted with that. */
    async take(): Promise<Map<string, string>> {
        const all = await this.read();
        await this.secrets.delete(SecretHandover.KEY);
        return new Map(Object.entries(all).filter(([, { until }]) => SecretHandover.isValid(until)).map(([name, { secret }]) => [name, secret]));
    }

    async put(secrets: ReadonlyMap<string, string>): Promise<void> {
        if (!secrets.size) {
            return;
        }
        const until = Date.now() + SecretHandover.TIME;
        await this.secrets.store(SecretHandover.KEY, JSON.stringify(Object.fromEntries([...secrets].map(([name, secret]) => [name, { secret, until }]))));
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.deleteExpired().catch(() => { }), SecretHandover.TIME + 1000);
    }

    /** No window took them. Leaves alone what another window put there since. */
    async deleteExpired(): Promise<void> {
        if (Object.values(await this.read()).every(({ until }) => !SecretHandover.isValid(until))) {
            await this.secrets.delete(SecretHandover.KEY);
        }
    }

    private static isValid(until: number): boolean {
        return until > Date.now() && until <= Date.now() + SecretHandover.TIME;
    }

    private async read(): Promise<Record<string, HandedOver>> {
        try {
            return JSON.parse(await this.secrets.get(SecretHandover.KEY) ?? '{}');
        } catch {
            return {};
        }
    }

    dispose(): void {
        clearTimeout(this.timer);
    }
}
