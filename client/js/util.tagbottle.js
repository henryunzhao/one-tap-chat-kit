// Encrypted table bottle.
//
// A guest who tapped a sticker holds the tag key in the URL fragment. The note
// is encrypted in the browser with a key derived from that tag key; the Worker
// stores only ciphertext, a timestamp and an opaque device hash. The owner's
// Cloudflare account therefore never holds readable message content.

import { sha256 } from 'js-sha256';
import { t } from './util.i18n.js';
import { seal, open } from './util.aead.js';
import { getDeviceId } from './util.roomkeys.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const TEXT_LIMIT = 300;

async function bottleKey(tagKey) {
	const base = await crypto.subtle.importKey('raw', enc.encode(tagKey || ''), 'HKDF', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits({
		name: 'HKDF', hash: 'SHA-256',
		salt: enc.encode('nfc-bottle-v1'),
		info: enc.encode('nfc-table-note-v1')
	}, base, 256);
	return new Uint8Array(bits);
}

export async function sealBottleText(tagKey, text) {
	const key = await bottleKey(tagKey);
	return seal(key, enc.encode(JSON.stringify({ t: String(text).slice(0, TEXT_LIMIT), d: Date.now() })));
}

export async function openBottleText(tagKey, wire) {
	try {
		const key = await bottleKey(tagKey);
		const plain = open(key, wire);
		if (!plain) return null;
		const data = JSON.parse(dec.decode(plain));
		if (!data || typeof data.t !== 'string') return null;
		return data;
	} catch (e) {
		return null;
	}
}

function deviceHash(tagId) {
	return sha256('nfc-bottle|' + tagId + '|' + getDeviceId()).slice(0, 32);
}

function el(tag, cls, text) {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text !== undefined) node.textContent = text;
	return node;
}

export function tagBottleSectionHtml() {
	return `<div class="settings-section">
		<div class="settings-section-title">${t('bottle.table_title', 'Table bottle')}</div>
		<div class="settings-item">
			<div class="settings-item-label">
				<div>${t('bottle.table_write', 'Leave a note for the next guest')}</div>
				<div class="settings-item-desc">${t('bottle.table_notice', 'Visible to guests at this table · deleted after 72 hours · cannot be taken back')}</div>
				<div class="settings-item-desc">${t('bottle.table_privacy', 'Encrypted in your browser. The node stores only ciphertext, so the owner cannot filter keywords — they can only delete, block or pause this table.')}</div>
			</div>
		</div>
		<textarea id="tag-bottle-text" class="bottle-field" maxlength="${TEXT_LIMIT}" placeholder="${t('bottle.text_placeholder', 'What would you like to say?')}"></textarea>
		<div class="bottle-actions">
			<button type="button" class="bottle-btn" id="tag-bottle-send">${t('bottle.table_send', 'Send as written')}</button>
			<button type="button" class="bottle-btn secondary" id="tag-bottle-pick">${t('bottle.table_pick', 'Pick one up')}</button>
		</div>
		<div id="tag-bottle-result" class="bottle-note"></div>
	</div>`;
}

export function bindTagBottleSection(root, rd) {
	if (!root || !rd || !rd.tag || !rd.tag.tagId || !rd.tag.tagKey) return;
	const tagId = rd.tag.tagId;
	const tagKey = rd.tag.tagKey;
	const dh = deviceHash(tagId);
	const text = root.querySelector('#tag-bottle-text');
	const send = root.querySelector('#tag-bottle-send');
	const pick = root.querySelector('#tag-bottle-pick');
	const result = root.querySelector('#tag-bottle-result');
	const say = (key, fallback) => { if (result) result.textContent = t(key, fallback); };

	if (send) send.onclick = async () => {
		const body = String(text.value || '').trim();
		if (!body) { say('bottle.table_empty', 'Write something first.'); return; }
		send.disabled = true;
		try {
			const cipher = await sealBottleText(tagKey, body);
			const res = await fetch('/api/bottle', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'x-device-hash': dh },
				body: JSON.stringify({ tag: tagId, c: cipher, dh })
			});
			const data = await res.json().catch(() => null);
			if (!res.ok || !data || !data.ok) {
				const code = data && data.error;
				say(code === 'full' ? 'bottle.table_full' : code === 'rate_limited' ? 'bottle.table_slow' : 'bottle.table_failed',
					code === 'full' ? 'This table bottle is full.' : code === 'rate_limited' ? 'Please wait a moment.' : 'Could not send the note.');
				return;
			}
			text.value = '';
			say('bottle.table_sent', 'Left at this table. The next guest can pick it up.');
		} catch (e) {
			say('bottle.table_failed', 'Could not send the note.');
		} finally {
			send.disabled = false;
		}
	};

	if (pick) pick.onclick = async () => {
		pick.disabled = true;
		try {
			const res = await fetch('/api/bottle?tag=' + encodeURIComponent(tagId) + '&dh=' + encodeURIComponent(dh), {
				headers: { 'x-device-hash': dh }
			});
			const data = await res.json().catch(() => null);
			if (res.status === 429 || (data && data.error === 'rate_limited')) {
				say('bottle.table_slow', 'Please wait a moment.');
				return;
			}
			if (!res.ok || !data || !data.ok || !data.bottles || !data.bottles.length) {
				say('bottle.table_empty_pick', 'No notes at this table right now.');
				return;
			}
			const picked = [];
			for (const item of data.bottles.slice(0, 10)) {
				const plain = await openBottleText(tagKey, item.c);
				if (plain && plain.t) picked.push(plain.t);
			}
			if (!picked.length) { say('bottle.table_empty_pick', 'No notes at this table right now.'); return; }
			if (result) result.textContent = '';
			for (const line of picked) result.appendChild(el('div', 'bottle-hop-text', line));
		} catch (e) {
			say('bottle.table_failed', 'Could not send the note.');
		} finally {
			pick.disabled = false;
		}
	};
}
