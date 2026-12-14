// Covers the 4.3.2 hardening: plaintext reports off by default, address hashing
// for table bottles, body-size cap, security headers and the image allow-list.

import assert from 'node:assert/strict';
import worker, { ChatRoom } from '../worker/index.js';
import { safeImageSrc } from '../client/js/util.string.js';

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
function room() {
	const storage = makeStorage();
	return { room: new ChatRoom({ storage, blockConcurrencyWhile: fn => fn() }, {}), storage };
}
const report = (r, body, ip = '203.0.113.7') => r.handleReport(new Request('https://x.test/api/report', {
	method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: JSON.stringify(body)
}));

let passed = 0, failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '  ' + (e && e.message ? e.message : e)); }
}
console.log('\nHardening (4.3.2)');

await test('report text is dropped while the owner switch is off', async () => {
	const { room: r, storage } = room();
	const res = await report(r, { room: 'Lobby', reason: 'other', attachPlain: true, plain: 'secret words' });
	assert.equal(res.status, 200);
	const rows = [...(await storage.list({ prefix: 'report:' })).values()];
	assert.equal(rows.length, 1);
	assert.equal(rows[0].plain, '', 'no plaintext may be stored by default');
});

await test('report text is kept only after the owner allows it', async () => {
	const { room: r, storage } = room();
	const node = await r.loadNode();
	node.allowPlainReports = true;
	await storage.put('node', node);
	await report(r, { room: 'Lobby', reason: 'other', attachPlain: true, plain: 'secret words' });
	const rows = [...(await storage.list({ prefix: 'report:' })).values()];
	assert.equal(rows[0].plain, 'secret words');
});

await test('table bottles never store the raw address', async () => {
	const { room: r, storage } = room();
	for (const id of ['taguittest01', 'taguittest02']) await storage.put('tag:' + id, { id, enabled: true });
	const res = await r.handleFlowPost(new Request('https://x.test/api/flow', {
		method: 'POST', headers: { 'x-node-ip': '198.51.100.23' },
		body: JSON.stringify({ from: 'taguittest01', c: 'CIPHER', dh: 'DEVICEAAAA01', r: 1 })
	}));
	assert.equal(res.status, 200);
	for (const [k, v] of storage.map) {
		assert.ok(!k.includes('198.51.100.23') && !JSON.stringify(v).includes('198.51.100.23'), 'raw address found in ' + k);
	}
	assert.ok([...storage.map.keys()].some(k => k.startsWith('flowipl:')), 'per-address limit still recorded');
});

await test('oversized JSON bodies are refused before parsing', async () => {
	const { room: r } = room();
	const big = JSON.stringify({ room: 'Lobby', reason: 'other', pad: 'x'.repeat(300 * 1024) });
	const res = await report(r, JSON.parse(big));
	assert.equal(res.status, 400);
});

await test('responses carry anti-framing and nosniff headers', async () => {
	const env = {
		ASSETS: { fetch: async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }) },
		CHAT_ROOM: { idFromName: () => 'id', get: () => ({ fetch: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }) }) }
	};
	for (const path of ['/', '/api/status']) {
		const res = await worker.fetch(new Request('https://x.test' + path), env, {});
		assert.equal(res.headers.get('X-Frame-Options'), 'DENY', path);
		assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff', path);
		assert.match(res.headers.get('Content-Security-Policy') || '', /frame-ancestors 'none'/, path);
	}
});

