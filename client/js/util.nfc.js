// NFC tap links, tag writing, QR codes and Web NFC.
//
// Two link shapes are supported:
//
//   Stable tag link (recommended, written once and never changed):
//     https://your-node/#t=<TAG_ID>&k=<TAG_KEY>
//   The room name and password are derived per day from the tag key, so the
//   room rotates without anyone touching the tag again.
//
//   Classic room link (legacy, kept working):
//     https://your-node/#room=520&pwd=1314&name=Alex
//
// Everything after "#" stays in the browser and is never sent to the server.

import { t } from './util.i18n.js';
import { showConfirm } from './util.dialog.js';
import { isValidOwnerSecret, saveOwnerSecret, getOwnerSecret } from './util.roomkeys.js';
import { getMasterSeed } from './util.seed.js';
import { ensureOwnerFlowGroup } from './util.flow.js';
import { readOwnerLink, buildOwnerLink, promptSeedIfMissing } from './util.restore.js';
import {
	parseTagHash, buildTagLink, fetchTagInfo, localDayIndex,
	newTagId, newTagKey, isValidTagId, isValidTagKey, deriveTagRoom, deriveTagKey,
	cacheFlowContext
} from './util.tags.js';

const MAX_FIELD = 15;        // must match the login form maxlength
const NTAG213_BYTES = 144;   // user memory of NTAG213
const NTAG215_BYTES = 504;   // user memory of NTAG215

// NFC Forum URI well-known record prefix identifiers (subset we may emit).
const URI_PREFIXES = [
	[0x01, 'http://www.'],
	[0x02, 'https://www.'],
	[0x03, 'http://'],
	[0x04, 'https://'],
	[0x05, 'tel:'],
	[0x06, 'mailto:']
];

let stylesInjected = false;
let deniedListenerBound = false;

export function injectStyles() {
	if (stylesInjected) return;
	stylesInjected = true;
	const style = document.createElement('style');
	style.id = 'nfc-styles';
	style.textContent = `
		.nfc-copy-btn {
			display: inline-flex; align-items: center; justify-content: center;
			background: var(--color-surface, #fff); color: var(--color-label, #111827);
			border: 1px solid var(--field-border, #dfe3ee); border-radius: var(--radius-control, 11px);
			padding: 9px 16px; font-size: 13px; font-weight: 500; cursor: pointer;
			font-family: inherit; transition: background-color .18s ease, border-color .18s ease;
		}
		.nfc-copy-btn:hover { background: var(--color-fill, #f2f4f8); }
		.nfc-copy-btn:focus-visible { outline: 2px solid var(--color-accent, #4f46e5); outline-offset: 2px; }
		.nfc-copy-btn:disabled { opacity: .45; cursor: default; }
		/* One filled primary per section, secondary as neutral outline,
		   destructive actions distinct. Buttons align to a shared row. */
		.ui-btn-primary {
			background: var(--color-accent, #4f46e5) !important;
			color: var(--color-on-accent, #fff) !important; border-color: var(--color-accent, #4f46e5) !important;
		}
		.ui-btn-primary:hover { background: var(--color-accent-hover, #4338ca) !important; }
		.ui-btn-row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 14px; }
		.ui-btn-row .nfc-copy-btn { flex: 0 0 auto; }
		.nfc-preview {
			margin-top: 10px; padding: 10px 12px; border-radius: var(--radius-control, 11px);
			background: var(--field-bg, #f7f8fc); color: var(--color-label, #111827);
			border: 1px solid var(--field-border, #dfe3ee);
			font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
			font-size: 12px; line-height: 1.5; word-break: normal; overflow-wrap: anywhere;
		}
		.nfc-preview b { font-family: inherit; }
		.nfc-warn { color: #b3261e; }
		.nfc-banner {
			position: fixed; top: calc(76px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%);
			z-index: 99999; background: var(--sys-banner, #1c1c1e); color: #fff;
			padding: 10px 18px; border-radius: 999px; font-size: 13px;
			box-shadow: var(--shadow-floating, 0 24px 64px -20px rgba(16,24,40,.32));
			animation: nfcIn .22s ease-out;
		}
		@keyframes nfcIn { from { opacity: 0; transform: translateX(-50%) translateY(-6px); } }
		.nfc-qr {
			margin-top: 10px; display: flex; justify-content: center;
			background: var(--field-focus, #fff); padding: 12px;
			border: 1px solid var(--field-border, #dfe3ee);
			border-radius: var(--radius-control, 11px);
		}
		/* The author rule above wins over the UA [hidden] rule. Without this,
		   "Hide QR code" updates the attribute but the code stays visible. */
		.nfc-qr[hidden] { display: none; }
		.nfc-qr canvas, .nfc-qr svg { max-width: 220px; height: auto; }
		.nfc-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
		/* Descriptions are sentences: wrap at word boundaries only. Breaking
		   anywhere on a narrow column was stacking them into a vertical strip. */
		.settings-item-desc, .settings-item-description {
			overflow-wrap: break-word; word-break: normal;
			font-size: 12.5px; line-height: 1.55;
			color: var(--muted-label, var(--color-label-secondary, #667085));
			margin-top: 5px;
		}
		/* Admin forms: label above, full-width control below. A single-column
		   grid keeps inputs wide instead of squeezing them into a side column. */
		.admin-form-row {
			display: grid; grid-template-columns: minmax(0, 1fr);
			gap: 6px; align-items: start; margin-bottom: 16px;
		}
		.admin-form-row > label, .admin-form-row > .admin-form-label {
			font-size: 12.5px; font-weight: 600;
			color: var(--color-label, #111827); padding-top: 0;
		}
		.admin-form-row input, .admin-form-row textarea, .admin-form-row select {
			min-width: 0; width: 100%; box-sizing: border-box;
			padding: 9px 10px; border-radius: var(--radius-control, 11px);
			border: 1px solid var(--field-border, #dfe3ee);
			background: var(--field-bg, #f7f8fc); color: var(--color-label, #111827);
			font-size: 13px; font-family: inherit;
		}
		.admin-form-row input:focus, .admin-form-row textarea:focus, .admin-form-row select:focus {
			outline: none; background: var(--field-focus, #fff);
			border-color: var(--color-accent, #4f46e5);
			box-shadow: 0 0 0 3px var(--color-accent-soft, #eef2ff);
		}
		.admin-form-row textarea { min-height: 88px; resize: vertical; }
		.admin-form-row input[type="checkbox"] { width: auto; }
		.admin-form-full { grid-column: 1 / -1; }
		/* Claim / trust panels reuse .app-dialog but stack vertically. */
		.app-dialog > input, .app-dialog > .claim-token-input {
			width: 100%; box-sizing: border-box; margin: 16px 0 0;
			padding: 11px 12px; border: 1px solid var(--field-border, #dfe3ee);
			border-radius: var(--radius-control, 11px);
			background: var(--field-bg, #f7f8fc); color: var(--color-label, #111827);
			font: inherit; font-size: 14px;
		}
		.app-dialog > .claim-token-input:focus {
			outline: none; background: var(--field-focus, #fff);
			border-color: var(--color-accent, #4f46e5);
			box-shadow: 0 0 0 3px var(--color-accent-soft, #eef2ff);
		}
		.app-dialog > button.app-dialog-btn { display: block; width: 100%; margin-top: 12px; }
	`;
	document.head.appendChild(style);
}

