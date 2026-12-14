import {
	generateClientId, encryptMessage, decryptMessage, logEvent,
	isString, isObject, isArray, getTime, sha256Hex, safeEqual, randomId
} from './utils.js';
import {
	LIMITS, sanitizeTagInput, currentDayIndex, isDayIndexValid,
	tagRoomName, isTagOpen, DEFAULT_BRAND, sanitizeBrand
} from './config.js';
import { createLimiter, admit } from './limiter.js';

// A self-hosted, end-to-end encrypted chat node.
//
// What changed in this revision, and why:
//   - Transport is ChaCha20-Poly1305 (see utils.js); unauthenticated packets
//     are dropped instead of being parsed.
//   - Rooms can be created only by the node owner, and ownership can no longer
//     be claimed by whoever happens to arrive first: the deploy script prints a
//     one-time claim token, and until the node is claimed no room can be made.
//   - Stable NFC tags: a tag holds a public id plus a secret key, and the room
//     is derived per day. The tag is written once and never rewritten, while the
//     room still rotates.
//   - Abuse handling that does not require reading anyone's messages: reports
//     carry metadata only, and the owner has a kill switch.
//   - A small admin API for branding, tags, reports and the kill switch.

// Tap alerts are throttled per room.
const NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;

// Abuse limits. A node is single-tenant and small, so these are generous for
// real use but stop a stranger from burning the free Cloudflare quota.
const MAX_CONN_PER_IP = 60;
const MAX_CONN_TOTAL = 300;
const MAX_CHANNELS = 100;

// Offline messages ("mailbox"): ciphertext only, deleted once read.
const MAILBOX_MAX = 20;
const MAILBOX_MAX_CHARS = 6000;
const MAILBOX_TTL_MS = 7 * 24 * 3600 * 1000;

// Room lifetime after the last person leaves, in hours. The owner may now pick
// any value in this range instead of four fixed choices.
const TTL_MIN_HOURS = 0;
const TTL_MAX_HOURS = 24 * 365;

// Reports are metadata only; cap how many we keep so storage cannot grow forever.
const REPORT_MAX = 200;
const REPORT_MAX_CHARS = 500;

// Encrypted table bottles. The server stores only ciphertext; the tag key
// needed to read it never leaves the browser of someone who tapped the sticker.
const BOTTLE_TTL_MS = 72 * 3600 * 1000;
const BOTTLE_MAX_PER_TAG = 50;
const BOTTLE_MAX_CIPHER_CHARS = 4096;
const BOTTLE_RL_MS = 30 * 1000;
const BAN_TTL_MS = 7 * 24 * 3600 * 1000;
const ALARM_INTERVAL_MS = 6 * 3600 * 1000;

// Per-IP guard for bottle writes.
const BOTTLE_IP_RL_MS = 10 * 1000;
const BOTTLE_IP_MAX_PER_TAG = 5;

// Claim-token guessing guard: failed attempts per address and for the node.
const CLAIM_FAIL_WINDOW_MS = 10 * 60 * 1000;
const CLAIM_FAIL_MAX_PER_IP = 6;
const CLAIM_FAIL_MAX_TOTAL = 40;

function isStrongClaimToken(token) {
	const v = String(token || '');
	if (!/^[A-Za-z0-9_-]{20,64}$/.test(v)) return false;
	const counts = {};
	for (const ch of v) counts[ch] = (counts[ch] || 0) + 1;
	const distinct = Object.keys(counts).length;
	const top = Math.max.apply(null, Object.values(counts));
	return distinct >= 10 && top / v.length <= 0.35;
}

// Bottles that travel between tables. The Worker only ever sees ciphertext;
// the group key stays inside the URL fragment and never reaches the server.
const FLOW_TTL_MS = 24 * 3600 * 1000;
const FLOW_DAY_MS = 24 * 3600 * 1000;
const FLOW_MAX_PER_TAG = 30;
const FLOW_PER_DEVICE_DAY = 3;
const FLOW_PER_IP_DAY = 24;
const FLOW_MAX_ROUND = 3;

// Read endpoints are public, so they are rate limited too. A normal client
// polls the flow every 30 s (2 requests/min); these ceilings leave plenty of
// room for a shared venue Wi-Fi while stopping a loop from hammering storage.
const GET_WINDOW_MS = 60 * 1000;
const GET_PER_DEVICE_MIN = 12;
const GET_PER_IP_MIN = 90;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function json(body, status) {
	return new Response(JSON.stringify(body), { status: status || 200, headers: JSON_HEADERS });
}

const MAX_JSON_BYTES = 64 * 1024;

// Read a JSON body with a hard cap on real UTF-8 bytes. Content-Length can be
// absent or wrong (chunked uploads), so the body is counted as it streams and
// the read is abandoned the moment it goes over.
async function readJson(request, maxBytes = MAX_JSON_BYTES) {
	try {
		const cl = Number(request.headers.get('content-length') || 0);
		if (cl && cl > maxBytes) return null;
		let text = '';
		if (request.body && typeof request.body.getReader === 'function') {
			const reader = request.body.getReader();
			const decoder = new TextDecoder();
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > maxBytes) {
					try { await reader.cancel(); } catch (e) { /* already closed */ }
					return null;
				}
				text += decoder.decode(value, { stream: true });
			}
			text += decoder.decode();
		} else {
			text = await request.text();
			if (new TextEncoder().encode(text).length > maxBytes) return null;
		}
		if (!text) return null;
		return JSON.parse(text);
	} catch (e) {
		return null;
	}
}

// Headers a <meta> CSP cannot carry (frame-ancestors is ignored there).
function withSecurityHeaders(response) {
	if (!response || response.status === 101 || response.webSocket) return response;
	const headers = new Headers(response.headers);
	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('X-Frame-Options', 'DENY');
	headers.set('Referrer-Policy', 'no-referrer');
	if (!headers.has('Content-Security-Policy')) headers.set('Content-Security-Policy', "frame-ancestors 'none'");
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
	async fetch(request, env, ctx) {
		return withSecurityHeaders(await this.route(request, env, ctx));
	},

	async route(request, env, ctx) {
		const url = new URL(request.url);

		const id = env.CHAT_ROOM.idFromName('chat-room');
		const stub = env.CHAT_ROOM.get(id);

		const upgradeHeader = request.headers.get('Upgrade');
		if (upgradeHeader && upgradeHeader === 'websocket') {
			const headers = new Headers(request.headers);
			// Any value the browser sent for this header is overwritten.
			headers.set('x-node-ip', request.headers.get('CF-Connecting-IP') || 'unknown');
			return stub.fetch(new Request(request, { headers }));
		}

		if (url.pathname.startsWith('/api/')) {
			// Every API request, whatever the method, reaches the Durable Object
			// with the address Cloudflare saw. Whatever a browser sent under this
			// header name is overwritten, so it can neither dodge nor frame an IP.
			const headers = new Headers(request.headers);
			headers.set('x-node-ip', request.headers.get('CF-Connecting-IP') || 'unknown');
			return stub.fetch(new Request(request, { headers }));
		}

		const assetRes = await env.ASSETS.fetch(request);
		const secHeaders = new Headers(assetRes.headers);
		secHeaders.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
		secHeaders.set('X-Content-Type-Options', 'nosniff');
		secHeaders.set('Referrer-Policy', 'no-referrer');
		secHeaders.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
		return new Response(assetRes.body, {
			status: assetRes.status,
			statusText: assetRes.statusText,
			headers: secHeaders
		});
	}
};

export class ChatRoom {
	constructor(state, env) {
		this.state = state;
		this.env = env || {};

		// Room whitelist (opt-in). Room names travel only as SHA-256 hashes, so
		// the operator configures plaintext names and we hash them here.
		const rawAllowed = this.env.ALLOWED_ROOMS ? String(this.env.ALLOWED_ROOMS) : '';
		let allowed = null;
		if (rawAllowed.trim()) {
			allowed = new Set();
			rawAllowed.split(',').map(s => s.trim()).filter(Boolean).forEach(name => {
				const h = sha256Hex(name);
				if (h) allowed.add(h);
			});
		}
		this.allowedRoomHashes = allowed;

		this.clients = {};
		this.channels = {};
		this.lastNotifyAt = {};
		this.ipCounts = {};

		this.config = {
			seenTimeout: 60000,
			debug: false
		};

		this.keyInitPromise = null;
		this.ensureKeyPair().catch(() => {});
		this.ensureAlarm().catch(() => {});
	}

	async ensureAlarm() {
		const current = await this.state.storage.getAlarm();
		if (!current) await this.state.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
	}