await test('only inline raster images pass the image allow-list', () => {
	assert.equal(safeImageSrc('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
	assert.equal(safeImageSrc('https://evil.example/pixel.png'), '');
	assert.equal(safeImageSrc('javascript:alert(1)'), '');
	assert.equal(safeImageSrc('data:image/svg+xml;base64,PHN2Zz4='), '');
	assert.equal(safeImageSrc('data:text/html;base64,PGI+'), '');
	assert.equal(safeImageSrc(null), '');
});


// ---- 4.3.8: streaming body cap and read-endpoint limits --------------------

function streamBody(chunks) {
	let i = 0;
	return new ReadableStream({
		pull(controller) {
			if (i < chunks.length) controller.enqueue(chunks[i++]);
			else controller.close();
		}
	});
}
const bottlePostReq = (body, init = {}) => new Request('https://x.test/api/bottle', { method: 'POST', body, duplex: 'half', ...init });

await test('body cap counts real bytes, not characters', async () => {
	const { room: r, storage } = room();
	await storage.put('tag:taguittest01', { id: 'taguittest01', enabled: true });
	// 30,000 CJK characters = 90,000 UTF-8 bytes: under 64k "characters", over 64 KiB.
	const body = JSON.stringify({ tag: 'taguittest01', c: '汉'.repeat(30000), dh: 'device-aaaaaaaa' });
	assert.ok(body.length < 65536 && new TextEncoder().encode(body).length > 65536);
	const res = await r.handleBottlePost(bottlePostReq(body));
	assert.equal(res.status, 400);
});

await test('a chunked body with no Content-Length is cut off at the cap', async () => {
	const { room: r, storage } = room();
	await storage.put('tag:taguittest01', { id: 'taguittest01', enabled: true });
	const enc = new TextEncoder();
	const chunks = [enc.encode('{"tag":"taguittest01","dh":"device-aaaaaaaa","c":"')];
	for (let i = 0; i < 40; i++) chunks.push(enc.encode('x'.repeat(4096)));
	chunks.push(enc.encode('"}'));
	const res = await r.handleBottlePost(bottlePostReq(streamBody(chunks)));
	assert.equal(res.status, 400);
	assert.equal([...storage.map.keys()].filter(k => k.startsWith('bottle:')).length, 0);
});

await test('a normal body still passes through the streaming reader', async () => {
	const { room: r, storage } = room();
	await storage.put('tag:taguittest01', { id: 'taguittest01', enabled: true });
	const body = JSON.stringify({ tag: 'taguittest01', c: 'abcdefgh1234', dh: 'device-aaaaaaaa' });
	const res = await r.handleBottlePost(bottlePostReq(body, { headers: { 'x-node-ip': '198.51.100.9' } }));
	assert.equal(res.status, 200);
});

await test('flow GET is rate limited per device and per address', async () => {
	const { room: r, storage } = room();
	await storage.put('tag:taguittest01', { id: 'taguittest01', enabled: true });
	const call = (dh, ip) => r.handleFlowGet(
		new URL('https://x.test/api/flow?tag=taguittest01&dh=' + dh),
		new Request('https://x.test/api/flow', { headers: { 'x-node-ip': ip } }));
	// a normal client polls twice a minute; 12 in a minute is already generous
	for (let i = 0; i < 12; i++) assert.equal((await call('device-aaaaaaaa', '198.51.100.1')).status, 200, 'call ' + i);
	assert.equal((await call('device-aaaaaaaa', '198.51.100.1')).status, 429);
	// a different device on another address is unaffected
	assert.equal((await call('device-bbbbbbbb', '198.51.100.2')).status, 200);
	// one address cycling device ids hits the address ceiling
	let blocked = 0;
	for (let i = 0; i < 100; i++) {
		const res = await call('device-cyc' + String(i).padStart(5, '0'), '198.51.100.3');
		if (res.status === 429) blocked++;
	}
	assert.ok(blocked >= 10, 'address ceiling should trip, blocked=' + blocked);
	// counters hold hashes only, never the raw address
	for (const k of storage.map.keys()) if (k.startsWith('getrl:')) assert.ok(!k.includes('198.51.100'), k);
});

await test('bottle GET is rate limited per address', async () => {
	const { room: r, storage } = room();
	await storage.put('tag:taguittest01', { id: 'taguittest01', enabled: true });
	const call = () => r.handleBottleGet(
		new URL('https://x.test/api/bottle?tag=taguittest01'),
		new Request('https://x.test/api/bottle', { headers: { 'x-node-ip': '198.51.100.4' } }));
	let last = 200;
	for (let i = 0; i < 95; i++) last = (await call()).status;
	assert.equal(last, 429);
});

await test('the window resets and the alarm sweep drops old counters', async () => {
	const { room: r, storage } = room();
	await storage.put('getrl:flow-ip:deadbeefdeadbeef', { n: 99, ts: Date.now() - 120000 });
	await storage.put('getrl:flow-ip:cafebabecafebabe', { n: 1, ts: Date.now() });
	await r.alarm();
	assert.equal(storage.map.has('getrl:flow-ip:deadbeefdeadbeef'), false);
	assert.equal(storage.map.has('getrl:flow-ip:cafebabecafebabe'), true);
	// an expired window starts counting again
	assert.equal(await r.overGetLimit('t', '203.0.113.1', 1), false);
	assert.equal(await r.overGetLimit('t', '203.0.113.1', 1), true);
	const key = [...storage.map.keys()].find(k => k.startsWith('getrl:t:'));
	storage.map.set(key, { n: 99, ts: Date.now() - 120000 });
	assert.equal(await r.overGetLimit('t', '203.0.113.1', 1), false);
});


// ---- 4.3.9: packaging and docs guards -------------------------------------
import fsx from 'node:fs';
const root = new URL('../', import.meta.url);
const readRoot = (f) => fsx.readFileSync(new URL(f, root), 'utf8');

await test('deploy.cmd: CRLF, and no quoted program path inside a for /f backquote command', async () => {
	const cmd = fsx.readFileSync(new URL('deploy.cmd', root)).toString('latin1');
	assert.ok(cmd.includes('\r\n') && !/[^\r]\n/.test(cmd), 'must be CRLF throughout');
	for (const line of cmd.split('\r\n')) {
		if (/for \/f[^\n]*`/.test(line)) assert.equal(/`"/.test(line), false, 'quote-stripping trap: ' + line.trim());
	}
	assert.match(cmd, /tokens=1 delims= " %%U/);
});

await test('docs: Deploy button steps tell buyers to paste the claim key', async () => {
	for (const f of ['README.md', 'MANUAL-EN.md']) {
		const t = readRoot(f);
		assert.equal(/leave every field/i.test(t) && !/CLAIM_TOKEN/.test(t.slice(t.search(/leave every field/i) - 300, t.search(/leave every field/i) + 300)), false, f);
		assert.equal(/claim link that the deployer prints/i.test(t), false, f + ' still describes a link the button never prints');
		assert.match(t, /CLAIM_TOKEN/);
	}
});

console.log(passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
console.log('ALL PASS: ' + passed + ' passed, 0 failed');
