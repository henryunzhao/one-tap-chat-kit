// Bottles that travel between tables.
//
// A bottle is sealed with the store group key before it leaves the browser,
// so this node only ever stores ciphertext. The group key lives inside the
// link fragment and is shared by every tag the same owner creates — that is
// what lets a bottle thrown at table 3 be opened at table 7 without handing
// the server a readable key.
//
// Deliberately absent: any notion of "who rejected me". A bottle either comes
// back with a line or it silently expires. Guessing at rejection is what kills
// these features.
//
// Entry-path fix: applyNfcHash() strips the fragment as soon as it has read
// it. util.tags.cacheFlowContext() therefore stores t= and g= in localStorage
// BEFORE that happens, and currentTag()/currentFlowGroup() read that cache.
// Without it the first poll (2.5s later) sees an empty hash and no group key,
// so a visitor tapping a sticker could neither send nor receive a bottle.

import { normalizeFlowText } from './util.flowtext.js';
import { t } from './util.i18n.js';
import { sealBottleText, openBottleText } from './util.tagbottle.js';
import {
	deriveTagKey, currentFlowGroup, currentFlowTag, FLOW_GROUP_LS, writeFlowCtx
} from './util.tags.js';

const DEVICE_KEY = 'chat.flow.device.v1';
const SEEN_KEY = 'chat.flow.seen.v1';
const POLL_MS = 30000;
const MAX_ROUND = 3;

let mounted = false;
let composer = null;
let replyTarget = '';
let replyTid = '';
let timer = null;

function randToken() {
	const b = new Uint8Array(18);
	crypto.getRandomValues(b);
	let s = '';
	for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function deviceHash() {
	try {
		let v = localStorage.getItem(DEVICE_KEY);
		if (v && /^[A-Za-z0-9_-]{8,64}$/.test(v)) return v;
		v = randToken();
		localStorage.setItem(DEVICE_KEY, v);
		return v;
	} catch (e) {
		return randToken();
	}
}

function seen() {
	try {
		const raw = localStorage.getItem(SEEN_KEY);
		const list = raw ? JSON.parse(raw) : [];
		return Array.isArray(list) ? list : [];
	} catch (e) {
		return [];
	}
}

function markSeen(id) {
	const list = seen();
	if (list.indexOf(id) !== -1) return;
	list.push(id);
	while (list.length > 60) list.shift();
	try { localStorage.setItem(SEEN_KEY, JSON.stringify(list)); } catch (e) {}
}

// The store group key. A key carried in the link always wins — a visitor has
// no master seed of their own, and deriving one locally would produce a
// different key from the owner's. The seed fallback only covers the owner
// generating their very first tag link from Settings.
export async function ensureFlowGroup() {
	const existing = currentFlowGroup();
	if (existing) {
		writeFlowCtx(FLOW_GROUP_LS, existing);
		return existing;
	}
	return '';
}

export async function ensureOwnerFlowGroup(seed) {
	if (!seed) return '';
	try {
		const g = await deriveTagKey(seed, 'flow-group', 1);
		writeFlowCtx(FLOW_GROUP_LS, g);
		return g;
	} catch (e) {
		return '';
	}
}

async function throwBottle(text, to, round, tid) {
	const tag = currentFlowTag();
	const g = await ensureFlowGroup();
	if (!tag) return { ok: false, error: 'bad_tag' };
	if (!g) return { ok: false, error: 'no_group' };
	const c = await sealBottleText(g, String(text || '').trim());
	const res = await fetch('/api/flow', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ from: tag, to: to || '', tid: tid || '', c, dh: deviceHash(), r: round || 1 })
	});
	try { return await res.json(); } catch (e) { return { ok: false, error: 'bad_response' }; }
}

// A 429 on the poll used to look like "no bottles". Say so once in a while.
let lastRateNote = 0;

async function fetchBottles() {
	const tag = currentFlowTag();
	const g = await ensureFlowGroup();
	if (!tag || !g) return [];
	const res = await fetch('/api/flow?tag=' + encodeURIComponent(tag) + '&dh=' + encodeURIComponent(deviceHash()));
	if (res.status === 429) {
		const now = Date.now();
		if (now - lastRateNote > 5 * 60 * 1000) {
			lastRateNote = now;
			bubble(t('flow.rate_limited', 'Too many refreshes. Try again in a minute.'), '', '', 1);
		}
		return [];
	}
	if (!res.ok) return [];
	const data = await res.json().catch(() => null);
	if (!data || !data.ok || !Array.isArray(data.bottles)) return [];
	const out = [];
	for (const b of data.bottles) {
		// A bottle from another venue simply will not open here, which is the
		// isolation we want: nothing to report, nothing to log.
		const plain = await openBottleText(g, b.c);
		if (!plain) continue;
		out.push({ id: b.id, tid: b.tid || b.id, text: plain.t, round: Number(b.r) || 1, from: b.from || '' });
	}
	return out;
}

function errorLine(code) {
	if (code === 'rate_limited') return t('flow.rate', 'That is three bottles today. Try again tomorrow.');
	if (code === 'no_target' || code === 'no_thread') return t('flow.none', 'No other table is here right now. Try again in a bit.');
	if (code === 'full' || code === 'round_full') return t('flow.full', 'The bottle shelf is full. Try again later.');
	if (code === 'no_group') return t('flow.no_group', 'This link has no bottle key. Ask the owner for a fresh tag link.');
	return t('flow.failed', 'Could not throw that bottle. Check the connection.');
}