	// One sweep for every bounded collection. Durable Object storage has no
	// per-key expiry, so this alarm is the single source of truth for cleanup.
	async alarm() {
		const now = Date.now();
		const stale = [];
		const prefixes = ['bottle:', 'ban:', 'pause:', 'reportrl:', 'bottlerl:', 'bottleiprl:', 'claimrl:', 'report:', 'mb:', 'meta:', 'flow:', 'flowrl:', 'flowipl:', 'flowthread:', 'getrl:'];
		for (const prefix of prefixes) {
			const list = await this.state.storage.list({ prefix });
			for (const [key, v] of list) {
				if (prefix === 'report:') {
					if (v && now - (v.ts || 0) > 30 * 24 * 3600 * 1000) stale.push(key);
				} else if (prefix === 'pause:') {
					if (v && v.until !== 0 && Number(v.until) < now) stale.push(key);
				} else if (prefix === 'ban:') {
					if (!v || Number(v.until || v.ts || 0) < now) stale.push(key);
				} else if (prefix === 'mb:') {
					if (!v || now - (v.ts || 0) > MAILBOX_TTL_MS) stale.push(key);
				} else if (prefix === 'meta:') {
					const channel = key.slice(5);
					if (this.channels && this.channels[channel]) continue;
					const touched = Math.max(Number(v && v.emptySince) || 0, Number(v && v.createdAt) || 0);
					if (!v || !v.exists) {
						if (now - touched > 24 * 3600 * 1000) stale.push(key);
					} else if (v.ttlHours > 0 && v.emptySince
						&& now - v.emptySince > v.ttlHours * 3600 * 1000 + 7 * 24 * 3600 * 1000) {
						stale.push(key);
					}
				} else if (prefix === 'flow:') {
					if (!v || !v.c || now - (v.ts || 0) > FLOW_TTL_MS) stale.push(key);
				} else if (prefix === 'claimrl:') {
					if (!v || now - (v.ts || 0) > CLAIM_FAIL_WINDOW_MS) stale.push(key);
				} else if (prefix === 'flowrl:' || prefix === 'flowipl:' || prefix === 'flowthread:') {
					if (!v || now - (v.ts || 0) > FLOW_DAY_MS) stale.push(key);
				} else if (!v || now - (v.ts || Number(v)) > (prefix === 'bottle:' ? BOTTLE_TTL_MS : 60 * 1000)) {
					stale.push(key);
				}
			}
		}
		if (stale.length) await this.state.storage.delete(stale);
		await this.state.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
	}

	async ensureKeyPair() {
		if (this.keyPair) return;
		if (!this.keyInitPromise) {
			this.keyInitPromise = this.initRSAKeyPair()
				.catch((error) => {
					this.keyInitPromise = null;
					throw error;
				});
		}
		await this.keyInitPromise;
	}