// Parse a classic #room=... link.
export function parseNfcHash(rawHash) {
	const hash = rawHash === undefined ? window.location.hash : rawHash;
	if (!hash || hash.length < 2) return null;
	let params;
	try {
		params = new URLSearchParams(hash.slice(1));
	} catch (e) {
		return null;
	}
	const room = (params.get('room') || '').trim();
	if (!room) return null;
	const pwd = (params.get('pwd') || '').trim();
	let name = (params.get('name') || '').trim();
	const ownerRaw = (params.get('owner') || '').trim();
	const ownerSecret = isValidOwnerSecret(ownerRaw) ? ownerRaw : null;
	if (!name) {
		name = 'Guest_' + Math.random().toString(36).slice(2, 6).toUpperCase();
	}
	return { room, pwd, name, ownerSecret };
}

// Strip the fragment as soon as it is read, so the tag key never sits in the
// address bar, in a screenshot, or in the browser's history entry.
export function stripHash() {
	if (!window.location.hash) return;
	try {
		window.history.replaceState(null, '', window.location.pathname + window.location.search);
	} catch (e) {
		// some browsers refuse replaceState on file:// — harmless
	}
}

// Classic link builder, kept for rooms that are not tag-derived.
export function buildNfcLink(room, pwd, base) {
	const origin = (base || window.location.origin).replace(/\/+$/, '');
	let url = `${origin}/#room=${encodeURIComponent(room || '')}`;
	if (pwd) url += `&pwd=${encodeURIComponent(pwd)}`;
	return url;
}

// Exact on-tag size of a single NDEF URI record, including TLV framing.
export function nfcTagBytes(url) {
	let prefixCode = 0;
	let rest = url || '';
	for (const [code, prefix] of URI_PREFIXES) {
		if (rest.startsWith(prefix)) {
			prefixCode = code;
			rest = rest.slice(prefix.length);
			break;
		}
	}
	const restBytes = new TextEncoder().encode(rest).length;
	const payloadLen = 1 + restBytes;
	const ndefLen = 4 + payloadLen;
	const tagBytes = ndefLen + 3;
	return { prefixCode, restBytes, ndefLen, tagBytes };
}

export function nfcLinkBudget(url) {
	const { tagBytes } = nfcTagBytes(url);
	return {
		chars: (url || '').length,
		bytes: tagBytes,
		tagBytes,
		fitsNtag213: tagBytes <= NTAG213_BYTES,
		fitsNtag215: tagBytes <= NTAG215_BYTES
	};
}