function bubble(text, bodyText, replyFrom, round, tid) {
	const area = document.getElementById('chat-area');
	if (!area) return;
	const div = document.createElement('div');
	div.className = 'bubble system flow-card';
	const head = document.createElement('span');
	head.className = 'bubble-content';
	head.textContent = text;
	div.appendChild(head);
	if (bodyText) {
		const body = document.createElement('div');
		body.className = 'flow-text';
		body.textContent = bodyText;
		div.appendChild(body);
	}
	if (replyFrom && round < MAX_ROUND) {
		const act = document.createElement('button');
		act.type = 'button';
		act.className = 'nfc-copy-btn flow-reply-btn';
		act.textContent = t('flow.reply', 'Write back');
		act.addEventListener('click', () => openComposer(replyFrom, round + 1, tid || ''));
		div.appendChild(act);
	}
	area.appendChild(div);
	area.scrollTop = area.scrollHeight;
}

function openComposer(to, round, tid) {
	if (!composer) return;
	replyTarget = to || '';
	replyTid = tid || '';
	composer.dataset.round = String(round || 1);
	composer.hidden = false;
	const input = composer.querySelector('.flow-input');
	if (input) {
		input.value = '';
		input.placeholder = replyTarget
			? t('flow.reply_hint', 'One line back. No links.')
			: t('flow.throw_hint', 'One line, no links. Another table sees it, not your name.');
		input.focus();
	}
}

function closeComposer() {
	if (!composer) return;
	composer.hidden = true;
	replyTarget = '';
	replyTid = '';
}

async function send() {
	if (!composer) return;
	const input = composer.querySelector('.flow-input');
	const btn = composer.querySelector('.flow-send');
	const norm = normalizeFlowText(input ? input.value : '');
	if (norm.error === 'empty') return;
	if (!norm.ok) {
		bubble(t('flow.no_links', 'Bottles are one line of plain text — no links.'), '', '', 1);
		return;
	}
	const text = norm.text;
	if (input) input.value = text;
	btn.disabled = true;
	try {
		const round = Number(composer.dataset.round || 1);
		const res = await throwBottle(text, replyTarget, round, replyTid);
		if (res && res.ok) {
			closeComposer();
			bubble(t('flow.sent', 'Sent to the other tables.'), '', '', 1);
		} else {
			bubble(errorLine(res && res.error), '', '', 1);
		}
	} catch (e) {
		bubble(errorLine('network'), '', '', 1);
	} finally {
		btn.disabled = false;
	}
}

async function poll() {
	if (document.hidden) return;
	if (!currentFlowTag() || !currentFlowGroup()) return;
	try {
		const list = await fetchBottles();
		if (!list.length) return;
		const known = seen();
		for (const b of list) {
			if (known.indexOf(b.id) !== -1) continue;
			markSeen(b.id);
			const head = b.round > 1
				? t('flow.reply_back', 'Someone wrote back:')
				: t('flow.arrived', 'A bottle drifted over from another table:');
			bubble(head, b.text, b.from, b.round, b.tid);
		}
	} catch (e) { /* network hiccup: retry on next interval */ }
}

function buildComposer() {
	const wrap = document.createElement('div');
	wrap.className = 'flow-composer';
	wrap.hidden = true;
	const input = document.createElement('textarea');
	input.className = 'flow-input';
	input.maxLength = 300;
	input.rows = 2;
	wrap.appendChild(input);
	const actions = document.createElement('div');
	actions.className = 'flow-actions';
	const sendBtn = document.createElement('button');
	sendBtn.type = 'button';
	sendBtn.className = 'nfc-copy-btn flow-send';
	sendBtn.textContent = t('flow.send', 'Send');
	sendBtn.addEventListener('click', send);
	const cancelBtn = document.createElement('button');
	cancelBtn.type = 'button';
	cancelBtn.className = 'nfc-copy-btn flow-cancel';
	cancelBtn.textContent = t('flow.cancel', 'Cancel');
	cancelBtn.addEventListener('click', closeComposer);
	actions.appendChild(sendBtn);
	actions.appendChild(cancelBtn);
	wrap.appendChild(actions);
	return wrap;
}

function buildButton() {
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = 'chat-bottle-btn';
	btn.title = t('flow.throw', 'Throw a bottle');
	btn.setAttribute('aria-label', t('flow.throw', 'Throw a bottle'));
	btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M10 2.5h4v2.6l3 4.2v10.2a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V9.3l3-4.2V2.5Z"/><path d="M7 12.5h10"/></svg>';
	btn.addEventListener('click', () => openComposer('', 1));
	return btn;
}

function mountOnce() {
	if (mounted) return true;
	if (!currentFlowTag() || !currentFlowGroup()) return false;
	const area = document.querySelector('.chat-input-area');
	if (!area) return false;
	composer = buildComposer();
	area.parentNode.insertBefore(composer, area);
	area.insertBefore(buildButton(), area.firstChild);
	mounted = true;
	if (!timer) timer = setInterval(poll, POLL_MS);
	setTimeout(poll, 2500);
	return true;
}

export function mountFlow() {
	if (mountOnce()) return;
	let tries = 0;
	const handle = setInterval(() => {
		tries++;
		if (mountOnce() || tries > 20) clearInterval(handle);
	}, 500);
}
