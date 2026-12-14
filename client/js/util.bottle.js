// Message in a bottle — a link you can throw into any chat or forum.
//
// There is no server component and no shared database. The whole bottle lives
// in the URL fragment after `#b=`. Browsers never send fragments to servers, so
// nothing lands in anyone's logs and nobody has to run a relay.
//
// Every buyer deploys the same build, so a bottle written on one node opens
// unchanged on any other node. The "sea" is wherever people share links:
// a Discord channel, a group chat, a forum thread, a poster with a QR code.
//
// What the fragment contains (deflate-compressed, base64url, versioned):
//   b1.<payload>  ->  { c: [ { n: name, t: text, d: time }, ... ] }
//
// `c` is the chain. Every time someone picks up a bottle they can add a line
// and throw it back, so a bottle grows as it travels.
//
// Bottles are deliberately NOT encrypted. To be picked up by a stranger, the
// text has to be readable by whoever holds the link. The UI says so plainly.

import { deflateSync, inflateSync } from 'fflate';
import { t } from './util.i18n.js';

const PREFIX = 'b1.';
const enc = new TextEncoder();
const dec = new TextDecoder();

export const LIMITS = {
	textChars: 500,
	nameChars: 15,
	maxHops: 8,
	// Guard against a huge fragment being used to hang the tab on decode.
	maxRawBytes: 16384,
	maxPayloadChars: 3000
};

// ---- base64url (shared shape with the tag helpers, kept local so this module
// stays standalone and can be imported in a plain Node test) ----------------

function toB64url(bytes) {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	}
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
	const clean = String(str).replace(/-/g, '+').replace(/_/g, '/');
	const pad = clean.length % 4 ? '='.repeat(4 - (clean.length % 4)) : '';
	const bin = atob(clean + pad);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function cleanText(value, max) {
	return String(value === undefined || value === null ? '' : value)
		.replace(/\r\n?/g, '\n')
		.trim()
		.slice(0, max);
}

// ---- encode / decode -------------------------------------------------------

// Encode a hop chain into a fragment-safe string. Returns null when the caller
// handed us something too big, so the UI can say "shorten it" instead of
// producing a link that breaks in a chat app.
export function encodeBottle(entries) {
	if (!Array.isArray(entries) || !entries.length) return null;
	if (entries.length > LIMITS.maxHops) return null;
	const chain = entries.map(e => ({
		n: cleanText(e && e.n, LIMITS.nameChars),
		t: cleanText(e && e.t, LIMITS.textChars),
		d: Number(e && e.d) || Date.now()
	}));
	if (chain.some(e => !e.t)) return null;
	const json = enc.encode(JSON.stringify({ c: chain }));
	if (json.length > LIMITS.maxRawBytes) return null;
	const payload = PREFIX + toB64url(deflateSync(json, { level: 9 }));
	return payload.length > LIMITS.maxPayloadChars ? null : payload;
}

// Decode a fragment payload. Returns null for anything malformed or tampered
// with. Never throws: a broken bottle should show a friendly card, not a blank
// page. All text is returned as plain strings; the renderer must use
// textContent so a bottle can never inject markup.
export function decodeBottle(payload) {
	try {
		if (typeof payload !== 'string') return null;
		const raw = payload.trim();
		if (!raw.startsWith(PREFIX)) return null;
		const body = raw.slice(PREFIX.length);
		if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) return null;
		if (body.length > LIMITS.maxPayloadChars) return null;

		const bytes = inflateSync(fromB64url(body));
		if (!bytes || bytes.length > LIMITS.maxRawBytes) return null;
		const data = JSON.parse(dec.decode(bytes));
		if (!data || !Array.isArray(data.c) || !data.c.length) return null;
		if (data.c.length > LIMITS.maxHops) return null;

		const chain = data.c.map(e => {
			if (!e || typeof e !== 'object') return null;
			const text = cleanText(e.t, LIMITS.textChars);
			const name = cleanText(e.n, LIMITS.nameChars);
			if (!text) return null;
			const d = Number(e.d);
			return { n: name, t: text, d: Number.isFinite(d) && d > 0 ? d : Date.now() };
		});
		return chain.some(e => !e) ? null : chain;
	} catch (e) {
		return null;
	}
}

export function buildBottleLink(entries, base) {
	const payload = encodeBottle(entries);
	if (!payload) return null;
	const origin = String(base || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '');
	const path = typeof window !== 'undefined' ? window.location.pathname : '/';
	return origin + path + '#b=' + payload;
}