export function showBanner(text) {
	injectStyles();
	document.querySelectorAll('.nfc-banner').forEach((el) => el.remove());
	const el = document.createElement('div');
	el.className = 'nfc-banner';
	el.textContent = text;
	document.body.appendChild(el);
	setTimeout(() => el.remove(), 6500);
	return el;
}

function fillField(id, value) {
	const el = document.getElementById(id);
	if (!el) return;
	el.value = value;
	el.readOnly = true;
	el.style.background = 'var(--sys-field-hover, #f5f5f5)';
	el.style.color = '';
}

export function bindDeniedBanner() {
	if (deniedListenerBound) return;
	deniedListenerBound = true;
	window.addEventListener('nodecrypt:room-denied', (e) => {
		showBanner((e && e.detail && e.detail.text) || t('system.room_denied', 'This node does not allow that room. Check the room name on your tag.'));
	});
	window.addEventListener('nodecrypt:key-mismatch', (e) => {
		showBanner(t('system.key_changed_short', 'The node security key changed, so the connection was refused.'));
		offerTrustNewKey((e && e.detail) || {});
	});
}

// A reinstalled node has a new key. Pinning protected the visitor, but a
// visitor who knows the owner must have a way out of the lock. The admin panel
// already has a retrust button; this prompt is the in-the-moment path for
// anyone who is not sitting in Settings when the connection is refused.
const SERVER_KEY_STORAGE = 'nodecrypt_server_key_fp';

export function offerTrustNewKey(info) {
	const got = info && typeof info.got === 'string' ? info.got : '';
	if (!/^[0-9a-f]{64}$/.test(got)) return;
	const fp = t('trust.fp', 'New key fingerprint: {fp}').replace('{fp}', got.slice(0, 32) + '…');
	const message = t('system.key_changed', 'This node is presenting a different security key than before. The connection was refused to protect you. If you are the owner and just redeployed, open Settings → Node administration → Trust this node again on this device.') + '\n\n' + fp;
	showConfirm(message, {
		title: t('trust.title', 'Trust this node again?'),
		confirmText: t('trust.btn', 'Trust the new key'),
		cancelText: t('trust.cancel', 'Not now')
	}).then((accepted) => {
		if (!accepted) return;
		try { localStorage.setItem(SERVER_KEY_STORAGE, got); } catch (err) { /* private mode */ }
		showBanner(t('trust.done', 'New key accepted. Please try again.'));
	});
}

// ---- Entry point ------------------------------------------------------------

// Read whatever link the page was opened with and join the right room.
// Returns true when a link was present and a join was attempted.
// Set the moment a link fragment is recognised. maybePromptClaim() runs right
// after applyNfcHash() in the same tick, and applyNfcHash() strips the fragment
// first, so without this flag a claim link raced its own /api/status request and
// could flash the "Claim this node" prompt over a claim that was succeeding.
let entryHandled = false;
export function isEntryHandled() { return entryHandled; }
// True while a #claim= token is being redeemed (the POST is in flight). The
// claim prompt must stay shut for that whole window, including when a stale
// /api/status answer (claimed=false) arrives after the claim already started.
let claimInProgress = false;
export function isClaimInProgress() { return claimInProgress; }
export function __resetEntryHandledForTests() { entryHandled = false; }

export async function applyNfcHash() {
	injectStyles();
	if (window.location.hash && window.location.hash.length > 1) entryHandled = true;

	// A claim token in the fragment means "I am the person who just deployed
	// this node". It is consumed here and never stored in the URL.
	const claim = readClaimToken();
	if (claim) {
		stripHash();
		claimInProgress = true;
		try {
			return await applyClaimToken(claim);
		} finally {
			claimInProgress = false;
		}
	}

	// Owner link: administration only. The master seed is not in it.
	const ownerLink = readOwnerLink();
	if (ownerLink) {
		stripHash();
		saveOwnerSecret(ownerLink);
		showBanner(t('restore.owner_link_added', 'Owner access added to this device.'));
		promptSeedIfMissing();
		return true;
	}

	// Stable tag link: the preferred shape.
	const tagData = parseTagHash();
	if (tagData) {
		// Bottles poll seconds later, long after the fragment is gone. Cache
		// the tag id and the in-fragment group key now, before stripHash().
		cacheFlowContext(tagData);
		stripHash();
		return joinFromTag(tagData);
	}

	// Classic room link.
	const data = parseNfcHash();
	if (!data) return false;
	stripHash();

	if (data.room.length > MAX_FIELD || data.pwd.length > MAX_FIELD) {
		showBanner(t('nfc.link_invalid', 'This tag link is not valid: room name and password can have at most {n} characters.').replace('{n}', MAX_FIELD));
		return false;
	}

	const room = data.room;
	const pwd = data.pwd;
	const name = data.name.slice(0, MAX_FIELD);

	bindDeniedBanner();
	fillField('userName', name);
	fillField('roomName', room);
	fillField('password', pwd);

	const loginContainer = document.getElementById('login-container');
	if (loginContainer) loginContainer.style.display = 'none';
	const banner = showBanner(t('nfc.joining', 'Tapped — joining #{room} …').replace('{room}', room));

	if (typeof window.joinRoom !== 'function') {
		if (banner) banner.textContent = t('nfc.cannot_join', 'This build cannot join rooms.');
		return false;
	}

	let settled = false;
	window.joinRoom(name, room, pwd, null, (ok) => {
		settled = true;
		if (!ok) {
			if (banner) banner.textContent = t('nfc.join_failed', 'Could not join — check the link on your tag.');
			if (loginContainer) loginContainer.style.display = '';
		} else if (banner) {
			banner.textContent = t('nfc.connected', 'Connected to #{room}').replace('{room}', room);
		}
	}, data.ownerSecret, true);

	setTimeout(() => {
		if (!settled) {
			if (banner) banner.textContent = t('nfc.no_response', 'No response — check your connection.');
			if (loginContainer) loginContainer.style.display = '';
		}
	}, 8000);

	return true;
}

