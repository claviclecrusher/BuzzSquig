/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// The chat panel. It shows what the extension sends (state, streamed text, status) and sends
// back what the user does. It keeps no conversation of its own.

(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const app = /** @type {HTMLElement} */ (document.getElementById('app'));

	/** @type {{history: any[], references: any[], models: {id: string, label: string}[], model?: string, mode: string, busy: boolean, pending: {uri: string, path: string, isNew: boolean, linesAdded: number, linesRemoved: number}[], hasFolder: boolean}} */
	let state = { history: [], references: [], models: [], mode: 'edit', busy: false, pending: [], hasFolder: true };
	let streaming = '';
	let status = '';
	let tokens = 0;

	const modifier = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+';
	const modeNames = { edit: 'Edit', read: 'Read', search: 'Search' };
	const modeHelp = {
		edit: 'Edit: may change files. Changes wait for you to accept or reject.',
		read: 'Read: answers only, changes nothing.',
		search: 'Search: highlights the related places in yellow.',
	};

	/**
	 * @param {string} tag
	 * @param {Record<string, string>} [attributes]
	 * @param {(Node | string)[]} [children]
	 */
	function el(tag, attributes, children) {
		const node = document.createElement(tag);
		for (const [name, value] of Object.entries(attributes ?? {})) {
			node.setAttribute(name, value);
		}
		for (const child of children ?? []) {
			node.append(child);
		}
		return node;
	}

	/** Shapes of the icons, drawn on a 16 by 16 grid. */
	const icons = {
		send: 'M8 13V3.5M3.8 7.7 8 3.5l4.2 4.2',
		stop: 'M4.5 4.5h7v7h-7z',
		accept: 'm3.5 8.5 3 3 6-7',
		reject: 'm4 4 8 8M12 4l-8 8',
		sparkle: 'M8 2.5 9.4 6.6 13.5 8 9.4 9.4 8 13.5 6.6 9.4 2.5 8l4.1-1.4z',
	};

	/** @param {keyof typeof icons} name */
	function icon(name) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('class', `icon ${name}`);
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', icons[name]);
		svg.append(path);
		return svg;
	}

	// ------------------------------------------------------------------ markdown ---

	/** @param {string} text */
	function inline(text) {
		const out = document.createDocumentFragment();
		// `code`, **bold**, *italic*, [text](url), path:line
		const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;
		let last = 0;
		for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
			out.append(text.slice(last, match.index));
			const token = match[0];
			if (match[1]) {
				const body = token.slice(1, -1);
				const code = el('code', {}, [body]);
				const place = body.match(/^([\w./\\@-]+\.[\w]+)(?::(\d+)(?:-(\d+))?)?$/);
				if (place) {
					code.classList.add('link');
					code.addEventListener('click', () => vscode.postMessage({ type: 'open', path: place[1], line: place[2] ? Number(place[2]) : undefined, endLine: place[3] ? Number(place[3]) : undefined }));
				}
				out.append(code);
			} else if (match[2]) {
				out.append(el('strong', {}, [inline(token.slice(2, -2))]));
			} else if (match[3]) {
				out.append(el('em', {}, [inline(token.slice(1, -1))]));
			} else {
				const parts = /** @type {RegExpMatchArray} */ (token.match(/^\[([^\]]+)\]\(([^)]+)\)$/));
				const safe = /^https?:\/\//.test(parts[2]);
				out.append(safe ? el('a', { href: parts[2], title: parts[2] }, [parts[1]]) : parts[1]);
			}
			last = match.index + token.length;
		}
		out.append(text.slice(last));
		return out;
	}

	/** @param {string} source */
	function markdown(source) {
		const root = el('div', { class: 'markdown' });
		const lines = source.replace(/\r\n/g, '\n').split('\n');
		/** @type {string[]} */
		let paragraph = [];
		/** @type {HTMLElement | undefined} */
		let list;
		const flush = () => {
			if (paragraph.length) {
				root.append(el('p', {}, [inline(paragraph.join('\n'))]));
				paragraph = [];
			}
		};
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const fence = line.match(/^\s*```\s*([\w+#.-]*)\s*$/);
			if (fence) {
				flush();
				list = undefined;
				const body = [];
				for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) {
					body.push(lines[i]);
				}
				const pre = el('pre', {}, [el('code', {}, [body.join('\n')])]);
				if (fence[1]) {
					pre.setAttribute('data-language', fence[1]);
				}
				root.append(pre);
				continue;
			}
			const heading = line.match(/^(#{1,4})\s+(.*)$/);
			if (heading) {
				flush();
				list = undefined;
				root.append(el(`h${heading[1].length + 2}`, {}, [inline(heading[2])]));
				continue;
			}
			const item = line.match(/^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/);
			if (item) {
				flush();
				const tag = item[1] ? 'ul' : 'ol';
				if (!list || list.tagName.toLowerCase() !== tag) {
					list = el(tag);
					root.append(list);
				}
				list.append(el('li', {}, [inline(item[3])]));
				continue;
			}
			if (!line.trim()) {
				flush();
				list = undefined;
				continue;
			}
			if (list && /^\s+\S/.test(line) && list.lastElementChild) {
				// Continuation of a list item.
				list.lastElementChild.append(' ', inline(line.trim()));
				continue;
			}
			list = undefined;
			paragraph.push(line);
		}
		flush();
		return root;
	}

	// -------------------------------------------------------------------- render ---

	/** @param {string} path @param {number} [line] @param {number} [endLine] */
	function fileLink(path, line, endLine) {
		const label = line ? `${path}:${line}${endLine && endLine !== line ? `-${endLine}` : ''}` : path;
		const link = el('button', { class: 'file', title: 'Open' }, [label]);
		link.addEventListener('click', () => vscode.postMessage({ type: 'open', path, line, endLine }));
		return link;
	}

	/** @param {any} message */
	function renderMessage(message) {
		const node = el('div', { class: `message ${message.role}` });
		if (message.role === 'user') {
			for (const reference of message.references ?? []) {
				node.append(el('div', { class: 'chips' }, [fileLink(reference.path, reference.startLine, reference.endLine)]));
			}
			node.append(el('div', { class: 'text' }, [message.content]));
			if (message.mode && message.mode !== 'edit') {
				node.append(el('div', { class: 'meta' }, [modeNames[/** @type {'read'|'search'} */ (message.mode)] ?? message.mode]));
			}
			return node;
		}
		if (message.content) {
			node.append(markdown(message.content));
		}
		if (message.marks?.length) {
			const marks = el('div', { class: 'marks' });
			for (const mark of message.marks) {
				marks.append(el('div', { class: 'mark' }, [fileLink(mark.path, mark.startLine, mark.endLine), el('span', {}, [mark.note])]));
			}
			node.append(marks);
		}
		if (message.edited?.length) {
			const edited = el('div', { class: 'edited' }, [el('span', { class: 'label' }, ['Edited'])]);
			for (const path of message.edited) {
				edited.append(fileLink(path));
			}
			node.append(edited);
		}
		for (const notice of message.notices ?? []) {
			node.append(el('div', { class: 'notice' }, [notice]));
		}
		if (message.error) {
			node.append(el('div', { class: 'error' }, [message.error]));
		}
		if (message.model) {
			node.append(el('div', { class: 'meta' }, [state.models.find(model => model.id.endsWith(`:${message.model}`))?.label ?? message.model]));
		}
		return node;
	}

	const messages = el('div', { class: 'messages' });
	const live = el('div', { class: 'message assistant live' });
	const statusLine = el('div', { class: 'status' });
	const pendingBar = el('div', { class: 'pending' });
	const chips = el('div', { class: 'chips' });
	const input = /** @type {HTMLTextAreaElement} */ (el('textarea', { rows: '2', placeholder: 'Ask about the project, or ask for a change…' }));
	const modelSelect = /** @type {HTMLSelectElement} */ (el('select', { title: 'Model' }));
	const modeSelect = /** @type {HTMLSelectElement} */ (el('select', { title: 'Mode' }, [
		el('option', { value: 'edit' }, ['Edit']),
		el('option', { value: 'read' }, ['Read']),
		el('option', { value: 'search' }, ['Search']),
	]));
	const sendButton = /** @type {HTMLButtonElement} */ (el('button', { class: 'send' }));
	const usage = el('span', { class: 'usage' });

	app.append(
		messages,
		pendingBar,
		el('div', { class: 'composer' }, [
			el('div', { class: 'input-box' }, [
				chips,
				input,
				el('div', { class: 'controls' }, [
					el('span', { class: 'select mode' }, [modeSelect]),
					el('span', { class: 'select model' }, [modelSelect]),
					usage,
					sendButton,
				]),
			]),
		]),
	);

	function atBottom() {
		return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 40;
	}

	function scrollDown() {
		messages.scrollTop = messages.scrollHeight;
	}

	function renderLive() {
		const stick = atBottom();
		live.replaceChildren();
		if (streaming) {
			live.append(markdown(streaming));
		}
		statusLine.textContent = status;
		live.append(statusLine);
		if (stick) {
			scrollDown();
		}
	}

	function renderPending() {
		pendingBar.replaceChildren();
		pendingBar.hidden = !state.pending.length;
		if (!state.pending.length) {
			return;
		}
		/** @param {string} label @param {string} command @param {string} title @param {string} [kind] */
		const action = (label, command, title, kind) => {
			const button = el('button', { title, class: kind ?? '' }, [label]);
			button.addEventListener('click', () => vscode.postMessage({ type: 'command', command }));
			return button;
		};
		pendingBar.append(el('div', { class: 'pending-header' }, [
			el('span', { class: 'title', title: 'Files with changes that wait for review' }, [state.pending.length === 1 ? '1 file' : `${state.pending.length} files`]),
			action('Review', 'aiReview.reviewAll', 'Show all changes side by side', 'quiet'),
			action('Accept All', 'aiReview.acceptAll', 'Accept the changes in all files', 'primary'),
			action('Reject All', 'aiReview.rejectAll', 'Reject the changes in all files', 'quiet'),
		]));
		const list = el('div', { class: 'pending-files' });
		for (const file of state.pending) {
			/** @param {'open' | 'accept' | 'reject'} name */
			const send = name => vscode.postMessage({ type: 'review', action: name, uri: file.uri });
			const slash = file.path.lastIndexOf('/');
			const open = el('button', { class: 'pending-file', title: `Go to the changes in ${file.path}` }, [
				el('span', { class: 'name' }, [file.path.slice(slash + 1)]),
				el('span', { class: 'folder' }, [slash > 0 ? file.path.slice(0, slash) : '']),
				...(file.isNew ? [el('span', { class: 'new' }, ['new'])] : []),
				...(file.linesAdded ? [el('span', { class: 'added' }, [`+${file.linesAdded}`])] : []),
				...(file.linesRemoved ? [el('span', { class: 'removed' }, [`−${file.linesRemoved}`])] : []),
			]);
			open.addEventListener('click', () => send('open'));
			const reject = el('button', { class: 'small', title: 'Reject the changes in this file', 'aria-label': `Reject ${file.path}` }, [icon('reject')]);
			reject.addEventListener('click', () => send('reject'));
			const accept = el('button', { class: 'small', title: 'Accept the changes in this file', 'aria-label': `Accept ${file.path}` }, [icon('accept')]);
			accept.addEventListener('click', () => send('accept'));
			list.append(el('div', { class: 'pending-row' }, [open, accept, reject]));
		}
		pendingBar.append(list);
	}

	function render() {
		messages.replaceChildren();
		if (!state.history.length && !state.busy) {
			const empty = el('div', { class: 'empty' }, [
				icon('sparkle'),
				el('p', { class: 'lead' }, ['Ask about this project, or ask for a change.']),
				el('p', {}, ['You accept or reject each change before it stays.']),
				el('div', { class: 'keys' }, [
					el('kbd', {}, [`${modifier}L`]), el('span', {}, ['Add the selected lines to the message']),
					el('kbd', {}, [`${modifier}I`]), el('span', {}, ['Rewrite the selected lines in place']),
				]),
			]);
			if (!state.hasFolder) {
				empty.append(el('p', { class: 'notice' }, ['Open a folder to let the assistant read and change files.']));
			}
			if (!state.models.length) {
				const setup = el('button', {}, ['Set API Key…']);
				setup.addEventListener('click', () => vscode.postMessage({ type: 'command', command: 'aiAssist.setApiKey' }));
				const settings = el('button', {}, ['Open Settings']);
				settings.addEventListener('click', () => vscode.postMessage({ type: 'command', command: 'aiAssist.openSettings' }));
				empty.append(el('p', { class: 'notice' }, ['No model is configured.']), el('p', {}, [setup, ' ', settings]));
			}
			messages.append(empty);
		}
		for (const message of state.history) {
			messages.append(renderMessage(message));
		}
		if (state.busy) {
			messages.append(live);
			renderLive();
		}

		chips.replaceChildren();
		state.references.forEach((reference, index) => {
			const remove = el('button', { class: 'remove', title: 'Remove' }, ['×']);
			remove.addEventListener('click', () => vscode.postMessage({ type: 'removeReference', index }));
			chips.append(el('span', { class: 'chip' }, [fileLink(reference.path, reference.startLine, reference.endLine), remove]));
		});

		modelSelect.replaceChildren(...state.models.map(model => {
			const option = el('option', { value: model.id }, [model.label]);
			return option;
		}));
		if (state.model) {
			modelSelect.value = state.model;
		}
		modelSelect.disabled = !state.models.length;
		modeSelect.value = state.mode;
		modeSelect.title = modeHelp[/** @type {'edit'|'read'|'search'} */ (state.mode)] ?? 'Mode';
		sendButton.replaceChildren(icon(state.busy ? 'stop' : 'send'));
		sendButton.title = state.busy ? 'Stop' : 'Send (Enter)';
		sendButton.setAttribute('aria-label', state.busy ? 'Stop' : 'Send');
		sendButton.classList.toggle('stop', state.busy);
		updateSend();
		showUsage();
		renderPending();
		scrollDown();
	}

	function showUsage() {
		usage.textContent = tokens ? new Intl.NumberFormat('en', { notation: 'compact' }).format(tokens) : '';
		usage.title = `${tokens.toLocaleString()} tokens`;
	}

	function updateSend() {
		sendButton.disabled = !state.busy && !input.value.trim();
	}

	function send() {
		if (state.busy) {
			vscode.postMessage({ type: 'stop' });
			return;
		}
		const text = input.value.trim();
		if (!text) {
			return;
		}
		input.value = '';
		updateSend();
		vscode.postMessage({ type: 'send', text });
	}

	sendButton.addEventListener('click', send);
	input.addEventListener('input', updateSend);
	input.addEventListener('keydown', event => {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			if (!state.busy) {
				send();
			}
		}
	});
	modelSelect.addEventListener('change', () => {
		state.model = modelSelect.value;
		vscode.postMessage({ type: 'setModel', id: modelSelect.value });
	});
	modeSelect.addEventListener('change', () => {
		state.mode = modeSelect.value;
		modeSelect.title = modeHelp[/** @type {'edit'|'read'|'search'} */ (state.mode)] ?? 'Mode';
		vscode.postMessage({ type: 'setMode', mode: modeSelect.value });
	});

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'state':
				state = message;
				if (!state.busy) {
					streaming = '';
					status = '';
				}
				render();
				break;
			case 'begin':
				streaming = '';
				status = '';
				tokens = 0;
				break;
			case 'delta':
				streaming += message.text;
				status = '';
				renderLive();
				break;
			case 'status':
				status = message.text;
				renderLive();
				break;
			case 'usage':
				tokens = message.tokens;
				showUsage();
				break;
			case 'pending':
				state.pending = message.files;
				renderPending();
				break;
			case 'focus':
				input.focus();
				break;
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