// Read a bottle straight from the current URL. Returns null when this is not a
// bottle link, so the normal room/tag/claim flow can carry on unchanged.
export function readBottleHash() {
	if (typeof window === 'undefined') return null;
	const hash = window.location.hash || '';
	if (!hash || hash.length < 4) return null;
	let params;
	try {
		params = new URLSearchParams(hash.slice(1));
	} catch (e) {
		return null;
	}
	const payload = params.get('b');
	return payload ? decodeBottle(payload) : null;
}

// True when this URL carries a bottle fragment, even a broken one. Used to stop
// the room flow from consuming and stripping the hash before we can explain it.
export function isBottleLink() {
	if (typeof window === 'undefined') return false;
	const hash = window.location.hash || '';
	if (!hash.startsWith('#b=')) return false;
	return hash.length > 3;
}

// ---- local keepsakes -------------------------------------------------------

const STORE_KEY = 'nfc_bottle_keepsakes';
const KEEP_MAX = 20;

export function saveKeepsake(entries) {
	if (typeof localStorage === 'undefined') return;
	try {
		const list = listKeepsakes();
		const key = JSON.stringify(entries);
		const out = [{ at: Date.now(), c: entries }];
		list.forEach(item => {
			if (JSON.stringify(item.c) !== key) out.push(item);
		});
		localStorage.setItem(STORE_KEY, JSON.stringify(out.slice(0, KEEP_MAX)));
	} catch (e) { /* private mode or full storage: keep the bottle in memory */ }
}

export function listKeepsakes() {
	try {
		const raw = localStorage.getItem(STORE_KEY);
		if (!raw) return [];
		const data = JSON.parse(raw);
		if (!data || !Array.isArray(data)) return [];
		return data.filter(x => x && Array.isArray(x.c) && x.c.length).slice(0, KEEP_MAX);
	} catch (e) {
		return [];
	}
}

export function clearKeepsakes() {
	try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
}

// ---- overlay UI ------------------------------------------------------------

const STYLE_ID = 'bottle-ui-style';
const OVERLAY_ID = 'bottle-overlay';

const CSS = `
.bottle-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;
  padding:16px;background:rgba(9,14,28,.55);backdrop-filter:blur(6px);font-family:inherit}
.bottle-card{width:100%;max-width:480px;max-height:90vh;overflow:auto;
  background:var(--panel-bg,var(--color-surface,#fff));
  -webkit-backdrop-filter:var(--panel-blur);backdrop-filter:var(--panel-blur);
  color:var(--color-label,var(--ink,#101828));border-radius:var(--radius-card,20px);padding:22px;
  box-shadow:var(--shadow-floating,0 24px 64px rgba(0,0,0,.28));
  border:1px solid var(--panel-border,var(--line,#e4e7ec))}
.bottle-card h2{margin:0 0 6px;font-size:20px}
.bottle-card p{margin:0 0 14px;font-size:13px;line-height:1.55;color:var(--ink-3,#667085)}
.bottle-hop{border-left:3px solid var(--accent,#4f46e5);padding:8px 0 8px 12px;margin:12px 0;
  background:var(--accent-soft,rgba(79,70,229,.07));border-radius:0 10px 10px 0}
.bottle-hop-name{font-size:12px;font-weight:600;margin-bottom:5px;color:var(--accent-ink,#3730a3)}
.bottle-hop-text{font-size:15px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.bottle-hop-time{font-size:11px;color:var(--ink-3,#667085);margin-top:6px}
.bottle-field{width:100%;box-sizing:border-box;border:1px solid var(--field-border,#dfe3ee);border-radius:var(--radius-control,10px);
  padding:10px 12px;font:inherit;font-size:14px;background:var(--field-bg,#f7f8fc);color:var(--color-label,var(--ink,#101828));margin-bottom:10px}
.bottle-field:focus{background:var(--field-focus,#fff);border-color:var(--color-accent,#4f46e5)}
.bottle-field:focus{outline:2px solid var(--accent,#4f46e5);outline-offset:1px}
textarea.bottle-field{min-height:120px;resize:vertical}
.bottle-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;justify-content:flex-end}
.bottle-btn{display:inline-flex;align-items:center;justify-content:center;
  border:1px solid var(--color-accent,#4f46e5);border-radius:var(--radius-control,10px);
  padding:10px 16px;font:inherit;font-size:14px;font-weight:500;cursor:pointer;
  background:var(--color-accent,#4f46e5);color:var(--color-on-accent,#fff)}
.bottle-btn.secondary{background:var(--color-surface,#fff);color:var(--color-label,#111827);
  border-color:var(--field-border,#dfe3ee)}
.bottle-btn:disabled{opacity:.5;cursor:not-allowed}
.bottle-btn:focus-visible,.bottle-inline-btn:focus-visible{outline:2px solid var(--color-accent,#4f46e5);outline-offset:2px}
.bottle-note{font-size:12px;color:var(--muted-label,#667085);line-height:1.5;margin-top:12px}
.bottle-count{font-size:11px;color:var(--muted-label,#667085);text-align:right;margin-top:-6px}
.bottle-close{float:right;border:0;background:none;color:var(--muted-label,#667085);font-size:22px;
  line-height:1;cursor:pointer;padding:0 4px}
.bottle-inline-btn{display:inline-flex;align-items:center;justify-content:center;
  border:1px solid var(--color-accent,#4f46e5);border-radius:var(--radius-control,10px);
  padding:9px 16px;font:inherit;font-size:13px;font-weight:500;cursor:pointer;
  background:var(--color-accent,#4f46e5);color:var(--color-on-accent,#fff);white-space:nowrap}
.bottle-inline-btn.secondary{background:var(--color-surface,#fff);color:var(--color-label,#111827);
  border-color:var(--field-border,#dfe3ee)}
`;