// Join a tag-derived room. The server supplies the day index so every phone
// agrees on which room is "today" even with a skewed clock.
async function joinFromTag(tagData) {
	bindDeniedBanner();

	const loginContainer = document.getElementById('login-container');
	if (loginContainer) loginContainer.style.display = 'none';
	const banner = showBanner(t('nfc.joining_tag', 'Tapped — opening today’s room …'));

	const info = await fetchTagInfo(tagData.tagId);
	if (!info.ok) {
		if (banner) {
			banner.textContent = info.status === 404
				? t('system.tag_unknown', 'This tag is not registered on this node.')
				: t('nfc.no_response', 'No response — check your connection.');
		}
		if (loginContainer) loginContainer.style.display = '';
		return false;
	}

	const tag = info.tag;
	const dayIndex = tag.mode === 'fixed' ? null : tag.dayIndex;

	// A reset link increments the tag version. A sticker printed before the
	// reset carries the old &v= and must stop working.
	const currentVersion = Number(tag.version) || 1;
	if (currentVersion !== (tagData.version || 1)) {
		if (banner) banner.textContent = t('system.tag_link_reset',
			'This sticker was reset by the owner. Ask for a new sticker.');
		if (loginContainer) loginContainer.style.display = '';
		return false;
	}

	if (tag.hoursOpen === false) {
		if (banner) banner.textContent = t('system.tag_closed_hours',
			'This table is outside opening hours. Please come back during business hours.');
		if (loginContainer) loginContainer.style.display = '';
		return false;
	}

	if (typeof window.joinTagRoom !== 'function') {
		if (banner) banner.textContent = t('nfc.cannot_join', 'This build cannot join rooms.');
		if (loginContainer) loginContainer.style.display = '';
		return false;
	}

	let settled = false;
	const ok = await window.joinTagRoom(tagData.name, tagData.tagId, tagData.tagKey, dayIndex, (result) => {
		settled = true;
		if (!result) {
			if (banner) banner.textContent = t('nfc.join_failed', 'Could not join — check the link on your tag.');
			if (loginContainer) loginContainer.style.display = '';
		} else if (banner) {
			banner.textContent = t('nfc.connected_tag', 'Connected');
		}
	}, tagData.ownerSecret, tag.version || 1);

	if (!ok && !settled) {
		if (banner) banner.textContent = t('nfc.join_failed', 'Could not join — check the link on your tag.');
		if (loginContainer) loginContainer.style.display = '';
	}

	setTimeout(() => {
		if (!settled) {
			if (banner) banner.textContent = t('nfc.no_response', 'No response — check your connection.');
			if (loginContainer) loginContainer.style.display = '';
		}
	}, 8000);

	return true;
}

// ---- Claim token ------------------------------------------------------------