	async initRSAKeyPair() {
		try {
			let stored = await this.state.storage.get('rsaKeyPair');
			if (!stored) {
				console.log('Generating new RSA keypair...');
				const keyPair = await crypto.subtle.generateKey(
					{
						name: 'RSASSA-PKCS1-v1_5',
						modulusLength: 2048,
						publicExponent: new Uint8Array([1, 0, 1]),
						hash: 'SHA-256'
					},
					true,
					['sign', 'verify']
				);

				const [publicKeyBuffer, privateKeyBuffer] = await Promise.all([
					crypto.subtle.exportKey('spki', keyPair.publicKey),
					crypto.subtle.exportKey('pkcs8', keyPair.privateKey)
				]);

				stored = {
					rsaPublic: btoa(String.fromCharCode(...new Uint8Array(publicKeyBuffer))),
					rsaPrivateData: Array.from(new Uint8Array(privateKeyBuffer)),
					createdAt: Date.now()
				};

				await this.state.storage.put('rsaKeyPair', stored);
				console.log('RSA key pair generated and stored');
			}

			if (stored.rsaPrivateData) {
				const privateKeyBuffer = new Uint8Array(stored.rsaPrivateData);
				stored.rsaPrivate = await crypto.subtle.importKey(
					'pkcs8',
					privateKeyBuffer,
					{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
					false,
					['sign']
				);
			}
			this.keyPair = stored;

			// The node identity is stable for the life of this Durable Object.
			// Old builds rotated the RSA key every 24h; browsers pin the first
			// fingerprint they see, so that silently locked out every returning
			// visitor. If a redeploy really creates a new identity, the owner can
			// explicitly re-trust it from the admin panel.
		} catch (error) {
			console.error('Error initializing RSA key pair:', error);
			throw error;
		}
	}

	// ---- HTTP: public endpoints and the admin API ---------------------------

	async fetch(request) {
		const url = new URL(request.url);

		if (url.pathname.startsWith('/api/')) {
			return this.handleApi(request, url);
		}

		const upgradeHeader = request.headers.get('Upgrade');
		if (!upgradeHeader || upgradeHeader !== 'websocket') {
			return new Response('Expected WebSocket Upgrade', { status: 426 });
		}

		await this.ensureKeyPair();
		if (!this.keyPair) {
			return new Response('Server key not ready', { status: 503 });
		}

		// A disabled node refuses new sockets outright.
		const node = await this.loadNode();
		if (node.disabled) {
			return new Response('This node has been disabled by its owner.', { status: 503 });
		}

		const ip = String(request.headers.get('x-node-ip') || 'unknown');
		if ((this.ipCounts[ip] || 0) >= MAX_CONN_PER_IP || Object.keys(this.clients).length >= MAX_CONN_TOTAL) {
			return new Response('Too many connections', { status: 429 });
		}

		const webSocketPair = new WebSocketPair();
		const [client, server] = Object.values(webSocketPair);

		this.handleSession(server, ip);

		return new Response(null, { status: 101, webSocket: client });
	}

	async handleApi(request, url) {
		const path = url.pathname;
		const method = request.method.toUpperCase();

		try {
			// Public: branding, so the page can render the owner's name.
			if (path === '/api/brand' && method === 'GET') {
				const brand = await this.loadBrand();
				return json({ ok: true, brand });
			}

			// Public: tag settings + the current day index for a tag.
			const tagMatch = path.match(/^\/api\/tag\/([A-Za-z0-9_-]{6,24})$/);
			if (tagMatch && method === 'GET') {
				const tag = await this.loadTag(tagMatch[1]);
				if (!tag || !tag.enabled) return json({ ok: false, error: 'not_found' }, 404);
				return json({
					ok: true,
					tag: {
						id: tag.id,
						mode: tag.mode,
						rotationHours: tag.rotationHours,
						validDays: tag.validDays,
						tzOffsetMinutes: tag.tzOffsetMinutes,
						rotateHour: tag.rotateHour,
						version: tag.version || 1,
						ownerPub: tag.ownerPub || '',
						openFrom: tag.openFrom === undefined ? null : tag.openFrom,
						openTo: tag.openTo === undefined ? null : tag.openTo,
						hoursOpen: isTagOpen(tag),
						dayIndex: currentDayIndex(tag),
						// Lets a client show "this link expires in N days".
						serverTime: Date.now()
					}
				});
			}

			// Public: encrypted table bottles. The Worker only ever sees
			// ciphertext and opaque device hashes.
			if (path === '/api/bottle' && method === 'GET') {
				return this.handleBottleGet(url, request);
			}
			if (path === '/api/bottle' && method === 'POST') {
				return this.handleBottlePost(request);
			}

			// Public: bottles that travel between tables. Same ciphertext-only
			// model as /api/bottle — the Worker never sees the group key.
			if (path === '/api/flow' && method === 'GET') {
				return this.handleFlowGet(url, request);
			}
			if (path === '/api/flow' && method === 'POST') {
				return this.handleFlowPost(request);
			}

			// Public: report a room. Metadata only — never message content.
			if (path === '/api/report' && method === 'POST') {
				return this.handleReport(request);
			}

			// Public: redeem a CLAIM_TOKEN once, in exchange for a random owner
			// secret. The token itself is never stored and stops working as soon
			// as the node has an owner.
			if (path === '/api/claim' && method === 'POST') {
				const body = await readJson(request);
				const rawIp = request.headers.get('x-node-ip') || request.headers.get('CF-Connecting-IP') || 'unknown';
				const claimIp = (sha256Hex('claim|' + String(rawIp)) || '').slice(0, 12);
				return this.handleClaim(body && body.token, claimIp);
			}

			// Public: does this node still need to be claimed? Used by the setup
			// page and the first-run banner. Deliberately says nothing else.
			if (path === '/api/status' && method === 'GET') {
				const node = await this.loadNode();
				return json({
					ok: true,
					claimed: !!node.ownerHash,
					claimMode: node.ownerHash ? null : this.claimMode(),
					disabled: !!node.disabled,
					allowPlainReports: !!node.allowPlainReports,
					serverKeyFingerprint: await this.keyFingerprint()
				});
			}

			// Everything below needs the owner secret.
			if (path.startsWith('/api/admin/')) {
				const secret = request.headers.get('x-owner-secret') || '';
				const node = await this.loadNode();
				if (!node.ownerHash || !safeEqual(sha256Hex(secret) || '', node.ownerHash)) {
					return json({ ok: false, error: 'forbidden' }, 403);
				}
				return this.handleAdmin(request, url, method, path);
			}

			return json({ ok: false, error: 'not_found' }, 404);
		} catch (error) {
			logEvent('api', error, 'error');
			return json({ ok: false, error: 'server_error' }, 500);
		}
	}

	async handleAdmin(request, url, method, path) {
		// GET /api/admin/state — everything the panel needs in one round trip.
		if (path === '/api/admin/state' && method === 'GET') {
			const [node, brand, tags, reports] = await Promise.all([
				this.loadNode(), this.loadBrand(), this.listTags(), this.listReports()
			]);
			return json({
				ok: true,
				node: { claimed: !!node.ownerHash, disabled: !!node.disabled, allowPlainReports: !!node.allowPlainReports },
				brand,
				tags,
				reports,
				serverKeyFingerprint: await this.keyFingerprint()
			});
		}

		if (path === '/api/admin/brand' && method === 'POST') {
			const body = await readJson(request);
			const brand = sanitizeBrand(body && body.brand, await this.loadBrand());
			await this.state.storage.put('brand', brand);
			return json({ ok: true, brand });
		}

		if (path === '/api/admin/tag' && method === 'POST') {
			const body = await readJson(request);
			if (!body || !isString(body.id) || !LIMITS.tagIdPattern.test(body.id)) {
				return json({ ok: false, error: 'bad_tag_id' }, 400);
			}
			if (await this.loadTag(body.id)) {
				return json({ ok: false, error: 'tag_exists' }, 409);
			}
			const tag = sanitizeTagInput(body, null);
			tag.id = body.id;
			tag.createdAt = Date.now();
			await this.state.storage.put('tag:' + tag.id, tag);
			return json({ ok: true, tag });
		}

		const tagUpdate = path.match(/^\/api\/admin\/tag\/([A-Za-z0-9_-]{6,24})$/);
		if (tagUpdate && method === 'PUT') {
			const existing = await this.loadTag(tagUpdate[1]);
			if (!existing) return json({ ok: false, error: 'not_found' }, 404);
			const body = await readJson(request);
			const tag = sanitizeTagInput(body || {}, existing);
			tag.id = existing.id;
			tag.createdAt = existing.createdAt;
			await this.state.storage.put('tag:' + tag.id, tag);
			return json({ ok: true, tag });
		}
		if (tagUpdate && method === 'DELETE') {
			await this.state.storage.delete('tag:' + tagUpdate[1]);
			return json({ ok: true });
		}
		const tagReset = path.match(/^\/api\/admin\/tag\/([A-Za-z0-9_-]{6,24})\/reset$/);
		if (tagReset && method === 'POST') {
			const existing = await this.loadTag(tagReset[1]);
			if (!existing) return json({ ok: false, error: 'not_found' }, 404);
			const tag = Object.assign({}, existing, {
				version: Math.min(LIMITS.versionMax, (Number(existing.version) || 1) + 1)
			});
			await this.state.storage.put('tag:' + tag.id, tag);
			return json({ ok: true, tag });
		}

		// Bottle moderation: the four levers required by the compliance plan.
		if (path === '/api/admin/bottles' && method === 'GET') {
			const tagFilter = String(url.searchParams.get('tag') || '');
			const list = await this.state.storage.list({ prefix: tagFilter ? 'bottle:' + tagFilter + ':' : 'bottle:' });
			const now = Date.now();
			const items = [];
			const stale = [];
			for (const [key, v] of list) {
				if (!v || !v.c || now - (v.ts || 0) > BOTTLE_TTL_MS) { stale.push(key); continue; }
				items.push({ tag: key.split(':')[1], id: v.id, ts: v.ts });
			}
			if (stale.length) await this.state.storage.delete(stale);
			items.sort((a, b) => b.ts - a.ts);
			return json({ ok: true, bottles: items.slice(0, 200) });
		}
		if (path === '/api/admin/bottle/delete' && method === 'POST') {
			const body = await readJson(request);
			const tag = String((body && body.tag) || '').slice(0, 24);
			const id = String((body && body.id) || '');
			if (!LIMITS.tagIdPattern.test(tag) || !/^[\w-]+$/.test(id)) return json({ ok: false, error: 'bad_request' }, 400);
			await this.state.storage.delete('bottle:' + tag + ':' + id);
			return json({ ok: true });
		}
		if (path === '/api/admin/bottle/ban' && method === 'POST') {
			const body = await readJson(request);
			const tag = String((body && body.tag) || '').slice(0, 24);
			const dh = String((body && body.dh) || '').slice(0, 64);
			if (!LIMITS.tagIdPattern.test(tag) || !/^[A-Za-z0-9_-]{8,64}$/.test(dh)) return json({ ok: false, error: 'bad_request' }, 400);
			await this.state.storage.put('ban:' + tag + ':' + dh, { ts: Date.now(), until: Date.now() + BAN_TTL_MS });
			return json({ ok: true });
		}
		if (path === '/api/admin/bottle/pause' && method === 'POST') {
			const body = await readJson(request);
			const tag = String((body && body.tag) || '').slice(0, 24);
			if (!LIMITS.tagIdPattern.test(tag)) return json({ ok: false, error: 'bad_request' }, 400);
			const until = (body && body.until) === 0 ? 0 : Date.now() + 24 * 3600 * 1000;
			await this.state.storage.put('pause:' + tag, { until });
			return json({ ok: true, until });
		}

		// Kill switch: disconnect everyone and refuse new connections.
		if (path === '/api/admin/disable' && method === 'POST') {
			const body = await readJson(request);
			const disabled = !!(body && body.disabled);
			const node = await this.loadNode();
			node.disabled = disabled;
			await this.state.storage.put('node', node);
			if (disabled) this.disconnectAll(4430, 'node_disabled');
			return json({ ok: true, disabled });
		}

		// Exact-text attachments on reports are OFF unless the owner turns them on.
		if (path === '/api/admin/reports/plain' && method === 'POST') {
			const body = await readJson(request);
			const node = await this.loadNode();
			node.allowPlainReports = !!(body && body.allow);
			await this.state.storage.put('node', node);
			return json({ ok: true, allowPlainReports: node.allowPlainReports });
		}

		if (path === '/api/admin/reports/clear' && method === 'POST') {
			const list = await this.state.storage.list({ prefix: 'report:' });
			if (list.size) await this.state.storage.delete([...list.keys()]);
			return json({ ok: true });
		}

		return json({ ok: false, error: 'not_found' }, 404);
	}

	// Reports store only what is needed to act: which room, when, and a coarse
	// caller address. Never the message text — the server cannot read it anyway,
	// and storing plaintext would break the product's core promise.
	async handleReport(request) {
		const body = await readJson(request);
		if (!body || !isString(body.room)) return json({ ok: false, error: 'bad_request' }, 400);

		const now = Date.now();
		const room = String(body.room).slice(0, 80);
		// Only fixed reason codes are stored by default. A reporter may opt in
		// to attach the exact text; that is the only plaintext path in the whole
		// product and the privacy policy says so explicitly.
		const reasonCode = String(body.reason || 'other');
		const REASONS = { harassment: 'harassment', advertising: 'advertising', illegal: 'illegal', other: 'other' };
		const reason = REASONS[reasonCode] || 'other';
		// Off by default: only when the node owner has switched it on is an
		// exact text accepted at all. Otherwise it is dropped here, even if a
		// hand-made request asks for it.
		const reportNode = await this.loadNode();
		const attached = (reportNode.allowPlainReports === true && body.attachPlain === true)
			? String(body.plain || '').trim().slice(0, REPORT_MAX_CHARS)
			: '';
		// A coarse address, not a full IP: enough to spot a pattern, not enough
		// to build a profile of the reporter.
		const ip = String(request.headers.get('CF-Connecting-IP') || 'unknown');
		const ipHash = (sha256Hex('report|' + ip) || '').slice(0, 12);

		// Rate limit per address so reports cannot be used to flood storage.
		const rlKey = 'reportrl:' + ipHash;
		const last = await this.state.storage.get(rlKey);
		if (last && now - last < 60 * 1000) {
			return json({ ok: false, error: 'rate_limited' }, 429);
		}
		await this.state.storage.put(rlKey, now);

		const id = String(now).padStart(14, '0') + '-' + (randomId(4) || 'x');
		await this.state.storage.put('report:' + id, { id, room, reason, plain: attached, ipHash, ts: now });

		// Keep the list bounded.
		const list = await this.state.storage.list({ prefix: 'report:' });
		if (list.size > REPORT_MAX) {
			const keys = [...list.keys()].sort();
			await this.state.storage.delete(keys.slice(0, list.size - REPORT_MAX));
		}

		this.notifyReport(room, reason);
		return json({ ok: true });
	}

	async listReports() {
		const list = await this.state.storage.list({ prefix: 'report:' });
		return [...list.entries()]
			.map(([, v]) => v)
			.sort((a, b) => (b.ts || 0) - (a.ts || 0))
			.slice(0, REPORT_MAX);
	}

	// ---- Node ownership ------------------------------------------------------

	// Redeem the deploy-time token for a brand new owner secret. Keeping the
	// token as the owner secret made it a permanent bearer credential; here it
	// is only ever compared with a hash and then discarded.
	// A spent token stays spent even if RESET_OWNER clears the node: to take a
	// node back the operator must set BOTH a new CLAIM_TOKEN and RESET_OWNER.
	claimMode() {
		const tok = String((this.env && this.env.CLAIM_TOKEN) || '').trim();
		if (tok) return isStrongClaimToken(tok) ? 'token' : 'weak';
		return String((this.env && this.env.ALLOW_UNCLAIMED) || '') === '1' ? 'open' : 'none';
	}

	async claimThrottled(ip) {
		const now = Date.now();
		const ipRec = await this.state.storage.get('claimrl:' + ip);
		if (ipRec && now - (ipRec.ts || 0) < CLAIM_FAIL_WINDOW_MS && (ipRec.n || 0) >= CLAIM_FAIL_MAX_PER_IP) return true;
		const totRec = await this.state.storage.get('claimrl:total');
		if (totRec && now - (totRec.ts || 0) < CLAIM_FAIL_WINDOW_MS && (totRec.n || 0) >= CLAIM_FAIL_MAX_TOTAL) return true;
		return false;
	}

	async claimFailed(ip) {
		const now = Date.now();
		for (const [k, max] of [['claimrl:' + ip, CLAIM_FAIL_MAX_PER_IP], ['claimrl:total', CLAIM_FAIL_MAX_TOTAL]]) {
			const cur = await this.state.storage.get(k);
			const fresh = !cur || now - (cur.ts || 0) >= CLAIM_FAIL_WINDOW_MS;
			const nextN = Math.min(max + 1, (fresh ? 0 : (cur.n || 0)) + 1);
			await this.state.storage.put(k, { n: nextN, ts: fresh ? now : cur.ts });
		}
	}

	async handleClaim(token, ip) {
		const claimToken = String((this.env && this.env.CLAIM_TOKEN) || '').trim();
		if (!claimToken) return json({ ok: false, error: 'claim_token_required' }, 403);
		if (!isStrongClaimToken(claimToken)) return json({ ok: false, error: 'claim_token_weak' }, 403);
		if (await this.claimThrottled(ip)) return json({ ok: false, error: 'too_many_attempts' }, 429);
		const supplied = String(token || '').trim();
		if (!supplied || !safeEqual(sha256Hex(claimToken) || '', sha256Hex(supplied) || '')) {
			await this.claimFailed(ip);
			return json({ ok: false, error: 'bad_claim_token' }, 403);
		}

		this.nodeLock = (this.nodeLock || Promise.resolve()).catch(() => null).then(async () => {
			const usedKey = sha256Hex('claim|' + claimToken);
			const used = (await this.state.storage.get('usedClaims')) || [];
			if (used.includes(usedKey)) return json({ ok: false, error: 'claim_token_used' }, 403);

			const node = await this.loadNode();
			if (node.ownerHash) return json({ ok: false, error: 'already_claimed' }, 409);

			const ownerSecret = randomId(24);
			node.ownerHash = sha256Hex(ownerSecret);
			node.claimMode = 'exchanged';
			await this.state.storage.put('node', node);
			used.push(usedKey);
			await this.state.storage.put('usedClaims', used.slice(-20));
			return json({ ok: true, ownerSecret });
		});
		return this.nodeLock;
	}

	async loadNode() {
		const reset = String((this.env && this.env.RESET_OWNER) || '');
		let node = await this.state.storage.get('node');
		if (!node || node.resetToken !== reset) {
			node = { ownerHash: null, resetToken: reset, disabled: false, createdAt: Date.now() };
			await this.state.storage.put('node', node);
		}
		if (node.disabled === undefined) node.disabled = false;
		return node;
	}

	// Claiming a fresh node used to be "whoever shows up first". That left a
	// window between deploy and the buyer's first room where a stranger could
	// take the node. Now a claim needs either:
	//   - CLAIM_TOKEN, a one-time token the deploy script generates and prints, or
	//   - nothing, but only if the operator explicitly opted out by setting
	//     ALLOW_UNCLAIMED=1 (kept for existing nodes so upgrades do not lock
	//     anyone out).
	async resolveOwner(secretHash) {
		this.nodeLock = (this.nodeLock || Promise.resolve()).catch(() => null).then(async () => {
			const node = await this.loadNode();
			if (!secretHash) return { isOwner: false, claimed: false, reason: 'no_secret' };
			if (node.ownerHash) {
				return { isOwner: safeEqual(node.ownerHash, secretHash), claimed: false, reason: 'known' };
			}

			const claimToken = String((this.env && this.env.CLAIM_TOKEN) || '').trim();
			let issuedOwnerSecret = null;
			let usedKey = null;
			if (claimToken && !isStrongClaimToken(claimToken)) {
				return { isOwner: false, claimed: false, reason: 'claim_token_weak' };
			}
			if (claimToken) {
				// The token is only redeemed, never stored. The real owner proof
				// is a fresh random secret generated here and handed back once
				// over the already-encrypted channel. Reusing the token as the
				// owner secret made it a permanent bearer credential.
				if (!safeEqual(sha256Hex(claimToken) || '', secretHash)) {
					return { isOwner: false, claimed: false, reason: 'bad_claim_token' };
				}
				usedKey = sha256Hex('claim|' + claimToken);
				const used = (await this.state.storage.get('usedClaims')) || [];
				if (used.includes(usedKey)) {
					return { isOwner: false, claimed: false, reason: 'claim_token_used' };
				}
				issuedOwnerSecret = randomId(24);
				node.ownerHash = sha256Hex(issuedOwnerSecret);
				node.claimMode = 'exchanged';
			} else if (String((this.env && this.env.ALLOW_UNCLAIMED) || '') !== '1') {
				// No token configured and no explicit opt-out: refuse to hand the
				// node to whoever arrived first.
				return { isOwner: false, claimed: false, reason: 'claim_token_required' };
			} else {
				// Legacy opt-in path: keep the old behaviour for nodes upgraded
				// from builds that had no exchange step.
				node.ownerHash = secretHash;
				node.claimMode = 'legacy';
			}

			await this.state.storage.put('node', node);
			if (usedKey) {
				const used = (await this.state.storage.get('usedClaims')) || [];
				used.push(usedKey);
				await this.state.storage.put('usedClaims', used.slice(-20));
			}
			return { isOwner: true, claimed: true, reason: 'claimed', issuedOwnerSecret };
		});
		return this.nodeLock;
	}

	async loadBrand() {
		const stored = await this.state.storage.get('brand');
		return Object.assign({}, DEFAULT_BRAND, stored || {});
	}

	async keyFingerprint() {
		try {
			if (!this.keyPair || !this.keyPair.rsaPublic) return null;
			const bytes = Uint8Array.from(atob(this.keyPair.rsaPublic), c => c.charCodeAt(0));
			const digest = await crypto.subtle.digest('SHA-256', bytes);
			return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
		} catch (error) {
			logEvent('keyFingerprint', error, 'error');
			return null;
		}
	}

	// ---- Tag registry --------------------------------------------------------

	async loadTag(tagId) {
		if (!isString(tagId) || !LIMITS.tagIdPattern.test(tagId)) return null;
		return (await this.state.storage.get('tag:' + tagId)) || null;
	}

	async listTags() {
		const list = await this.state.storage.list({ prefix: 'tag:' });
		return [...list.entries()]
			.map(([, v]) => v)
			.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
	}

	// ---- WebSocket session ---------------------------------------------------

	async handleSession(connection, ip = 'unknown') {
		connection.accept();

		await this.cleanupOldConnections();

		const clientId = generateClientId();
		if (!clientId || this.clients[clientId]) {
			this.closeConnection(connection);
			return;
		}

		logEvent('connection', clientId, 'debug');
		this.clients[clientId] = {
			connection: connection,
			seen: getTime(),
			ip: ip,
			limiter: createLimiter(getTime()),
			isOwner: false,
			deviceId: '',
			key: null,
			shared: null,
			channel: null,
			tagId: null
		};
		this.ipCounts[ip] = (this.ipCounts[ip] || 0) + 1;

		try {
			logEvent('sending-public-key', clientId, 'debug');
			this.sendMessage(connection, JSON.stringify({
				type: 'server-key',
				key: this.keyPair.rsaPublic
			}));
		} catch (error) {
			logEvent('sending-public-key', error, 'error');
		}

		connection.addEventListener('message', async (event) => {
			const message = event.data;

			if (!isString(message) || !this.clients[clientId]) {
				return;
			}

			const nowMs = getTime();
			this.clients[clientId].seen = nowMs;

			// Flood guard (see limiter.js): drop first, disconnect only on sustained abuse.
			const verdict = admit(this.clients[clientId].limiter, message.length, nowMs);
			if (verdict !== 'ok') {
				if (verdict === 'close') {
					logEvent('flood-close', clientId, 'info');
					this.closeConnection(connection, 1008, 'rate_limited');
				}
				return;
			}

			if (message === 'ping') {
				this.sendMessage(connection, 'pong');
				return;
			}

			logEvent('message', [clientId, typeof message === 'string' ? message.length : 0], 'debug');

			if (!this.clients[clientId].shared && message.length < 2048) {
				try {
					const keys = await crypto.subtle.generateKey(
						{ name: 'ECDH', namedCurve: 'P-384' },
						true,
						['deriveBits', 'deriveKey']
					);

					const publicKeyBuffer = await crypto.subtle.exportKey('raw', keys.publicKey);

					const signature = await crypto.subtle.sign(
						{ name: 'RSASSA-PKCS1-v1_5' },
						this.keyPair.rsaPrivate,
						publicKeyBuffer
					);

					const clientPublicKeyHex = message;
					if (!/^[0-9a-f]+$/.test(clientPublicKeyHex) || clientPublicKeyHex.length % 2 !== 0) {
						this.closeConnection(connection);
						return;
					}
					const clientPublicKeyBytes = new Uint8Array(clientPublicKeyHex.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));

					const clientPublicKey = await crypto.subtle.importKey(
						'raw',
						clientPublicKeyBytes,
						{ name: 'ECDH', namedCurve: 'P-384' },
						false,
						[]
					);

					const sharedSecretBits = await crypto.subtle.deriveBits(
						{ name: 'ECDH', public: clientPublicKey },
						keys.privateKey,
						384
					);
					this.clients[clientId].shared = new Uint8Array(sharedSecretBits).slice(8, 40);

					const response = Array.from(new Uint8Array(publicKeyBuffer))
						.map(b => b.toString(16).padStart(2, '0')).join('') +
						'|' + btoa(String.fromCharCode(...new Uint8Array(signature)));

					this.sendMessage(connection, response);
				} catch (error) {
					logEvent('message-key', [clientId, error], 'error');
					this.closeConnection(connection);
				}
				return;
			}

			if (this.clients[clientId].shared && message.length <= (8 * 1024 * 1024)) {
				this.processEncryptedMessage(clientId, message);
			}
		});

		connection.addEventListener('close', (event) => {
			logEvent('close', [clientId, event && event.code], 'debug');
			const entry = this.clients[clientId];
			if (!entry) return;
			const channel = entry.channel;
			this.dropClient(clientId);
			this.afterLeave(channel, clientId);
		});
	}

