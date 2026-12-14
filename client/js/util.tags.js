// Stable NFC tag links with per-day room rotation.
//
// The problem this solves
// -----------------------
// A tag link must satisfy two things that pull in opposite directions:
//   1. The buyer writes the tag ONCE and never has to rewrite it.
//   2. Everyone who taps on the same day lands in the same room, but the next
//      day is a fresh room.
//
// The resolution: the tag carries a stable public id plus a secret key, and the
// room name and password are derived locally from (key, day index). The day
// index comes from the server at handshake time, so every phone agrees on it
// even with skewed clocks, and the server can refuse stale windows.
//
// What the tag contains (written once, never changed):
//   https://your-node.example/#t=<TAG_ID>&k=<TAG_KEY>
//
// What the server learns: the tag id (public) and the day index. It never sees
// TAG_KEY, the room name, or the password — those stay in the browser.

const enc = new TextEncoder();

function hex(bytes) {
	return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
function b64url(bytes) {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(str) {
	const bin = atob(String(str).replace(/-/g, '+').replace(/_/g, '/'));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

// TAG_ID is public and short so the link stays small; TAG_KEY is the secret.
export const TAG_ID_BYTES = 6;      // 8 base64url chars
export const TAG_KEY_BYTES = 18;    // 24 base64url chars

export function newTagId() {
	return b64url(crypto.getRandomValues(new Uint8Array(TAG_ID_BYTES)));
}
export function newTagKey() {
	return b64url(crypto.getRandomValues(new Uint8Array(TAG_KEY_BYTES)));
}

export function isValidTagId(v) {
	return typeof v === 'string' && /^[A-Za-z0-9_-]{6,24}$/.test(v);
}
export function isValidTagKey(v) {
	return typeof v === 'string' && /^[A-Za-z0-9_-]{16,48}$/.test(v);
}

// Room rotation modes.
//   fixed  : one room forever (classic behaviour)
//   daily  : new room every rotationHours (default 24)
//   weekly : new room every 7 days
export const ROTATION_MODES = ['fixed', 'daily', 'weekly'];

// A bottle is sealed with the store group key before it leaves the browser.
// The key travels inside the link fragment (never sent to the server) and is
// shared by every tag the same owner creates, so a bottle thrown at one table
// can be opened at another.
export const FLOW_GROUP_LS = 'chat.flow.group.v1';
export const FLOW_TAG_LS = 'chat.flow.tag.v1';

// Each browser tab keeps its own table in sessionStorage. localStorage is only a
// fallback for a tab that has not seen a tag link itself (for example the owner
// opening Settings), so two tabs on two different tags never read each other.
function readCtx(key) {
	try { const v = sessionStorage.getItem(key); if (v) return v; } catch (e) {}
	try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
}
export function writeFlowCtx(key, value) {
	if (!value) return;
	try { sessionStorage.setItem(key, value); } catch (e) {}
	try { localStorage.setItem(key, value); } catch (e) {}
}

export function currentFlowGroup() {
	try {
		const m = /[#&]g=([A-Za-z0-9_-]{8,64})/.exec(window.location.hash || '');
		if (m) return m[1];
	} catch (e) {}
	return readCtx(FLOW_GROUP_LS);
}

// applyNfcHash() strips the fragment as soon as it has been read, so the flow
// context must be cached BEFORE that happens. Without this, every later poll
// sees an empty hash and bottles silently never appear.
export function cacheFlowContext(data) {
	if (!data) return;
	if (data.tagId) writeFlowCtx(FLOW_TAG_LS, data.tagId);
	if (data.flowGroup) writeFlowCtx(FLOW_GROUP_LS, data.flowGroup);
}

// The flow table is the tag the visitor entered through. The fragment wins
// while it is present; the cached value survives applyNfcHash()'s stripHash().
export function currentFlowTag() {
	try {
		const m = /[#&]t=([A-Za-z0-9_-]{4,24})/.exec(window.location.hash || '');
		if (m) return m[1];
	} catch (e) {}
	return readCtx(FLOW_TAG_LS);
}

// Build the link that gets written to the tag. The version is part of the
// link so that "Reset link" can really invalidate a printed sticker: the
// server compares it with the tag's current version at join time.
export function buildTagLink(tagId, tagKey, base, version = 1) {
	const origin = (base || window.location.origin).replace(/\/+$/, '');
	const v = Math.max(1, Math.min(9999, Number(version) || 1));
	const g = currentFlowGroup();
	const tail = g ? `&g=${encodeURIComponent(g)}` : '';
	return `${origin}/#t=${encodeURIComponent(tagId)}&k=${encodeURIComponent(tagKey)}&v=${v}${tail}`;
}

// The room name shown to people. It is derived, so it is not secret, but it is
// also not guessable without the tag key.
export function deriveTagRoomName(tagId, dayIndex, version = 1) {
	const v = Number(version) || 1;
	if (v === 1) {
		if (dayIndex === null || dayIndex === undefined) return 'T' + tagId;
		return 'T' + tagId + '-' + dayIndex;
	}
	if (dayIndex === null || dayIndex === undefined) return 'T' + tagId + '-v' + v;
	return 'T' + tagId + '-v' + v + '-' + dayIndex;
}

// Derive a tag key from the owner's independent master seed. The seed is never
// sent to the server and never derived from the claim token / owner secret.
export async function deriveTagKey(masterSeed, tagId, version = 1) {
	const base = await crypto.subtle.importKey('raw', enc.encode(masterSeed), 'HKDF', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits({
		name: 'HKDF',
		hash: 'SHA-256',
		salt: enc.encode('nfc-master-seed-v1'),
		info: enc.encode('nfc-tagkey|' + tagId + '|' + (Number(version) || 1))
	}, base, 256);
	return b64url(new Uint8Array(bits));
}

// The room password, derived from the tag key and the day index via HKDF.
// Because it is derived, nobody has to remember or type it, and it changes
// automatically when the day index changes.
export async function deriveTagPassword(tagKey, tagId, dayIndex, version = 1) {
	const base = await crypto.subtle.importKey(
		'raw', enc.encode(tagKey), 'HKDF', false, ['deriveBits']
	);
	const suffix = Number(version) > 1 ? '|v' + version : '';
	const info = 'nfc-tag|' + tagId + '|' + (dayIndex === null || dayIndex === undefined ? 'fixed' : dayIndex) + suffix;
	const bits = new Uint8Array(await crypto.subtle.deriveBits({
		name: 'HKDF',
		hash: 'SHA-256',
		salt: enc.encode('nfc-tag-salt-v4'),
		info: enc.encode(info)
	}, base, 256));
	// 32 bytes -> 43 base64url chars, well above the 15-char form limit that
	// applies to typed rooms; tag rooms bypass the form entirely.
	return b64url(bits);
}

// Everything the client needs to join a tag-derived room.
export async function deriveTagRoom(tagId, tagKey, dayIndex, version = 1) {
	const roomName = deriveTagRoomName(tagId, dayIndex, version);
	const password = await deriveTagPassword(tagKey, tagId, dayIndex, version);
	return { roomName, password };
}

// Parse a tag link fragment. Returns null when it is not a tag link, so the
// caller can fall back to the legacy #room=...&pwd=... format.
export function parseTagHash(rawHash) {
	const hash = rawHash === undefined ? window.location.hash : rawHash;
	if (!hash || hash.length < 2) return null;
	let params;
	try {
		params = new URLSearchParams(hash.slice(1));
	} catch (e) {
		return null;
	}
	const tagId = (params.get('t') || '').trim();
	const tagKey = (params.get('k') || '').trim();
	if (!isValidTagId(tagId) || !isValidTagKey(tagKey)) return null;

	let name = (params.get('name') || '').trim();
	if (!name) name = 'Guest_' + Math.random().toString(36).slice(2, 6).toUpperCase();

	// Older stickers have no &v=; they are version 1.
	const versionRaw = (params.get('v') || '').trim();
	const version = /^\d{1,4}$/.test(versionRaw)
		? Math.max(1, Math.min(9999, Number(versionRaw))) : 1;

	// An owner link carries the owner secret so a second device can administer.
	const ownerRaw = (params.get('owner') || '').trim();
	// The group key rides in the same fragment. Visitors have no master seed,
	// so this is the only way they can open bottles at this venue.
	const groupRaw = (params.get('g') || '').trim();
	return {
		tagId,
		tagKey,
		version,
		name: name.slice(0, 15),
		ownerSecret: /^[A-Za-z0-9_-]{16,64}$/.test(ownerRaw) ? ownerRaw : null,
		flowGroup: /^[A-Za-z0-9_-]{8,64}$/.test(groupRaw) ? groupRaw : ''
	};
}

// Ask the node for this tag's settings and the current day index.
// The server is the single source of truth for time, so phones with skewed
// clocks still agree on which room is "today".
export async function fetchTagInfo(tagId) {
	try {
		const res = await fetch('/api/tag/' + encodeURIComponent(tagId), {
			method: 'GET',
			headers: { 'Accept': 'application/json' },
			cache: 'no-store'
		});
		if (!res.ok) return { ok: false, status: res.status };
		const data = await res.json();
		if (!data || data.ok !== true) return { ok: false, status: 404 };
		return { ok: true, tag: data.tag };
	} catch (e) {
		return { ok: false, status: 0 };
	}
}

// Local day-index fallback, used only if the server cannot be reached.
// Mirrors the server's computation so both sides agree in the normal case.
export function localDayIndex(rotationHours, tzOffsetMinutes, rotateHour) {
	if (!rotationHours || rotationHours <= 0) return null;
	const now = Date.now();
	const offsetMs = (Number(tzOffsetMinutes) || 0) * 60000;
	const rotateMs = (Number(rotateHour) || 0) * 3600000;
	const periodMs = rotationHours * 3600000;
	return Math.floor((now + offsetMs - rotateMs) / periodMs);
}

export { hex, b64url, unb64url };