// The Deploy-button path never runs deploy.cmd, so no claim link is printed.
// Show a one-field panel on an unclaimed node instead of silently locking the
// buyer out. It is only shown when the page has no room/tag fragment, so real
// visitors tapping a tag never see it.
export async function maybePromptClaim() {
	if (entryHandled || claimInProgress || window.location.hash) return;
	let data;
	try {
		const res = await fetch('/api/status', { cache: 'no-store' });
		data = await res.json();
	} catch (e) {
		return;
	}
	// The status answer can resolve after a claim started: re-check.
	if (claimInProgress) return;
	if (!data || document.getElementById('claim-panel')) return;
	if (data.claimed === true) {
		try {
			if (isValidOwnerSecret(getOwnerSecret()) && localStorage.getItem('nfc_wizard_dismissed') !== '1') {
				showPostClaimWizard();
			}
		} catch (e) {}
		return;
	}
	if (data.claimed !== false || data.claimMode === 'open') return;

	const overlay = document.createElement('div');
	overlay.id = 'claim-panel';
	overlay.className = 'app-dialog-overlay';
	overlay.style.zIndex = '2147482999';
	const panel = document.createElement('div');
	panel.className = 'app-dialog';
	panel.setAttribute('role', 'dialog');
	panel.setAttribute('aria-modal', 'true');
	panel.setAttribute('aria-labelledby', 'claim-panel-title');
	panel.style.cssText = 'width:min(420px,calc(100vw - 32px));box-sizing:border-box;background:var(--color-surface,#ffffff);padding:20px;border-radius:16px;';
	const head = document.createElement('div');
	head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;';
	const title = document.createElement('h2');
	title.id = 'claim-panel-title';
	title.textContent = t('claim.panel_title', 'Claim this node');
	title.style.cssText = 'margin:0;font-size:18px;letter-spacing:-.02em';
	const closeBtn = document.createElement('button');
	closeBtn.type = 'button';
	closeBtn.textContent = '×';
	closeBtn.setAttribute('aria-label', t('action.close', 'Close'));
	closeBtn.style.cssText = 'border:0;background:transparent;font-size:22px;line-height:1;cursor:pointer;color:inherit;opacity:.65;padding:2px 6px';
	const lastFocused = document.activeElement;
	const closeOverlay = () => {
		overlay.remove();
		document.removeEventListener('keydown', onKey);
		if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
	};
	const onKey = (e) => {
		if (e.key === 'Escape') { closeOverlay(); return; }
		if (e.key === 'Tab') {
			const focusables = [closeBtn, input, button];
			const idx = focusables.indexOf(document.activeElement);
			if (idx === -1) { e.preventDefault(); input.focus(); return; }
			e.preventDefault();
			const next = e.shiftKey ? (idx - 1 + focusables.length) % focusables.length : (idx + 1) % focusables.length;
			focusables[next].focus();
		}
	};
	closeBtn.onclick = closeOverlay;
	overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOverlay(); });
	document.addEventListener('keydown', onKey);
	head.append(title, closeBtn);
	const desc = document.createElement('p');
	desc.className = 'app-dialog-message';
	desc.textContent = t('claim.panel_desc', 'Paste the claim token printed by deploy.cmd, or the CLAIM_TOKEN you set in Cloudflare.');
	const input = document.createElement('input');
	input.type = 'text';
	input.className = 'claim-token-input';
	input.placeholder = t('claim.panel_input', 'Claim token');
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'app-dialog-btn app-dialog-btn-primary';
	button.textContent = t('claim.panel_button', 'Claim node');
	button.onclick = () => {
		const token = input.value.trim();
		if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) {
			button.textContent = t('nfc.link_invalid', 'This claim token is not valid.');
			return;
		}
		window.location.hash = '#claim=' + encodeURIComponent(token);
		window.location.reload();
	};
	const hint = document.createElement('p');
	hint.className = 'app-dialog-message';
	hint.style.cssText = 'margin-top:12px;font-size:12px';
	hint.textContent = t('claim.panel_hint', 'Nobody else can claim this node until you do.');
	panel.append(head, desc, input, button, hint);
	overlay.appendChild(panel);
	document.body.appendChild(overlay);
	overlay.classList.add('show');
	if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => overlay.classList.add('show'));
	input.focus();
}


function showPostClaimWizard() {
	if (typeof document === 'undefined' || document.getElementById('claim-panel')) return;
	const form = document.getElementById('login-form');
	if (!form || !form.parentNode) return;
	injectStyles();
	const panel = document.createElement('div');
	panel.id = 'claim-panel';
	panel.className = 'app-dialog';
	panel.style.cssText = 'margin:14px auto 16px;padding:16px;text-align:left;width:100%;box-sizing:border-box;';
	const head = document.createElement('div');
	head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px';
	const title = document.createElement('h2');
	title.textContent = t('claim.open_admin', 'Set up your node & NFC tags');
	title.style.cssText = 'margin:0;font-size:16px;letter-spacing:-.01em';
	const closeBtn = document.createElement('button');
	closeBtn.type = 'button';
	closeBtn.textContent = '×';
	closeBtn.setAttribute('aria-label', t('action.close', 'Close'));
	closeBtn.style.cssText = 'border:0;background:transparent;font-size:20px;line-height:1;cursor:pointer;color:inherit;opacity:.6;padding:2px 6px';
	closeBtn.onclick = () => {
		try { localStorage.setItem('nfc_wizard_dismissed', '1'); } catch (e) {}
		panel.remove();
	};
	head.append(title, closeBtn);
	const desc = document.createElement('p');
	desc.className = 'settings-item-desc';
	desc.style.margin = '0 0 12px';
	desc.textContent = t('claim.wizard_hint', 'Customize your brand, download your owner backup, and create your first NFC tag — no room required.');
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = 'nfc-copy-btn ui-btn-primary';
	btn.style.width = '100%';
	btn.textContent = t('claim.open_admin', 'Set up your node & NFC tags');
	btn.onclick = () => {
		if (typeof window.__ncOpenAdminSettings === 'function') {
			window.__ncOpenAdminSettings();
		}
	};
	panel.append(head, desc, btn);
	form.parentNode.insertBefore(panel, form);
}

function readClaimToken() {
	const hash = window.location.hash;
	if (!hash || hash.length < 2) return null;
	try {
		const params = new URLSearchParams(hash.slice(1));
		const v = (params.get('claim') || '').trim();
		return /^[A-Za-z0-9_-]{20,64}$/.test(v) ? v : null;
	} catch (e) {
		return null;
	}
}