	dropClient(clientId) {
		const entry = this.clients[clientId];
		if (!entry) return null;
		delete this.clients[clientId];
		if (entry.ip) {
			this.ipCounts[entry.ip] = Math.max(0, (this.ipCounts[entry.ip] || 1) - 1);
			if (!this.ipCounts[entry.ip]) delete this.ipCounts[entry.ip];
		}
		return entry;
	}

	afterLeave(channel, clientId) {
		if (!channel || !this.channels[channel]) return;
		const members = this.channels[channel];
		const idx = members.indexOf(clientId);
		if (idx >= 0) members.splice(idx, 1);

		if (members.length === 0) {
			delete this.channels[channel];
			this.touchEmpty(channel);
			return;
		}

		try {
			this.broadcastMemberList(channel);
		} catch (error) {
			logEvent('close-list', [clientId, error], 'error');
		}
	}

	processEncryptedMessage(clientId, message) {
		let decrypted = null;

		try {
			decrypted = decryptMessage(message, this.clients[clientId].shared);

			// A failed tag check must not fall through to the action handlers.
			if (!decrypted || !isObject(decrypted) || !isString(decrypted.a)) {
				logEvent('message-unauthenticated', clientId, 'info');
				return;
			}

			logEvent('message-decrypted', [clientId, decrypted.a], 'debug');

			const action = decrypted.a;

			if (action === 'j') {
				this.handleJoinChannel(clientId, decrypted).catch((e) => logEvent('join', e, 'error'));
			} else if (action === 'c') {
				this.handleClientMessage(clientId, decrypted);
			} else if (action === 'w') {
				this.handleChannelMessage(clientId, decrypted);
			} else if (action === 'o') {
				this.handleOwnerOp(clientId, decrypted).catch((e) => logEvent('owner-op', e, 'error'));
			} else if (action === 'p') {
				this.handleMailboxPut(clientId, decrypted).catch((e) => logEvent('mailbox-put', e, 'error'));
			} else if (action === 'k') {
				this.handleMailboxAck(clientId, decrypted).catch((e) => logEvent('mailbox-ack', e, 'error'));
			}
		} catch (error) {
			logEvent('process-encrypted-message', [clientId, error], 'error');
		} finally {
			decrypted = null;
		}
	}

