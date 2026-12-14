// i18n integrity. Same parsing as the CI step in .github/workflows/portable-bundle.yml
// (so a red CI cannot surprise anyone after the zip is made), plus placeholder checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';

let passed = 0, failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

const src = fs.readFileSync(new URL('../client/js/util.i18n.js', import.meta.url), 'utf8');
const langs = ['en', 'zh', 'es', 'fr', 'de'];
const starts = {};
for (const l of langs) {
	const m = new RegExp('\\n\\s{1,2}' + l + ':\\s*\\{').exec(src);
	assert.ok(m, 'language block missing: ' + l);
	starts[l] = m.index;
}
const ordered = Object.entries(starts).sort((a, b) => a[1] - b[1]);
const end = src.indexOf('export function t');
const blocks = {};
ordered.forEach(([lang], i) => {
	blocks[lang] = src.slice(starts[lang], i + 1 < ordered.length ? ordered[i + 1][1] : end);
});

// Entries are located by the same key regex CI uses; a value runs to the next key,
// so several entries on one line (legacy formatting) are still seen.
function entries(block) {
	const ms = [...block.matchAll(/['"]([a-z_]+\.[a-z_0-9]+)['"]\s*:/g)];
	return ms.map((m, i) => [m[1], block.slice(m.index + m[0].length, i + 1 < ms.length ? ms[i + 1].index : block.length)]);
}
const table = Object.fromEntries(langs.map(l => [l, entries(blocks[l])]));

await test('no duplicate keys inside any language (CI check)', () => {
	for (const l of langs) {
		const seen = new Set(), dup = [];
		for (const [k] of table[l]) { if (seen.has(k)) dup.push(k); seen.add(k); }
		assert.deepEqual(dup, [], l + ' has duplicate keys');
	}
});

await test('same regex as CI: entries equal unique keys, same count in every language', () => {
	const info = {};
	for (const l of langs) {
		const keys = [...blocks[l].matchAll(/['"]([a-z_]+\.[a-z_0-9]+)['"]\s*:/g)].map(m => m[1]);
		info[l] = [keys.length, new Set(keys).size];
	}
	const uniques = new Set(Object.values(info).map(v => v[1]));
	assert.equal(uniques.size, 1, JSON.stringify(info));
	for (const [n, u] of Object.values(info)) assert.equal(n, u, JSON.stringify(info));
});

await test('all five languages have exactly the same keys', () => {
	const base = new Set(table.en.map(e => e[0]));
	for (const l of langs) {
		const have = new Set(table[l].map(e => e[0]));
		assert.deepEqual([...base].filter(k => !have.has(k)), [], l + ' is missing keys');
		assert.deepEqual([...have].filter(k => !base.has(k)), [], l + ' has extra keys');
	}
});

await test('placeholders such as {name} match across languages', () => {
	const ph = v => [...String(v).matchAll(/\{([a-zA-Z_]+)\}/g)].map(m => m[1]).sort().join(',');
	const en = Object.fromEntries(table.en);
	const bad = [];
	for (const l of langs.slice(1)) {
		for (const [k, v] of table[l]) if (ph(v) !== ph(en[k])) bad.push(l + ':' + k);
	}
	assert.deepEqual(bad, []);
});

await test('no empty translations', () => {
	const bad = [];
	for (const l of langs) for (const [k, v] of table[l]) if (/^(['"])\1,?\s*$/.test(v.trim())) bad.push(l + ':' + k);
	assert.deepEqual(bad, []);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('ALL PASS: i18n');