// The deploy script prints a one-time claim link. Opening it turns this browser
// into the node owner, which closes the window where a stranger could claim a
// freshly deployed node first.
async function applyClaimToken(token) {
	const banner = showBanner(t('claim.working', 'Claiming this node …'));
	try {
		const res = await fetch('/api/claim', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ token })
		});
		const data = await res.json().catch(() => null);
		if (!res.ok || !data || !isValidOwnerSecret(data.ownerSecret)) {
			throw new Error((data && data.error) || 'claim_failed');
		}
		// The server redeems the token and returns a fresh random owner secret.
		// The token itself is never used as a credential again.
		saveOwnerSecret(data.ownerSecret);
		if (banner) banner.textContent = t('claim.done', 'This node is now yours. Set up your brand, backup, and NFC tags below.');
		showPostClaimWizard();
		window.dispatchEvent(new CustomEvent('nodecrypt:claimed', { detail: { ok: true } }));
		return true;
	} catch (e) {
		const code = String(e && e.message || '');
		const text = code === 'already_claimed'
			? t('claim.already', 'This node is already claimed.')
			: code === 'claim_token_used'
				? t('claim.used', 'This claim token has already been used.')
				: code === 'bad_claim_token'
					? t('claim.bad_token', 'Incorrect claim token.')
					: code === 'claim_token_required'
						? t('claim.no_token', 'This node has no claim token configured.')
						: code === 'claim_token_weak'
							? t('claim.panel_weak', 'The CLAIM_TOKEN set on this node is too short or too simple, so it cannot be used. In the Cloudflare dashboard change it to at least 20 random letters and digits, then reload this page.')
							: code === 'too_many_attempts'
								? t('claim.too_many', 'Too many wrong attempts. Wait ten minutes and try again.')
								: t('claim.failed', 'Could not claim this node.');
		if (banner) banner.textContent = text;
		return false;
	}
}

// ---- QR code ----------------------------------------------------------------

// A compact QR encoder is bundled separately (util.qr.js) so this file stays
// readable. If it is unavailable the button is simply not shown.
export async function renderQr(container, text) {
	try {
		const mod = await import('./util.qr.js');
		if (!mod || typeof mod.renderQrTo !== 'function') return false;
		container.textContent = '';
		const canvas = mod.renderQrTo(text, { size: 220 });
		container.appendChild(canvas);
		return true;
	} catch (e) {
		return false;
	}
}

// ---- Web NFC writing --------------------------------------------------------

// Chrome on Android can write an NDEF URI record directly, which removes the
// "install NFC Tools first" step for most buyers. Everything else falls back to
// copying the link.
// Web NFC is Android Chrome only, and requires a secure context in a top-level
// browsing context. Checking only for NDEFReader produced false positives in
// WeChat's X5 webview, iOS and desktop browsers — the button then failed with a
// misleading "not supported" message after the tap.
export function webNfcSupported() {
	if (typeof window === 'undefined' || !('NDEFReader' in window)) return false;
	if (window.isSecureContext === false) return false;
	try {
		if (window.self !== window.top) return false;
	} catch (e) {
		return false; // cross-origin frame
	}
	return true;
}

// A reason code the UI can turn into an actionable message.
export function webNfcUnsupportedReason() {
	if (typeof window === 'undefined') return 'unsupported';
	if (!('NDEFReader' in window)) return 'no_api';
	if (window.isSecureContext === false) return 'insecure';
	try {
		if (window.self !== window.top) return 'framed';
	} catch (e) {
		return 'framed';
	}
	return null;
}

export async function writeTagWithWebNfc(url) {
	const reason = webNfcUnsupportedReason();
	if (reason) return { ok: false, reason };
	try {
		const reader = new window.NDEFReader();
		// overwrite is essential: a factory-prefilled or previously written
		// tag rejects write() with NotAllowedError when overwrite is false.
		await reader.write({ records: [{ recordType: 'url', data: url }] }, { overwrite: true });
		return { ok: true };
	} catch (e) {
		return {
			ok: false,
			reason: (e && e.name) || 'write_failed',
			message: (e && e.message) || ''
		};
	}
}

// ---- Settings panel blocks --------------------------------------------------