	// Join a room.
	//
	// Two ways in:
	//   1. A registered tag: the client sends the public tag id and the day index
	//      it derived. The server checks the registry, the day window, and that
	//      the room hash really is that tag's room — so a stranger who only knows
	//      the domain cannot open anything.
	//   2. A classic room name, which only the node owner may create. Visitors
	//      may join a room that already exists.
	async handleJoinChannel(clientId, decrypted) {
		const client = this.clients[clientId];
		if (!client || !isString(decrypted.p) || client.channel || client.joining) {
			return;
		}
		client.joining = true;
		const clearJoining = () => { client.joining = false; };

		const roomHash = decrypted.p;
		const rid = isString(decrypted.r) ? decrypted.r : '';
		const channel = rid ? roomHash + '.' + rid : roomHash;

		if (!/^[0-9a-f]{64}$/.test(roomHash) || (rid && !/^[0-9a-f]{64}$/.test(rid))) {
			clearJoining();
			this.denyJoin(clientId, 4400, 'bad_room');
			return;
		}

		const tagId = isString(decrypted.t) ? decrypted.t : '';
		const claimedDayIndex = (decrypted.i === undefined || decrypted.i === null) ? null : Number(decrypted.i);
		// Older stickers carry no &v= and are treated as version 1.
		const claimedVersion = (decrypted.v === undefined || decrypted.v === null) ? 1 : Number(decrypted.v);
		let tag = null;

		if (tagId) {
			tag = await this.loadTag(tagId);
			if (!this.clients[clientId]) return;
			if (!tag) {
				clearJoining();
				logEvent('join-tag-unknown', String(tagId).slice(0, 8), 'info');
				this.denyJoin(clientId, 4404, 'tag_unknown');
				return;
			}
			if (!tag.enabled) {
				clearJoining();
				this.denyJoin(clientId, 4405, 'tag_disabled');
				return;
			}
			// A "Reset link" bumps the version. A sticker printed before the
			// reset carries an older &v= and must no longer be accepted, even
			// if a modified client ignores its own version check.
			if (!Number.isInteger(claimedVersion) || claimedVersion < 1 || claimedVersion > 9999 ||
				claimedVersion !== (Number(tag.version) || 1)) {
				clearJoining();
				logEvent('join-tag-version', String(tagId).slice(0, 8), 'info');
				this.denyJoin(clientId, 4412, 'tag_link_reset');
				return;
			}
			// The room hash must be the one this tag maps to, otherwise anyone
			// could claim a tag id and open an arbitrary room under it.
			const expectedName = tagRoomName(tag.id, tag.mode === 'fixed' ? null : claimedDayIndex, tag.version);
			if (sha256Hex(expectedName) !== roomHash) {
				clearJoining();
				logEvent('join-tag-mismatch', String(tagId).slice(0, 8), 'info');
				this.denyJoin(clientId, 4404, 'tag_room_mismatch');
				return;
			}
			if (!isDayIndexValid(tag, claimedDayIndex)) {
				clearJoining();
				this.denyJoin(clientId, 4406, 'tag_expired');
				return;
			}
			if (!isTagOpen(tag, Date.now())) {
				clearJoining();
				this.denyJoin(clientId, 4407, 'tag_closed_hours');
				return;
			}
		}

		if (this.allowedRoomHashes && !this.allowedRoomHashes.has(roomHash)) {
			logEvent('message-join-denied', String(roomHash).slice(0, 8), 'info');
			clearJoining();
			this.denyJoin(clientId, 4403, 'room_not_allowed');
			return;
		}

		try {
			const meta = await this.loadMeta(channel);
			if (!this.clients[clientId]) return;

			const secret = isString(decrypted.s) && decrypted.s.length >= 16 && decrypted.s.length <= 64 ? decrypted.s : null;
			const secretHash = secret ? sha256Hex(secret) : null;

			const { isOwner, claimed, issuedOwnerSecret } = await this.resolveOwner(secretHash);
			if (!this.clients[clientId]) return;
			if (issuedOwnerSecret && this.clients[clientId].shared) {
				// Delivered once, encrypted with the per-connection channel key.
				const ownerWire = encryptMessage({ a: 'owner', p: issuedOwnerSecret }, this.clients[clientId].shared);
				if (ownerWire) this.sendMessage(this.clients[clientId].connection, ownerWire);
			}

			// A registered tag is a legitimate way in even for a visitor: the tag
			// itself is the credential. Everything else needs the room to exist.
			const viaTag = !!tag;

			if (!isOwner && !viaTag) {
				if (!meta.exists) {
					clearJoining();
					this.denyJoin(clientId, 4404, 'room_unknown');
					return;
				}
				if (meta.closed) {
					clearJoining();
					this.denyJoin(clientId, 4410, 'room_closed');
					return;
				}
				if (meta.ttlHours > 0 && meta.emptySince && Date.now() - meta.emptySince > meta.ttlHours * 3600 * 1000) {
					this.clearMailbox(channel);
					clearJoining();
					this.denyJoin(clientId, 4411, 'room_expired');
					return;
				}
			} else if (isOwner) {
				meta.exists = true;
				meta.closed = false;
			} else {
				// Visitor arriving through a tag: the room is created implicitly by
				// the tag, so mark it as existing for later visitors.
				meta.exists = true;
			}

			if (!this.channels[channel] && Object.keys(this.channels).length >= MAX_CHANNELS) {
				clearJoining();
				this.denyJoin(clientId, 4429, 'too_many_rooms');
				return;
			}

			const live = this.channels[channel] || [];
			if (tag && tag.maxMembers > 0 && live.length >= tag.maxMembers) {
				clearJoining();
				this.denyJoin(clientId, 4429, 'tag_full');
				return;
			}

			meta.emptySince = null;
			await this.saveMeta(channel, meta);
			if (!this.clients[clientId]) return;

			const wasEmpty = live.length === 0;

			client.channel = channel;
			client.isOwner = isOwner;
			client.justClaimed = claimed;
			client.tagId = tag ? tag.id : null;
			client.deviceId = isString(decrypted.d) ? decrypted.d.slice(0, 32) : '';

			if (wasEmpty) {
				this.channels[channel] = [clientId];
			} else {
				this.channels[channel].push(clientId);
			}

			clearJoining();
			this.broadcastMemberList(channel);
			this.notifyRoomEntry(channel);
			await this.deliverMailbox(clientId);
		} catch (error) {
			clearJoining();
			logEvent('message-join', [clientId, error], 'error');
		}
	}

