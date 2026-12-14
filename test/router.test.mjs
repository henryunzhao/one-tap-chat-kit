// Goes through the real front Worker (default export) into a real ChatRoom, so
// anything the router does or forgets to do (header handling, method checks)
// is part of what is tested. 4.3.8 shipped read limits that only held when the
// test wrote the IP header by hand; this file exists so that cannot happen again.

import assert from 'node:assert/strict';
import worker, { ChatRoom } from '../worker/index.js';

function makeStorage() {
	const map = new Map();
	return {
		map,
		async get(k) { return map.get(k); },
		async put(k, v) { map.set(k, v); },
		async delete(k) { for (const key of [].concat(k)) map.delete(key); },
		async list({ prefix = '' } = {}) {
			const out = new Map();
			for (const [k, v] of map) if (k.startsWith(prefix)) out.set(k, v);
			return out;
		},
		async getAlarm() { return null; },
		async setAlarm() {}
	};
}

function setup() {
	const storage = makeStorage();
	const state = { storage, blockConcurrencyWhile: fn => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
	const room = new ChatRoom(state, {});
	const seen = [];
	const env = {
		CHAT_ROOM: {
			idFromName: () => 'id',
			get: () => ({ fetch: req => { seen.push(req.headers.get('x-node-ip')); return room.fetch(req); } })
		},
		ASSETS: { fetch: async () => new Response('asset') }
	};
	return { env, storage, seen, room };
}

const call = (env, path, { method = 'GET', ip = '198.51.100.10', spoof, body } = {}) => {
	const headers = { 'CF-Connecting-IP': ip };
	if (spoof) headers['x-node-ip'] = spoof;
	return worker.fetch(new Request('https://node.test' + path, { method, headers, body }), env, {});
};

let passed = 0, failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '  ' + (e && e.message ? e.message : e)); }
}

console.log('\nRouter (front Worker -> ChatRoom)');

await test('every API method reaches the room with the Cloudflare address', async () => {
	const { env, seen } = setup();
	await call(env, '/api/status');
	await call(env, '/api/flow?tag=abcdefgh&dh=device-aaaaaaaa');
	await call(env, '/api/bottle?tag=abcdefgh');
	await call(env, '/api/bottle', { method: 'POST', body: '{}' });
	assert.ok(seen.length >= 4);
	for (const v of seen) assert.equal(v, '198.51.100.10');
});

await test('a browser-supplied x-node-ip is overwritten, never trusted', async () => {
	const { env, seen } = setup();
	await call(env, '/api/flow?tag=abcdefgh&dh=device-aaaaaaaa', { spoof: '203.0.113.99' });
	await call(env, '/api/bottle', { method: 'POST', spoof: '203.0.113.99', body: '{}' });
	for (const v of seen) assert.equal(v, '198.51.100.10');
});

await test('flow GET: rotating device ids from one address still hits the address limit', async () => {
	const { env } = setup();
	let blocked = 0, first = -1;
	for (let i = 0; i < 120; i++) {
		const res = await call(env, '/api/flow?tag=abcdefgh&dh=rotating-' + String(i).padStart(6, '0'));
		if (res.status === 429) { blocked++; if (first < 0) first = i; }
	}
	assert.ok(blocked > 0, 'no request was limited');
	assert.equal(first, 90, 'limit should start after 90 requests, started at ' + first);
});

await test('bottle GET: the address limit holds when no device id is sent', async () => {
	const { env } = setup();
	let last = 0;
	for (let i = 0; i < 95; i++) last = (await call(env, '/api/bottle?tag=abcdefgh')).status;
	assert.equal(last, 429);
});

await test('spoofing a victim address cannot lock the victim out', async () => {
	const { env } = setup();
	for (let i = 0; i < 100; i++) await call(env, '/api/bottle?tag=abcdefgh', { ip: '198.51.100.66', spoof: '203.0.113.77' });
	const attacker = await call(env, '/api/bottle?tag=abcdefgh', { ip: '198.51.100.66' });
	const victim = await call(env, '/api/bottle?tag=abcdefgh', { ip: '203.0.113.77' });
	assert.equal(attacker.status, 429);
	assert.notEqual(victim.status, 429);
});

await test('two different addresses are counted separately', async () => {
	const { env } = setup();
	for (let i = 0; i < 100; i++) await call(env, '/api/bottle?tag=abcdefgh', { ip: '198.51.100.1' });
	const other = await call(env, '/api/bottle?tag=abcdefgh', { ip: '198.51.100.2' });
	assert.notEqual(other.status, 429);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('ALL PASS: router');