export function nfcSettingsSectionHtml() {
	return `
		<div class="settings-section">
			<div class="settings-section-title">${t('nfc.sticker_title', 'NFC sticker link')}</div>
			<div class="settings-item-desc">${t('nfc.sticker_desc', 'Only this link goes on a sticker. The room changes by itself — you never rewrite the tag.')}</div>
			<div class="nfc-row">
				<select id="settings-nfc-tag" class="language-select" hidden></select>
			</div>
			<div id="settings-nfc-preview" class="nfc-preview">${t('nfc.loading', 'Loading…')}</div>
			<div class="nfc-row">
				<button type="button" id="settings-nfc-copy" class="nfc-copy-btn">${t('nfc.copy', 'Copy')}</button>
				<button type="button" id="settings-nfc-write" class="nfc-copy-btn" hidden>${t('nfc.write_tag', 'Write to tag')}</button>
				<button type="button" id="settings-nfc-qr" class="nfc-copy-btn">${t('nfc.show_qr', 'Show QR code')}</button>
			</div>
			<div class="settings-item-desc" id="settings-nfc-support" style="margin-top:8px"></div>
			<div id="settings-nfc-qrbox" class="nfc-qr" hidden></div>
		</div>
		<div class="settings-section">
			<div class="settings-section-title">${t('nfc.owner_cred_title', 'Owner credential')}</div>
			<div class="settings-item-desc nfc-warn">${t('nfc.owner_warn', 'Anyone with this credential can administer this node forever. Never write it to a tag or send it to a group.')}</div>
			<div class="nfc-row">
				<button type="button" id="settings-owner-copy" class="nfc-copy-btn">${t('nfc.owner_copy', 'Copy owner credential')}</button>
				<button type="button" id="settings-owner-link-copy" class="nfc-copy-btn">${t('nfc.owner_link_copy', 'Copy owner link')}</button>
			</div>
			<div class="settings-item-desc">${t('nfc.owner_link_note', 'The owner link administers the node only. The master seed that rebuilds your tag links travels only in the encrypted Owner backup.')}</div>
		</div>
	`;
}