	denyJoin(clientId, code, reason) {
		const client = this.clients[clientId];
		if (!client) return;
		this.closeConnection(client.connection, code, reason);
		this.dropClient(clientId);
	}

	// ---- Encrypted table bottles ---------------------------------------------

	async loadBottleTag(tagId) {
		const tag = await this.loadTag(tagId);
		if (!tag || !tag.enabled) return null;
		return tag;
	}

	// Fixed one-minute window counter. Returns true when the caller is over the
	// limit. Keys carry only hashes; the alarm sweep drops them after a minute.
	async overGetLimit(kind, rawKey, max) {
		const raw = String(rawKey || '');
		if (!raw || raw === 'unknown') return false;
		const now = Date.now();
		const key = 'getrl:' + kind + ':' + (sha256Hex('getrl|' + kind + '|' + raw) || '').slice(0, 16);
		const rl = (await this.state.storage.get(key)) || { n: 0, ts: now };
		if (now - (rl.ts || 0) > GET_WINDOW_MS) { rl.n = 0; rl.ts = now; }
		rl.n += 1;
		await this.state.storage.put(key, rl);
		return rl.n > max;
	}

	async handleBottleGet(url, request) {
		const tagId = String(url.searchParams.get('tag') || '').slice(0, 24);
		if (!LIMITS.tagIdPattern.test(tagId)) return json({ ok: false, error: 'bad_tag' }, 400);
		if (request) {
			const ip = String(request.headers.get('x-node-ip') || '').slice(0, 64);
			const dhRaw = String(url.searchParams.get('dh') || '').slice(0, 64);
			if (await this.overGetLimit('bottle-ip', ip, GET_PER_IP_MIN)
				|| await this.overGetLimit('bottle-dh', dhRaw, GET_PER_DEVICE_MIN)) {
				return json({ ok: false, error: 'rate_limited' }, 429);
			}
		}
		if (!await this.loadBottleTag(tagId)) return json({ ok: false, error: 'not_found' }, 404);
		const dh = String(url.searchParams.get('dh') || '').slice(0, 64);
		const list = await this.state.storage.list({ prefix: 'bottle:' + tagId + ':' });
		const now = Date.now();
		const items = [];
		const stale = [];
		for (const [key, v] of list) {
			if (!v || !v.c || now - (v.ts || 0) > BOTTLE_TTL_MS) { stale.push(key); continue; }
			if (dh && v.dh === dh) continue;
			items.push({ id: v.id, c: v.c, ts: v.ts });
		}
		if (stale.length) await this.state.storage.delete(stale);
		items.sort((a, b) => b.ts - a.ts);
		return json({ ok: true, bottles: items.slice(0, BOTTLE_MAX_PER_TAG) });
	}

	async handleBottlePost(request) {
		const body = await readJson(request);
		const tagId = String((body && body.tag) || '').slice(0, 24);
		const cipher = String((body && body.c) || '');
		const dh = String((body && body.dh) || '').slice(0, 64);
		if (!LIMITS.tagIdPattern.test(tagId)) return json({ ok: false, error: 'bad_tag' }, 400);
		if (!cipher || cipher.length > BOTTLE_MAX_CIPHER_CHARS) return json({ ok: false, error: 'too_long' }, 400);
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(dh)) return json({ ok: false, error: 'bad_device' }, 400);

		const tag = await this.loadBottleTag(tagId);
		if (!tag) return json({ ok: false, error: 'not_found' }, 404);
		const pause = await this.state.storage.get('pause:' + tagId);
		if (pause && (pause.until === 0 || Number(pause.until) > Date.now())) {
			return json({ ok: false, error: 'paused' }, 403);
		}
		if (await this.state.storage.get('ban:' + tagId + ':' + dh)) {
			return json({ ok: false, error: 'banned' }, 403);
		}

		const now = Date.now();
		const rawIp = request.headers.get('x-node-ip') || request.headers.get('CF-Connecting-IP') || 'unknown';
		const ipHash = (sha256Hex('bottle|' + String(rawIp)) || '').slice(0, 12);
		const ipKey = 'bottleiprl:' + ipHash + ':' + tagId;
		const lastIp = await this.state.storage.get(ipKey);
		if (lastIp && now - (lastIp.ts || 0) < BOTTLE_IP_RL_MS) return json({ ok: false, error: 'rate_limited' }, 429);
		await this.state.storage.put(ipKey, { ts: now });

		const rlKey = 'bottlerl:' + dh + ':' + tagId;
		const last = await this.state.storage.get(rlKey);
		if (last && now - last < BOTTLE_RL_MS) return json({ ok: false, error: 'rate_limited' }, 429);
		// Durable Object storage has no KV-style expirationTtl; the 6-hour
		// alarm below is the single cleanup path for every prefixed key.
		await this.state.storage.put(rlKey, now);

		const list = await this.state.storage.list({ prefix: 'bottle:' + tagId + ':' });
		const stale = [];
		let count = 0;
		let fromThisIp = 0;
		for (const [key, v] of list) {
			if (!v || now - (v.ts || 0) > BOTTLE_TTL_MS) stale.push(key);
			else { count++; if (v.ih === ipHash) fromThisIp++; }
		}
		if (stale.length) await this.state.storage.delete(stale);
		if (fromThisIp >= BOTTLE_IP_MAX_PER_TAG) return json({ ok: false, error: 'rate_limited' }, 429);
		if (count >= BOTTLE_MAX_PER_TAG) return json({ ok: false, error: 'full' }, 403);

