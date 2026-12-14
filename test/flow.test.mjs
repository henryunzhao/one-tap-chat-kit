// Bottles between tables — client entry path and key handling.
//
// The critical regression here is the entry timeline: applyNfcHash() strips the
// fragment immediately, while the bottle poller runs seconds later. A visitor
// must still have the tag id and the in-link group key after stripHash(), and
// that key must NOT come from their own auto-generated master seed.

import assert from 'node:assert/strict';
import fs from 'node:fs';

const store = new Map();
globalThis.localStorage = {
	getItem: k => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: k => store.delete(k)
};
globalThis.window = {
	location: {
		origin: 'https://bar.test',
		hash: '#t=table3abc&k=TAGKEY_ABC_123456&v=1&g=STORE_GROUP_KEY_ALPHA'
	}
};

const {
	buildTagLink, currentFlowGroup, currentFlowTag,
	cacheFlowContext, parseTagHash, deriveTagKey, FLOW_GROUP_LS, FLOW_TAG_LS
} = await import('../client/js/util.tags.js');
const { sealBottleText, openBottleText } = await import('../client/js/util.tagbottle.js');

let passed = 0;
let failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '  ' + (e && e.message ? e.message : e)); }
}

console.log('\nFlow client (entry path and group key)');

await test('store group key is read from the link fragment', () => {
	assert.equal(currentFlowGroup(), 'STORE_GROUP_KEY_ALPHA');
});

await test('parseTagHash carries the group key for the visitor', () => {
	const p = parseTagHash();
	assert.equal(p.tagId, 'table3abc');
	assert.equal(p.flowGroup, 'STORE_GROUP_KEY_ALPHA');
});

await test('link built here carries the store group key', () => {
	const link = buildTagLink('table3abc', 'TAGKEY_ABC_123456');
	assert.ok(link.includes('g=STORE_GROUP_KEY_ALPHA'), link);
	assert.ok(link.startsWith('https://bar.test/#t=table3abc&k=TAGKEY_ABC_123456&v=1'), link);
});

await test('a link without a group key still builds (old stickers keep working)', () => {
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1';
	store.clear();
	const link = buildTagLink('table3abc', 'TAGKEY_ABC_123456');
	assert.ok(!link.includes('&g='), link);
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1&g=STORE_GROUP_KEY_ALPHA';
	store.clear();
});

// ---- P0 regression: the fragment is gone, the context must not be ----------

await test('tag and group survive the stripHash that follows entry', () => {
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1&g=STORE_GROUP_KEY_ALPHA';
	const data = parseTagHash();
	cacheFlowContext(data);
	// applyNfcHash() now strips the fragment, as it always has.
	globalThis.window.location.hash = '';
	assert.equal(currentFlowTag(), 'table3abc', 'tag must outlive the fragment');
	assert.equal(currentFlowGroup(), 'STORE_GROUP_KEY_ALPHA', 'group must outlive the fragment');
	assert.equal(store.get(FLOW_TAG_LS), 'table3abc');
	assert.equal(store.get(FLOW_GROUP_LS), 'STORE_GROUP_KEY_ALPHA');
});

await test('a visitor with no master seed still gets the owner group key', () => {
	store.clear();
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1&g=STORE_GROUP_KEY_ALPHA';
	cacheFlowContext(parseTagHash());
	globalThis.window.location.hash = '';
	// Visitor device has never generated a master seed at all.
	assert.equal(store.get('nfc_master_seed'), undefined);
	assert.equal(currentFlowGroup(), 'STORE_GROUP_KEY_ALPHA',
		'the group key must come from the link, not from a differing local seed');
});

await test('a first-time owner link carries a derived group key', async () => {
	store.clear();
	globalThis.window.location.hash = '';
	// What ensureFlowGroup() caches on page load from the owner's seed.
	const g = await deriveTagKey('owner-seed-only-on-this-device', 'flow-group', 1);
	store.set(FLOW_GROUP_LS, g);
	const link = buildTagLink('table3abc', 'TAGKEY_ABC_123456');
	assert.ok(link.includes('&g=' + g), link);
	assert.equal(currentFlowGroup(), g);
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1&g=STORE_GROUP_KEY_ALPHA';
	store.clear();
});

await test('without a cached group key there is no silent fallback key', () => {
	store.clear();
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1';
	assert.equal(currentFlowGroup(), '', 'no link key and no cache means no bottle key');
	globalThis.window.location.hash = '#t=table3abc&k=TAGKEY_ABC_123456&v=1&g=STORE_GROUP_KEY_ALPHA';
	store.clear();
});

// ---- Encryption properties -------------------------------------------------

await test('a bottle sealed with this venue key opens here', async () => {
	const wire = await sealBottleText('STORE_GROUP_KEY_ALPHA', '这杯我请，3 号桌');
	const plain = await openBottleText('STORE_GROUP_KEY_ALPHA', wire);
	assert.ok(plain, 'expected the bottle to open');
	assert.equal(plain.t, '这杯我请，3 号桌');
});

await test('the same bottle cannot be opened with another venue key', async () => {
	const wire = await sealBottleText('STORE_GROUP_KEY_ALPHA', 'a line for this bar only');
	const plain = await openBottleText('STORE_GROUP_KEY_BETA', wire);
	assert.equal(plain, null);
});

await test('a tampered bottle is discarded rather than shown', async () => {
	const wire = await sealBottleText('STORE_GROUP_KEY_ALPHA', 'do not change me');
	const broken = wire.slice(0, -2) + (wire.endsWith('AA') ? 'BB' : 'AA');
	assert.equal(await openBottleText('STORE_GROUP_KEY_ALPHA', broken), null);
});

// ---- i18n completeness ------------------------------------------------------

await test('every flow string is translated in all five languages', () => {
	const src = fs.readFileSync(new URL('../client/js/util.i18n.js', import.meta.url), 'utf8');
	const keys = [
		'flow.throw', 'flow.throw_hint', 'flow.reply_hint', 'flow.send',
		'flow.cancel', 'flow.arrived', 'flow.reply_back', 'flow.reply',
		'flow.sent', 'flow.failed', 'flow.rate', 'flow.none',
		'flow.full', 'flow.no_group'
	];
	for (const key of keys) {
		const hits = src.split("'" + key + "':").length - 1;
		assert.equal(hits, 5, key + ' appears ' + hits + ' times, expected 5');
	}
});

console.log('  flow client: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