function injectStyle() {
	if (typeof document === 'undefined') return;
	if (document.getElementById(STYLE_ID)) return;
	const el = document.createElement('style');
	el.id = STYLE_ID;
	el.textContent = CSS;
	document.head.appendChild(el);
}

function makeEl(tag, cls, text) {
	const el = document.createElement(tag);
	if (cls) el.className = cls;
	if (text !== undefined) el.textContent = text;
	return el;
}

function closeOverlay() {
	const el = document.getElementById(OVERLAY_ID);
	if (el) el.remove();
}

function formatTime(ms) {
	try {
		return new Date(ms).toLocaleString();
	} catch (e) {
		return '';
	}
}

async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch (e) {
		try {
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.position = 'fixed';
			ta.style.opacity = '0';
			document.body.appendChild(ta);
			ta.select();
			const ok = document.execCommand('copy');
			ta.remove();
			return ok;
		} catch (err) {
			return false;
		}
	}
}

// Share a bottle link with as little friction as the device allows: the
// platform share sheet on a phone, copying on a desktop.
async function shareLink(url, button) {
	let shared = false;
	try {
		if (navigator.share) {
			await navigator.share({ title: t('bottle.title', 'Message in a bottle'), url });
			shared = true;
		}
	} catch (e) {
		// User cancelled the share sheet. Copying is still offered below.
	}
	if (!shared) {
		const ok = await copyText(url);
		if (button) button.textContent = t(ok ? 'bottle.copied' : 'bottle.copy_manual', ok ? 'Copied' : 'Copy this link manually');
	}
}

function renderChain(chain, host) {
	chain.forEach((hop, i) => {
		const row = makeEl('div', 'bottle-hop');
		const who = makeEl('div', 'bottle-hop-name',
			(hop.n || t('bottle.anonymous', 'Anonymous')) + (i ? ' · ' + t('bottle.hop', 'hop {n}').replace('{n}', i) : ''));
		row.appendChild(who);
		row.appendChild(makeEl('div', 'bottle-hop-text', hop.t));
		const when = makeEl('div', 'bottle-hop-time', formatTime(hop.d));
		row.appendChild(when);
		host.appendChild(row);
	});
}

function showCard(build) {
	injectStyle();
	closeOverlay();
	const overlay = makeEl('div', 'bottle-overlay');
	overlay.id = OVERLAY_ID;
	overlay.setAttribute('id', OVERLAY_ID);
	const card = makeEl('div', 'bottle-card');
	overlay.appendChild(card);
	overlay.addEventListener('click', e => { if (e.target === overlay) closeOverlay(); });
	document.body.appendChild(overlay);
	build(card, closeOverlay);
	return card;
}