		const id = String(now).padStart(14, '0') + '-' + (randomId(4) || 'x');
		await this.state.storage.put('bottle:' + tagId + ':' + id, { id, c: cipher, ts: now, dh, ih: ipHash });
		return json({ ok: true, id });
	}

	// ---- Bottles that travel between tables --------------------------------

	async checkTagAccess(tagId, dh) {
		const tag = await this.loadBottleTag(tagId);
		if (!tag) return { ok: false, status: 404, error: 'not_found' };
		const pause = await this.state.storage.get('pause:' + tagId);
		if (pause && (pause.until === 0 || Number(pause.until) > Date.now())) {
			return { ok: false, status: 403, error: 'paused' };
		}
		if (!isTagOpen(tag, Date.now())) {
			return { ok: false, status: 403, error: 'closed_hours' };
		}
		if (dh && await this.state.storage.get('ban:' + tagId + ':' + dh)) {
			return { ok: false, status: 403, error: 'banned' };
		}
		return { ok: true, tag };
	}

	async pickFlowTarget(fromTagId) {
		const list = await this.state.storage.list({ prefix: 'tag:' });
		const pool = [];
		for (const [key, tag] of list) {
			const id = key.slice(4);
			if (!tag || tag.enabled === false || id === fromTagId) continue;
			if (!LIMITS.tagIdPattern.test(id)) continue;
			if (!isTagOpen(tag, Date.now())) continue;
			const pause = await this.state.storage.get('pause:' + id);
			if (pause && (pause.until === 0 || Number(pause.until) > Date.now())) continue;
			pool.push(id);
		}
		if (!pool.length) return null;
		return pool[Math.floor(Math.random() * pool.length)];
	}

	async handleFlowGet(url, request) {
		const tagId = String(url.searchParams.get('tag') || '').slice(0, 24);
		const dh = String(url.searchParams.get('dh') || '').slice(0, 64);
		if (!LIMITS.tagIdPattern.test(tagId)) return json({ ok: false, error: 'bad_tag' }, 400);
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(dh)) return json({ ok: false, error: 'bad_device' }, 400);
		if (request) {
			const ip = String(request.headers.get('x-node-ip') || '').slice(0, 64);
			if (await this.overGetLimit('flow-ip', ip, GET_PER_IP_MIN)
				|| await this.overGetLimit('flow-dh', dh, GET_PER_DEVICE_MIN)) {
				return json({ ok: false, error: 'rate_limited' }, 429);
			}
		}
		const access = await this.checkTagAccess(tagId, dh);
		if (!access.ok) return json({ ok: false, error: access.error }, access.status);
		const now = Date.now();
		const list = await this.state.storage.list({ prefix: 'flow:' + tagId + ':' });
		const items = [];
		const stale = [];
		for (const [key, v] of list) {
			if (!v || !v.c || now - (v.ts || 0) > FLOW_TTL_MS) { stale.push(key); continue; }
			if (v.dh === dh) continue; // a table never sees its own bottle come back
			// `from` only tells a reply where to land; the client never renders it.
			items.push({ id: v.id, tid: v.tid || v.id, c: v.c, r: Number(v.r) || 1, from: v.from || '' });
		}
		if (stale.length) await this.state.storage.delete(stale);
		items.sort((a, b) => String(b.id).localeCompare(String(a.id)));
		return json({ ok: true, bottles: items.slice(0, FLOW_MAX_PER_TAG) });
	}

	async handleFlowPost(request) {
		const body = await readJson(request);
		const from = String((body && body.from) || '').slice(0, 24);
		const to = String((body && body.to) || '').slice(0, 24);
		const cipher = String((body && body.c) || '');
		const dh = String((body && body.dh) || '').slice(0, 64);
		const rawRound = body && body.r !== undefined ? Number(body.r) : 1;
		if (!Number.isInteger(rawRound) || rawRound < 1 || rawRound > FLOW_MAX_ROUND) {
			return json({ ok: false, error: 'bad_round' }, 400);
		}
		const round = rawRound;
		if (!LIMITS.tagIdPattern.test(from)) return json({ ok: false, error: 'bad_tag' }, 400);
		if (!cipher || cipher.length > BOTTLE_MAX_CIPHER_CHARS) return json({ ok: false, error: 'too_long' }, 400);
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(dh)) return json({ ok: false, error: 'bad_device' }, 400);
		const fromAccess = await this.checkTagAccess(from, dh);
		if (!fromAccess.ok) return json({ ok: false, error: fromAccess.error }, fromAccess.status);
		if (round > 1 && (!to || !LIMITS.tagIdPattern.test(to))) {
			return json({ ok: false, error: 'no_target' }, 400);
		}

		const now = Date.now();
		const rlKey = 'flowrl:' + dh;
		const rl = (await this.state.storage.get(rlKey)) || { n: 0, ts: now };
		if (now - (rl.ts || 0) > FLOW_DAY_MS) { rl.n = 0; rl.ts = now; }
		if (rl.n >= FLOW_PER_DEVICE_DAY) return json({ ok: false, error: 'rate_limited' }, 429);

		const rawIp = String(request.headers.get('x-node-ip') || '').slice(0, 64);
		let ipRl = null;
		let ipKey = '';
		if (rawIp && rawIp !== 'unknown') {
			const ipHash = (sha256Hex('flowip|' + rawIp) || '').slice(0, 16);
			ipKey = 'flowipl:' + ipHash;
			ipRl = (await this.state.storage.get(ipKey)) || { n: 0, ts: now };
			if (now - (ipRl.ts || 0) > FLOW_DAY_MS) { ipRl.n = 0; ipRl.ts = now; }
			if (ipRl.n >= FLOW_PER_IP_DAY) return json({ ok: false, error: 'rate_limited' }, 429);
		}

		let target = to;
		if (!target) target = await this.pickFlowTarget(from);
		if (!target || !LIMITS.tagIdPattern.test(target) || target === from) {
			return json({ ok: false, error: 'no_target' }, 404);
		}
		const toAccess = await this.checkTagAccess(target, null);
		if (!toAccess.ok) return json({ ok: false, error: 'no_target' }, 404);

		const pair = [from, target].sort();
		const reqTid = String((body && body.tid) || '').slice(0, 40);
		const id = String(now).padStart(14, '0') + '-' + (randomId(4) || 'x');
		const tid = round === 1 ? id : reqTid;

		let threadKey = '';
		let thread = null;
		if (round > 1) {
			if (!tid || !/^[0-9]{14}-[A-Za-z0-9_-]{1,16}$/.test(tid)) {
				return json({ ok: false, error: 'no_thread' }, 400);
			}
			threadKey = 'flowthread:' + tid;
			thread = await this.state.storage.get(threadKey);
			if (!thread || now - (thread.ts || 0) > FLOW_DAY_MS || thread.n < 1) {
				return json({ ok: false, error: 'no_thread' }, 400);
			}
			if (!Array.isArray(thread.pair) || thread.pair[0] !== pair[0] || thread.pair[1] !== pair[1]) {
				return json({ ok: false, error: 'bad_direction' }, 403);
			}
			if (thread.n >= FLOW_MAX_ROUND) return json({ ok: false, error: 'round_full' }, 403);
			if (round !== thread.n + 1) return json({ ok: false, error: 'bad_round' }, 400);
			if (thread.lastFrom && thread.lastFrom === from) return json({ ok: false, error: 'bad_direction' }, 403);
		} else {
			threadKey = 'flowthread:' + tid;
			thread = { n: 0, ts: now, pair, lastFrom: '' };
		}

		const list = await this.state.storage.list({ prefix: 'flow:' + target + ':' });
		const stale = [];
		let count = 0;
		for (const [key, v] of list) {
			if (!v || now - (v.ts || 0) > FLOW_TTL_MS) stale.push(key); else count++;
		}
		if (stale.length) await this.state.storage.delete(stale);
		if (count >= FLOW_MAX_PER_TAG) return json({ ok: false, error: 'full' }, 403);

		await this.state.storage.put(rlKey, { n: rl.n + 1, ts: rl.ts || now });
		if (ipKey && ipRl) await this.state.storage.put(ipKey, { n: ipRl.n + 1, ts: ipRl.ts || now });
		await this.state.storage.put(threadKey, { n: thread.n + 1, ts: thread.ts || now, pair, lastFrom: from });
		await this.state.storage.put('flow:' + target + ':' + id, { id, tid, c: cipher, from, dh, ts: now, r: round });
		return json({ ok: true, id, tid, to: target });
	}

	// ---- Room settings -------------------------------------------------------

	async loadMeta(channel) {
		const stored = await this.state.storage.get('meta:' + channel);
		return Object.assign({
			exists: false, closed: false, noShare: false, ttlHours: 0,
			emptySince: null, createdAt: Date.now()
		}, stored || {});
	}

	async saveMeta(channel, meta) {
		await this.state.storage.put('meta:' + channel, meta);
	}

	touchEmpty(channel) {
		this.loadMeta(channel).then((meta) => {
			if (!meta.exists) return;
			meta.emptySince = Date.now();
			return this.saveMeta(channel, meta);
		}).catch((e) => logEvent('touch-empty', e, 'error'));
	}

	// Owner actions. The secret is re-checked on every call.
	async handleOwnerOp(clientId, d) {
		const client = this.clients[clientId];
		if (!client || !client.channel || !isString(d.k)) return;
		const channel = client.channel;
		const meta = await this.loadMeta(channel);
		const node = await this.loadNode();
		if (!node.ownerHash || !isString(d.s) || !safeEqual(sha256Hex(d.s) || '', node.ownerHash)) return;

		if (d.k === 'noshare') {
			meta.noShare = !!d.v;
			await this.saveMeta(channel, meta);
			this.broadcastMemberList(channel);
		} else if (d.k === 'ttl') {
			// Any whole number of hours in range, so the buyer is not limited to
			// four preset choices.
			const v = Math.round(Number(d.v));
			if (!Number.isFinite(v) || v < TTL_MIN_HOURS || v > TTL_MAX_HOURS) return;
			meta.ttlHours = v;
			await this.saveMeta(channel, meta);
			this.broadcastMemberList(channel);
		} else if (d.k === 'close') {
			meta.closed = true;
			await this.saveMeta(channel, meta);
			this.clearMailbox(channel);
			const members = (this.channels[channel] || []).slice();
			delete this.channels[channel];
			for (const id of members) {
				const c = this.clients[id];
				if (c) {
					this.closeConnection(c.connection, 4410, 'room_closed');
					this.dropClient(id);
				}
			}
		}
	}

	// ---- Offline messages ----------------------------------------------------

	async handleMailboxPut(clientId, d) {
		const client = this.clients[clientId];
		if (!client || !client.channel) return;
		const channel = client.channel;
		const reply = (ok, e, i) => {
			const wire = encryptMessage({ a: 'q', ok, e: e || null, i: i || null, r: d.i || null }, client.shared);
			if (wire) this.sendMessage(client.connection, wire);
		};

		if (!isString(d.m) || d.m.length > MAILBOX_MAX_CHARS) return reply(false, 'size');
		const others = (this.channels[channel] || []).filter((id) => id !== clientId && this.isClientInChannel(this.clients[id], channel));
		if (others.length) return reply(false, 'online');

		const now = Date.now();
		const list = await this.state.storage.list({ prefix: 'mb:' + channel + ':' });
		const stale = [];
		let count = 0;
		for (const [key, v] of list) {
			if (!v || now - v.ts > MAILBOX_TTL_MS) stale.push(key); else count++;
		}
		if (stale.length) await this.state.storage.delete(stale);
		if (count >= MAILBOX_MAX) return reply(false, 'full');

		const id = String(now).padStart(14, '0') + '-' + generateClientId().slice(0, 8);
		await this.state.storage.put('mb:' + channel + ':' + id, { id, d: client.deviceId || '', m: d.m, ts: now });
		reply(true, null, id);
		this.notifyMailbox(channel);
	}

	async deliverMailbox(clientId) {
		const client = this.clients[clientId];
		if (!client || !client.channel) return;
		const now = Date.now();
		const list = await this.state.storage.list({ prefix: 'mb:' + client.channel + ':' });
		const items = [];
		const stale = [];
		for (const [key, v] of list) {
			if (!v || now - v.ts > MAILBOX_TTL_MS) { stale.push(key); continue; }
			if (v.d && v.d === client.deviceId) continue;
			items.push({ i: v.id, m: v.m, t: v.ts });
		}
		if (stale.length) await this.state.storage.delete(stale);
		if (items.length && this.clients[clientId]) {
			const wire = encryptMessage({ a: 'b', p: items }, client.shared);
			if (wire) this.sendMessage(client.connection, wire);
		}
	}

	async handleMailboxAck(clientId, d) {
		const client = this.clients[clientId];
		if (!client || !client.channel || !isArray(d.p)) return;
		const keys = d.p.slice(0, 50)
			.filter((id) => isString(id) && /^[0-9]{14}-[0-9a-f]{8}$/.test(id))
			.map((id) => 'mb:' + client.channel + ':' + id);
		if (keys.length) await this.state.storage.delete(keys);
	}

	clearMailbox(channel) {
		this.state.storage.list({ prefix: 'mb:' + channel + ':' })
			.then((list) => list.size ? this.state.storage.delete([...list.keys()]) : null)
			.catch((e) => logEvent('clear-mailbox', e, 'error'));
	}

	// ---- Notifications -------------------------------------------------------
	// Only room-hash prefixes and metadata are ever sent. Never a password,
	// never message content.

	notifyMailbox(channel) {
		const hookUrl = this.env && this.env.NOTIFY_WEBHOOK_URL;
		if (!hookUrl) return;
		const key = 'm:' + channel;
		const now = Date.now();
		if (now - (this.lastNotifyAt[key] || 0) < NOTIFY_COOLDOWN_MS) return;
		this.lastNotifyAt[key] = now;
		try {
			const task = fetch(hookUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ content: `Someone left a message in room #${String(channel).slice(0, 8)}` })
			}).catch(() => null);
			if (this.state && typeof this.state.waitUntil === 'function') this.state.waitUntil(task);
		} catch (error) {
			logEvent('notify-mailbox', error, 'error');
		}
	}

	notifyRoomEntry(channel) {
		const hookUrl = this.env && this.env.NOTIFY_WEBHOOK_URL;
		if (!hookUrl) return;
		const now = Date.now();
		if (now - (this.lastNotifyAt[channel] || 0) < NOTIFY_COOLDOWN_MS) return;
		this.lastNotifyAt[channel] = now;
		try {
			const task = fetch(hookUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ content: `Someone tapped your NFC tag and joined room #${String(channel).slice(0, 8)}` })
			}).catch(() => null);
			if (this.state && typeof this.state.waitUntil === 'function') this.state.waitUntil(task);
		} catch (error) {
			logEvent('notify-room-entry', error, 'error');
		}
	}

	notifyReport(room, reason) {
		const hookUrl = this.env && this.env.REPORT_WEBHOOK_URL;
		if (!hookUrl) return;
		try {
			const task = fetch(hookUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					content: `Abuse report for room #${String(room).slice(0, 8)}`,
					reason: String(reason || '').slice(0, 200)
				})
			}).catch(() => null);
			if (this.state && typeof this.state.waitUntil === 'function') this.state.waitUntil(task);
		} catch (error) {
			logEvent('notify-report', error, 'error');
		}
	}

	// ---- Message relay -------------------------------------------------------

	handleClientMessage(clientId, decrypted) {
		if (!isString(decrypted.p) || !isString(decrypted.c) || !this.clients[clientId].channel) {
			return;
		}

		try {
			const channel = this.clients[clientId].channel;
			const targetClient = this.clients[decrypted.c];

			if (this.isClientInChannel(targetClient, channel)) {
				const messageObj = { a: 'c', p: decrypted.p, c: clientId };
				const encrypted = encryptMessage(messageObj, targetClient.shared);
				if (!encrypted) return;
				this.sendMessage(targetClient.connection, encrypted);
				messageObj.p = null;
			}
		} catch (error) {
			logEvent('message-client', [clientId, error], 'error');
		}
	}

	handleChannelMessage(clientId, decrypted) {
		if (!isObject(decrypted.p) || !this.clients[clientId].channel) {
			return;
		}

		try {
			const channel = this.clients[clientId].channel;
			const validMembers = Object.keys(decrypted.p).filter(member => {
				const targetClient = this.clients[member];
				return isString(decrypted.p[member]) && this.isClientInChannel(targetClient, channel);
			});

			for (const member of validMembers) {
				const targetClient = this.clients[member];
				const messageObj = { a: 'c', p: decrypted.p[member], c: clientId };
				const encrypted = encryptMessage(messageObj, targetClient.shared);
				if (!encrypted) continue;
				this.sendMessage(targetClient.connection, encrypted);
				messageObj.p = null;
			}
		} catch (error) {
			logEvent('message-channel', [clientId, error], 'error');
		}
	}

	broadcastMemberList(channel) {
		try {
			const members = this.channels[channel];
			if (!members) return;

			this.loadMeta(channel).then(async (meta) => {
				const live = this.channels[channel];
				if (!live) return;

				// Tag details, so the client can show the tag label and its expiry.
				let tagInfo = null;
				const sample = live.map(id => this.clients[id]).find(c => c && c.tagId);
				if (sample) {
					const tag = await this.loadTag(sample.tagId);
					if (tag) {
						tagInfo = {
							id: tag.id,
							label: tag.label,
							mode: tag.mode,
							validDays: tag.validDays,
							dayIndex: currentDayIndex(tag)
						};
					}
				}

				for (const member of live) {
					const client = this.clients[member];
					if (this.isClientInChannel(client, channel)) {
						const messageObj = {
							a: 'l',
							p: live.filter((value) => value !== member),
							s: member,
							ow: !!client.isOwner,
							nc: !!client.justClaimed,
							ns: !!meta.noShare,
							ttl: meta.ttlHours || 0,
							tg: tagInfo
						};
						const encrypted = encryptMessage(messageObj, client.shared);
						if (encrypted) this.sendMessage(client.connection, encrypted);
					}
				}
			}).catch((error) => logEvent('broadcast-member-list', error, 'error'));
		} catch (error) {
			logEvent('broadcast-member-list', error, 'error');
		}
	}

	isClientInChannel(client, channel) {
		return (
			client &&
			client.connection &&
			client.shared &&
			client.channel &&
			client.channel === channel
		) ? true : false;
	}

	sendMessage(connection, message) {
		try {
			if (connection.readyState === 1) {
				connection.send(message);
			}
		} catch (error) {
			logEvent('sendMessage', error, 'error');
		}
	}

	closeConnection(connection, code, reason) {
		try {
			if (code) connection.close(code, reason || '');
			else connection.close();
		} catch (error) {
			logEvent('closeConnection', error, 'error');
		}
	}

	disconnectAll(code, reason) {
		for (const clientId of Object.keys(this.clients)) {
			const entry = this.clients[clientId];
			if (!entry) continue;
			try { this.closeConnection(entry.connection, code, reason); } catch (e) { /* ignore */ }
			this.dropClient(clientId);
		}
		this.channels = {};
	}

	async cleanupOldConnections() {
		const seenThreshold = getTime() - this.config.seenTimeout;
		const clientsToRemove = [];

		for (const clientId in this.clients) {
			if (this.clients[clientId].seen < seenThreshold) {
				clientsToRemove.push(clientId);
			}
		}

		for (const clientId of clientsToRemove) {
			try {
				logEvent('connection-seen', clientId, 'debug');
				const entry = this.clients[clientId];
				if (entry && entry.channel && this.channels[entry.channel]) {
					const members = this.channels[entry.channel];
					const idx = members.indexOf(clientId);
					if (idx >= 0) members.splice(idx, 1);
					if (members.length === 0) delete this.channels[entry.channel];
				}
				if (entry) entry.connection.close();
				this.dropClient(clientId);
				if (entry && entry.channel && this.channels[entry.channel] === undefined) this.touchEmpty(entry.channel);
			} catch (error) {
				logEvent('connection-seen', error, 'error');
			}
		}

		return clientsToRemove.length;
	}
}
