/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// The tab "API Keys". It shows what the extension sends and sends back which button was pressed.

(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const main = /** @type {HTMLElement} */ (document.getElementById('keys'));

	/** @typedef {{provider: string, name: string, stored: boolean, canCheck: boolean, key: string, note: string, check?: {state: string, text: string}}} Row */

	/** @param {string} tag @param {string} className @param {(Node | string)[]} [children] */
	function el(tag, className, children) {
		const node = document.createElement(tag);
		node.className = className;
		node.append(...children ?? []);
		return node;
	}

	/** The parts of a card that change. The cards stay, so that the focus does too. @type {Map<string, (row: Row) => void>} */
	const cards = new Map();

	/** @param {Row} row */
	function addCard({ provider, name }) {
		const key = el('div', 'key');
		const note = el('div', 'note');
		const result = el('div', 'result');
		result.setAttribute('role', 'status');
		/** @param {string} type */
		const button = type => {
			const node = el('button', type);
			node.addEventListener('click', () => vscode.postMessage({ type, provider }));
			return node;
		};
		const [set, tryOut, remove] = [button('set'), button('check'), button('remove')];
		const title = el('h2', '', [name]);
		title.id = `name-${provider}`;
		const card = el('section', 'card', [el('div', 'about', [title, key, note, result]), el('div', 'actions', [set, tryOut, remove])]);
		card.setAttribute('aria-labelledby', title.id);
		card.dataset.provider = provider;
		main.append(card);
		cards.set(provider, row => {
			card.classList.toggle('stored', row.stored);
			key.textContent = row.key;
			note.textContent = row.note;
			result.textContent = row.check?.text ?? '';
			result.className = `result ${row.check?.state ?? ''}`;
			set.textContent = row.stored ? 'Change…' : 'Add Key…';
			set.classList.toggle('primary', !row.stored && provider !== 'local' && provider !== 'connector');
			tryOut.textContent = 'Check';
			tryOut.hidden = !row.canCheck;
			remove.textContent = 'Remove…';
			if (!row.stored && document.activeElement === remove) {
				set.focus();
			}
			remove.hidden = !row.stored;
			for (const node of [set, tryOut, remove]) {
				node.setAttribute('aria-label', `${node.textContent} (${name})`);
			}
		});
	}

	main.append(
		el('h1', '', ['API Keys']),
		el('p', 'lead', ['The keys AI Assist uses. They are kept in the secret storage of your computer, and each one is only sent to its own provider, or to the address that its card shows.']),
	);

	window.addEventListener('message', ({ data }) => {
		if (data.type === 'state') {
			for (const row of /** @type {Row[]} */ (data.rows)) {
				if (!cards.has(row.provider)) {
					addCard(row);
				}
				cards.get(row.provider)?.(row);
			}
		}
	});
	vscode.postMessage({ type: 'ready' });
}());