// Show a picked-up bottle. Keeps the fragment intact so the visitor can copy
// the exact link that brought them here.
export function openBottle(chain) {
	if (!Array.isArray(chain) || !chain.length) {
		openBrokenBottle();
		return;
	}
	saveKeepsake(chain);
	showCard((card, close) => {
		const x = makeEl('button', 'bottle-close', '\u00d7');
		x.setAttribute('aria-label', t('bottle.close', 'Close'));
		x.onclick = close;
		card.appendChild(x);
		card.appendChild(makeEl('h2', '', t('bottle.title', 'Message in a bottle')));
		card.appendChild(makeEl('p', '', t('bottle.found', 'Someone threw this into the sea. Add a line and pass it on, or write your own.')));

		const list = makeEl('div');
		renderChain(chain, list);
		card.appendChild(list);

		const note = makeEl('div', 'bottle-note', t('bottle.public_note', 'Bottles are public: the text is inside the link, so anyone who has the link can read it. Never put secrets in one.'));
		card.appendChild(note);

		const actions = makeEl('div', 'bottle-actions');
		const again = makeEl('button', 'bottle-btn', t('bottle.pass_on', 'Add a line and throw it back'));
		again.onclick = () => openComposer(chain);
		const own = makeEl('button', 'bottle-btn secondary', t('bottle.write_own', 'Write my own'));
		own.onclick = () => openComposer(null);
		actions.appendChild(again);
		actions.appendChild(own);
		card.appendChild(actions);
	});
}

export function openBrokenBottle() {
	showCard((card, close) => {
		const x = makeEl('button', 'bottle-close', '\u00d7');
		x.setAttribute('aria-label', t('bottle.close', 'Close'));
		x.onclick = close;
		card.appendChild(x);
		card.appendChild(makeEl('h2', '', t('bottle.title', 'Message in a bottle')));
		card.appendChild(makeEl('p', '', t('bottle.broken', 'This bottle could not be opened. The link may be truncated — ask for it again.')));
		const own = makeEl('button', 'bottle-btn', t('bottle.write_own', 'Write my own'));
		own.onclick = () => openComposer(null);
		card.appendChild(own);
	});
}

// Compose screen, also used when passing a bottle on. `chain` is the existing
// hops when replaying, null when writing a fresh bottle.
export function openComposer(chain) {
	const existing = Array.isArray(chain) ? chain.slice() : null;
	showCard((card, close) => {
		const x = makeEl('button', 'bottle-close', '\u00d7');
		x.setAttribute('aria-label', t('bottle.close', 'Close'));
		x.onclick = close;
		card.appendChild(x);
		card.appendChild(makeEl('h2', '', existing ? t('bottle.pass_on', 'Add a line and throw it back') : t('bottle.write', 'Write a bottle')));
		card.appendChild(makeEl('p', '', existing
			? t('bottle.pass_desc', 'Your line is added after the ones already in the bottle.')
			: t('bottle.write_desc', 'Write something for a stranger, then throw the link into a group or a forum.')));

		const name = makeEl('input', 'bottle-field');
		name.type = 'text';
		name.maxLength = LIMITS.nameChars;
		name.placeholder = t('bottle.name_placeholder', 'Your name (optional)');
		name.value = '';
		card.appendChild(name);

		const text = makeEl('textarea', 'bottle-field');
		text.maxLength = LIMITS.textChars;
		text.placeholder = t('bottle.text_placeholder', 'What would you like to say?');
		card.appendChild(text);

		const count = makeEl('div', 'bottle-count',
			'0 / ' + LIMITS.textChars);
		card.appendChild(count);
		text.addEventListener('input', () => {
			count.textContent = text.value.length + ' / ' + LIMITS.textChars;
		});

		const note = makeEl('div', 'bottle-note', t('bottle.public_note', 'Bottles are public: the text is inside the link, so anyone who has the link can read it. Never put secrets in one.'));
		card.appendChild(note);

		const actions = makeEl('div', 'bottle-actions');
		const send = makeEl('button', 'bottle-btn', t('bottle.throw', 'Throw into the sea'));
		const cancel = makeEl('button', 'bottle-btn secondary', t('bottle.cancel', 'Cancel'));
		cancel.onclick = close;
		actions.appendChild(send);
		actions.appendChild(cancel);
		card.appendChild(actions);

		send.onclick = async () => {
			const body = text.value.trim();
			if (!body) {
				text.focus();
				return;
			}
			const hop = { n: name.value.trim().slice(0, LIMITS.nameChars), t: body, d: Date.now() };
			const next = existing ? existing.concat([hop]) : [hop];
			const url = buildBottleLink(next);
			if (!url) {
				send.textContent = t('bottle.too_long', 'Too long — shorten your message.');
				return;
			}
			saveKeepsake(next);
			close();
			showThrown(url, next);
		};
		setTimeout(() => text.focus(), 30);
	});
}