export async function bindNfcSettings(root) {
	injectStyles();
	const btn = root ? root.querySelector('#settings-nfc-copy') : null;
	const ownerBtn = root ? root.querySelector('#settings-owner-copy') : null;
	const ownerLinkBtn = root ? root.querySelector('#settings-owner-link-copy') : null;
	const preview = root ? root.querySelector('#settings-nfc-preview') : null;
	const writeBtn = root ? root.querySelector('#settings-nfc-write') : null;
	const qrBtn = root ? root.querySelector('#settings-nfc-qr') : null;
	const qrBox = root ? root.querySelector('#settings-nfc-qrbox') : null;
	const tagSelect = root ? root.querySelector('#settings-nfc-tag') : null;
	const support = root ? root.querySelector('#settings-nfc-support') : null;
	if (!btn || !preview) return;

	const rd = typeof window.__ncGetActiveRoom === 'function' ? window.__ncGetActiveRoom() : null;
	const ownerSec = (rd && rd.ownerSecret) || ((!rd || !rd.roomName) ? getOwnerSecret() : '') || '';
	if ((!rd || !rd.roomName) && !isValidOwnerSecret(ownerSec)) {
		btn.disabled = true;
		if (ownerBtn) ownerBtn.disabled = true;
		if (ownerLinkBtn) ownerLinkBtn.disabled = true;
		if (writeBtn) writeBtn.disabled = true;
		if (qrBtn) qrBtn.disabled = true;
		preview.textContent = t('nfc.open_room_first2', 'Open a room first, then come back here.');
		return;
	}

	const copy = async (text, button) => {
		try {
			await navigator.clipboard.writeText(text);
		} catch (e) {
			const ta = document.createElement('textarea');
			ta.value = text;
			document.body.appendChild(ta);
			ta.select();
			try { document.execCommand('copy'); } catch (err) { /* ignore */ }
			ta.remove();
		}
		button.textContent = t('nfc.copied', 'Copied');
		setTimeout(() => { button.textContent = t('nfc.copy', 'Copy'); }, 1500);
	};

	// The owner credential is independent of the currently open room and is
	// deliberately NOT appended to the sticker link any more.
	if (ownerLinkBtn) {
		if (ownerSec) {
			ownerLinkBtn.onclick = async () => {
				await copy(buildOwnerLink(ownerSec), ownerLinkBtn);
				setTimeout(() => { ownerLinkBtn.textContent = t('nfc.owner_link_copy', 'Copy owner link'); }, 1600);
			};
		} else {
			ownerLinkBtn.disabled = true;
		}
	}
	if (ownerBtn) {
		if (ownerSec) {
			ownerBtn.onclick = () => copy(ownerSec, ownerBtn);
		} else {
			ownerBtn.disabled = true;
			ownerBtn.title = t('nfc.owner_need_link', 'Open your owner link to administer this node.');
		}
	}

	// A room opened from a tag carries the key in this tab. Otherwise an owner
	// can rebuild every sticker link from the master seed + the tag registry.
	const tags = [];
	if (rd && rd.tag && rd.tag.tagId && rd.tag.tagKey) {
		tags.push({ id: rd.tag.tagId, key: rd.tag.tagKey, version: rd.tag.version || 1, label: rd.tag.tagId });
	} else if (ownerSec) {
		try {
			const res = await fetch('/api/admin/state', {
				headers: { 'x-owner-secret': ownerSec },
				cache: 'no-store'
			});
			const data = await res.json();
			const seed = getMasterSeed();
			if (res.ok && data && data.ok === true && Array.isArray(data.tags) && seed) {
				await ensureOwnerFlowGroup(seed);
				for (const tg of data.tags) {
					try {
						tags.push({
							id: tg.id,
							key: await deriveTagKey(seed, tg.id, tg.version || 1),
							version: tg.version || 1,
							label: tg.label || tg.id
						});
					} catch (e) { /* a tag without a derivable key is skipped */ }
				}
			}
		} catch (e) { /* offline — show the hint below */ }
	}

	if (!tags.length) {
		btn.disabled = true;
		if (writeBtn) writeBtn.hidden = true;
		if (qrBtn) qrBtn.disabled = true;
		preview.textContent = t('nfc.no_tag_hint',
			'No sticker link yet. Create a tag in Node administration, or open the link written on your sticker.');
		return;
	}

	if (tagSelect) {
		tagSelect.textContent = '';
		for (const tg of tags) {
			const opt = document.createElement('option');
			opt.value = tg.id;
			opt.textContent = tg.label;
			tagSelect.appendChild(opt);
		}
		tagSelect.hidden = tags.length < 2;
	}

	let currentUrl = '';
	const resetQr = () => {
		if (qrBox) qrBox.hidden = true;
		if (qrBtn) qrBtn.textContent = t('nfc.show_qr', 'Show QR code');
	};

	const renderTag = () => {
		const id = tagSelect && !tagSelect.hidden ? tagSelect.value : tags[0].id;
		const tg = tags.find(x => x.id === id) || tags[0];
		// The version travels in the link: resetting a link really invalidates
		// the sticker that was printed before it.
		currentUrl = buildTagLink(tg.id, tg.key, undefined, tg.version);
		resetQr();

		preview.textContent = '';
		const line = document.createElement('div');
		line.textContent = currentUrl;
		preview.appendChild(line);

		const budget = nfcLinkBudget(currentUrl);
		const meta = document.createElement('div');
		meta.style.marginTop = '6px';
		if (budget.fitsNtag213) {
			meta.textContent = `${budget.tagBytes} ` + t('nfc.bytes_ok', 'tag bytes — fits NTAG213 and NTAG215.');
		} else if (budget.fitsNtag215) {
			meta.textContent = `${budget.tagBytes} ` + t('nfc.bytes_215', 'tag bytes — fits NTAG215 only.');
		} else {
			meta.textContent = `${budget.tagBytes} ` + t('nfc.too_long', 'too long for both tags.');
		}
		preview.appendChild(meta);

		const verify = document.createElement('div');
		verify.style.marginTop = '6px';
		verify.textContent = t('nfc.verify', 'After writing, read the tag back and compare it with the link above.');
		preview.appendChild(verify);
	};

	if (tagSelect) tagSelect.onchange = renderTag;
	renderTag();
	btn.onclick = () => copy(currentUrl, btn);

	if (support) {
		if (webNfcUnsupportedReason()) {
			support.textContent = t('nfc.nfc_unavailable',
				'Direct writing needs Android Chrome over HTTPS. Copy the link and use NFC Tools instead.');
			if (writeBtn) writeBtn.hidden = true;
		} else {
			support.textContent = t('nfc.nfc_fallback',
				'You can also copy the link and write it with the NFC Tools app.');
			if (writeBtn) writeBtn.hidden = false;
		}
	} else if (writeBtn) {
		writeBtn.hidden = !webNfcSupported();
	}

	if (writeBtn) {
		writeBtn.onclick = async () => {
			writeBtn.disabled = true;
			const res = await writeTagWithWebNfc(currentUrl);
			writeBtn.disabled = false;
			let msg;
			if (res.ok) {
				msg = t('nfc.written', 'Written — tap it to test');
			} else if (res.reason === 'NotAllowedError' || res.reason === 'SecurityError') {
				msg = t('nfc.write_locked', 'Tag locked or permission denied — use a blank tag or NFC Tools');
			} else if (res.reason === 'NotSupportedError') {
				msg = t('nfc.write_unsupported', 'This tag cannot store a URL — use NFC Tools');
			} else if (res.reason === 'NetworkError') {
				msg = t('nfc.write_retry', 'Lost contact — hold the tag steady and try again');
			} else if (['no_api', 'insecure', 'framed', 'unsupported'].indexOf(res.reason) >= 0) {
				msg = t('nfc.write_unsupported', 'Not supported here — copy the link instead');
			} else {
				msg = t('nfc.write_failed', 'Write failed — copy the link instead');
			}
			writeBtn.textContent = msg;
			setTimeout(() => { writeBtn.textContent = t('nfc.write_tag', 'Write to tag'); }, 5000);
		};
	}

	if (qrBtn && qrBox) {
		qrBtn.onclick = async () => {
			if (!qrBox.hidden) { resetQr(); return; }
			const ok = await renderQr(qrBox, currentUrl);
			if (ok) {
				qrBox.hidden = false;
				qrBtn.textContent = t('nfc.hide_qr', 'Hide QR code');
			} else {
				qrBtn.textContent = t('nfc.qr_unavailable', 'QR code unavailable');
			}
		};
	}
}

export { newTagId, newTagKey, isValidTagId, isValidTagKey, buildTagLink, deriveTagRoom, localDayIndex };
