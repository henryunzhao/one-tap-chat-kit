// 4.3.8 recovery: owner backup v1/v2, restore on a device with nothing, owner
// link parsing, and per-tab flow context. Plain Node, no framework.

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

function store() {
	const m = new Map();
	return {
		getItem: k => (m.has(k) ? m.get(k) : null),
		setItem: (k, v) => { m.set(k, String(v)); },
		removeItem: k => { m.delete(k); },
		clear: () => m.clear(),
		_m: m
	};
}
globalThis.localStorage = store();
globalThis.sessionStorage = store();
globalThis.window = { location: { hash: '', origin: 'https://node.test' }, addEventListener() {} };
globalThis.document = { getElementById: () => null, addEventListener() {}, head: { appendChild() {} }, querySelector: () => null };
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = webcrypto;

const { createOwnerBackup, readOwnerBackup, KDF_ITERATIONS } = await import('../client/js/util.backup.js');
const { applyOwnerBackup, readOwnerLink, buildOwnerLink } = await import('../client/js/util.restore.js');
const { hasMasterSeed, getMasterSeed } = await import('../client/js/util.seed.js');
const { getOwnerSecret } = await import('../client/js/util.roomkeys.js');
const tags = await import('../client/js/util.tags.js');

let passed = 0, failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '  ' + (e && e.message ? e.message : e)); }
}
const SEED = 'A'.repeat(43);
const OWNER = 'ownerSecret_0123456789abc';
function reset() { localStorage.clear(); sessionStorage.clear(); window.location.hash = ''; }

// A v1 file as 4.3.7 wrote it: AES-GCM key from PBKDF2-SHA256, 150,000 rounds.
async function makeV1(pass, payload) {
	const b64 = u => Buffer.from(u).toString('base64url');
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
	const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 150000 }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
	const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload))));
	return JSON.stringify({ format: 'nfc-owner-backup-v1', kdf: 'PBKDF2-SHA256-150000', salt: b64(salt), iv: b64(iv), ct: b64(ct) });
}

console.log('\nRecovery (4.3.8)');

await test('new backups use 600,000 rounds and record them', async () => {
	assert.equal(KDF_ITERATIONS, 600000);
	const text = await createOwnerBackup('correct horse', { masterSeed: SEED, ownerSecret: OWNER });
	const data = JSON.parse(text);
	assert.equal(data.format, 'nfc-owner-backup-v2');
	assert.equal(data.iter, 600000);
	const back = await readOwnerBackup(text, 'correct horse');
	assert.equal(back.masterSeed, SEED);
});

await test('wrong passphrase is rejected', async () => {
	const text = await createOwnerBackup('correct horse', { masterSeed: SEED, ownerSecret: OWNER });
	await assert.rejects(() => readOwnerBackup(text, 'wrong horse!!'));
});

await test('v1 files (150,000 rounds) still open', async () => {
	const text = await makeV1('old passphrase', { masterSeed: SEED, ownerSecret: OWNER });
	const back = await readOwnerBackup(text, 'old passphrase');
	assert.equal(back.ownerSecret, OWNER);
});

await test('hostile iteration counts are refused', async () => {
	const text = JSON.parse(await createOwnerBackup('correct horse', { masterSeed: SEED, ownerSecret: OWNER }));
	for (const iter of [1, 99999, 2000001, 'x', 1.5, 1e12]) {
		await assert.rejects(() => readOwnerBackup(JSON.stringify({ ...text, iter }), 'correct horse'), /bad_backup_kdf/);
	}
});

await test('restore on an empty device installs seed and owner secret', async () => {
	reset();
	assert.equal(hasMasterSeed(), false);
	const text = await createOwnerBackup('correct horse', { masterSeed: SEED, ownerSecret: OWNER });
	const res = await applyOwnerBackup(text, 'correct horse', async () => ({ status: 200 }));
	assert.deepEqual(res, { seed: true, owner: true });
	assert.equal(getMasterSeed(), SEED);
	assert.equal(getOwnerSecret(), OWNER);
});

await test('restore keeps the seed but not an owner key the node rejects', async () => {
	reset();
	const text = await createOwnerBackup('correct horse', { masterSeed: SEED, ownerSecret: OWNER });
	const res = await applyOwnerBackup(text, 'correct horse', async () => ({ status: 403 }));
	assert.deepEqual(res, { seed: true, owner: false });
	assert.equal(hasMasterSeed(), true);
	assert.equal(getOwnerSecret(), null);
});

await test('restore offline keeps the owner key', async () => {
	reset();
	const text = await createOwnerBackup('correct horse', { masterSeed: SEED, ownerSecret: OWNER });
	const res = await applyOwnerBackup(text, 'correct horse', async () => { throw new Error('offline'); });
	assert.equal(res.owner, true);
	assert.equal(getOwnerSecret(), OWNER);
});

await test('a backup with a malformed seed installs nothing', async () => {
	reset();
	const text = await createOwnerBackup('correct horse', { masterSeed: 'short', ownerSecret: OWNER });
	await assert.rejects(() => applyOwnerBackup(text, 'correct horse', async () => ({ status: 200 })), /bad_seed/);
	assert.equal(hasMasterSeed(), false);
});

await test('owner link: parsed alone, ignored beside a tag or claim link', async () => {
	reset();
	assert.equal(buildOwnerLink(OWNER), 'https://node.test/#owner=' + OWNER);
	window.location.hash = '#owner=' + OWNER;
	assert.equal(readOwnerLink(), OWNER);
	window.location.hash = '#owner=short';
	assert.equal(readOwnerLink(), null);
	window.location.hash = '#t=abcd1234&k=zzzzzzzzzzzzzzzzzzzzzzzz&owner=' + OWNER;
	assert.equal(readOwnerLink(), null);
	window.location.hash = '#claim=abcdefghijklmnopqrstuvwx&owner=' + OWNER;
	assert.equal(readOwnerLink(), null);
	window.location.hash = '';
	assert.equal(readOwnerLink(), null);
});

await test('flow context is per tab: sessionStorage wins over localStorage', async () => {
	reset();
	// another tab wrote its table into the shared localStorage
	localStorage.setItem(tags.FLOW_TAG_LS, 'tagFromTabB');
	localStorage.setItem(tags.FLOW_GROUP_LS, 'groupFromTabB1');
	// this tab entered through its own tag
	tags.cacheFlowContext({ tagId: 'tagFromTabA', flowGroup: 'groupFromTabA1' });
	assert.equal(tags.currentFlowTag(), 'tagFromTabA');
	assert.equal(tags.currentFlowGroup(), 'groupFromTabA1');
	// a tab that never saw a tag still falls back to the shared value
	sessionStorage.clear();
	assert.equal(tags.currentFlowTag(), 'tagFromTabA'); // localStorage now holds A's write
});

await test('the fragment beats cached flow context', async () => {
	reset();
	tags.cacheFlowContext({ tagId: 'cachedtag1', flowGroup: 'cachedgroup1' });
	window.location.hash = '#t=hashtag01&k=zzzzzzzzzzzzzzzzzzzzzzzz&g=hashgroup01';
	assert.equal(tags.currentFlowTag(), 'hashtag01');
	assert.equal(tags.currentFlowGroup(), 'hashgroup01');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('ALL PASS: recovery');