function showThrown(url, chain) {
	showCard((card, close) => {
		const x = makeEl('button', 'bottle-close', '\u00d7');
		x.setAttribute('aria-label', t('bottle.close', 'Close'));
		x.onclick = close;
		card.appendChild(x);
		card.appendChild(makeEl('h2', '', t('bottle.thrown', 'Your bottle is in the sea')));
		card.appendChild(makeEl('p', '', t('bottle.thrown_desc', 'Send this link to a group, a forum, or anyone you like. Whoever opens it picks the bottle up.')));

		const link = makeEl('div', 'bottle-field');
		link.style.overflowWrap = 'anywhere';
		link.style.maxHeight = '90px';
		link.style.overflow = 'auto';
		link.textContent = url;
		card.appendChild(link);

		const actions = makeEl('div', 'bottle-actions');
		const share = makeEl('button', 'bottle-btn', t('bottle.share', 'Share the link'));
		share.onclick = () => shareLink(url, share);
		const copy = makeEl('button', 'bottle-btn secondary', t('bottle.copy', 'Copy'));
		copy.onclick = async () => {
			const ok = await copyText(url);
			copy.textContent = t(ok ? 'bottle.copied' : 'bottle.copy_manual', ok ? 'Copied' : 'Copy this link manually');
		};
		actions.appendChild(share);
		actions.appendChild(copy);
		card.appendChild(actions);

		card.appendChild(makeEl('div', 'bottle-note',
			t('bottle.bytes', 'Link length: {n} characters.').replace('{n}', url.length)));
		const list = makeEl('div');
		renderChain(chain, list);
		card.appendChild(list);
	});
}

// ---- startup and settings entry -------------------------------------------

// Call this before the room/tag/claim handler. Returns true when a bottle was
// present, so the caller can leave the fragment alone.
export function initBottle() {
	if (!isBottleLink()) return false;
	const chain = readBottleHash();
	if (chain) openBottle(chain);
	else openBrokenBottle();
	return true;
}

export function bottleSectionHtml() {
	return `<div class="settings-section">
		<div class="settings-section-title">${t('bottle.title', 'Message in a bottle')}</div>
		<div class="settings-item">
			<div class="settings-item-label">
				<div>${t('bottle.section_title', 'Throw a bottle into the sea')}</div>
				<div class="settings-item-desc">${t('bottle.section_desc', 'Write a note, get a link, and share it in a group. Anyone who opens it on any copy of this app can read it and pass it on. No account, no server, nothing stored.')}</div>
			</div>
			<button type="button" class="bottle-inline-btn" id="bottle-compose">${t('bottle.write', 'Write a bottle')}</button>
		</div>
		<div class="settings-item" id="bottle-keepsakes-row">
			<div class="settings-item-label">
				<div>${t('bottle.keepsakes', 'Bottles I picked up')}</div>
				<div class="settings-item-desc">${t('bottle.keepsakes_desc', 'Saved on this device only.')}</div>
			</div>
			<button type="button" class="bottle-inline-btn secondary" id="bottle-keepsakes-clear">${t('bottle.clear', 'Clear')}</button>
		</div>
		<div id="bottle-keepsakes-list"></div>
	</div>`;
}

export function bindBottleSection(root) {
	if (!root) return;
	injectStyle();
	const compose = root.querySelector('#bottle-compose');
	if (compose) compose.onclick = () => openComposer(null);

	const list = root.querySelector('#bottle-keepsakes-list');
	const refresh = () => {
		if (!list) return;
		const items = listKeepsakes();
		list.textContent = '';
		if (!items.length) {
			list.appendChild(makeEl('div', 'bottle-note', t('bottle.no_keepsakes', 'None yet. Open a bottle link to keep one.')));
			return;
		}
		items.forEach(item => {
			const row = makeEl('div', 'bottle-hop');
			const first = item.c[0];
			row.appendChild(makeEl('div', 'bottle-hop-name',
				(first.n || t('bottle.anonymous', 'Anonymous')) + ' \u00b7 ' + formatTime(item.at)));
			row.appendChild(makeEl('div', 'bottle-hop-text', first.t));
			row.appendChild(makeEl('div', 'bottle-hop-time',
				t('bottle.hops_count', '{n} hop(s)').replace('{n}', item.c.length)));
			row.onclick = () => openBottle(item.c);
			row.style.cursor = 'pointer';
			list.appendChild(row);
		});
	};
	const clear = root.querySelector('#bottle-keepsakes-clear');
	if (clear) clear.onclick = () => {
		clearKeepsakes();
		refresh();
	};
	refresh();
}
