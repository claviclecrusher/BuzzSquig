export interface IDisposable {
    dispose(): void;
}

/** Calls `fn` when it is disposed for the first time. */
export function toDisposable(fn: () => void): IDisposable {
    let isDisposed = false;
    return {
        dispose: () => {
            if (!isDisposed) {
                isDisposed = true;
                fn();
            }
        },
    };
}

export function disposeAll(disposables: IDisposable[]): void {
    while (disposables.length) {
        const item = disposables.pop();
        if (item) {
            item.dispose();
        }
    }
}

export abstract class Disposable {
    private _isDisposed = false;

    protected _disposables: IDisposable[] = [];

    public dispose(): void {
        if (this._isDisposed) {
            return;
        }
        this._isDisposed = true;
        disposeAll(this._disposables);
    }

    protected _register<T extends IDisposable>(value: T): T {
        if (this._isDisposed) {
            value.dispose();
        } else {
            this._disposables.push(value);
        }
        return value;
    }
}
