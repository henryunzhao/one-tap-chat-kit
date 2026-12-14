// 4.3.9 injection review. Everything another member (or the node owner, or a
// backup file) can put in front of the UI is hostile until proven otherwise.
// Browser-level proof lives in the e2e run; this file pins the rules.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';

const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), clear: () => m.clear() }; };
globalThis.localStorage = mem();
globalThis.sessionStorage = mem();
globalThis.window = { location: { hash: '', origin: 'https://node.test' }, addEventListener() {}, fileTransfers: new Map() };
globalThis.document = { getElementById: () => null, addEventListener() {}, head: { appendChild() {} }, querySelector: () => null, querySelectorAll: () => [] };
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = webcrypto;

const { escapeHTML, safeImageSrc } = await import('../client/js/util.string.js');
const { validFileStart } = await import('../client/js/util.file.js');
const { safeHttpUrl, safeEmail } = await import('../client/js/util.brand.js');
const { createOwnerBackup } = await import('../client/js/util.backup.js');
const { applyOwnerBackup } = await import('../client/js/util.restore.js');

let passed = 0, failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '  ' + (e && e.message ? e.message : e)); }
}
const PAYLOADS = [
	'<img src=x onerror=alert(1)>', '"><script>alert(1)</script>', "'><svg onload=alert(1)>", '</div><a href="https://evil.example">x</a>',
	'javascript:alert(1)', '&lt;b&gt;', '\u202e<b>', '`${alert(1)}`'
];

console.log('\nInjection review (4.3.9)');

await test('escapeHTML neutralises every markup and attribute break-out', () => {
	for (const p of PAYLOADS) {
		const out = escapeHTML(p);
		assert.equal(/[<>"']/.test(out), false, p + ' -> ' + out);
	}
	assert.equal(escapeHTML(42), '');
});

await test('safeImageSrc only lets inline raster images through', () => {
	const ok = 'data:image/png;base64,iVBORw0KGgo=';
	assert.equal(safeImageSrc(ok), ok);
	for (const bad of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PGI+', 'https://evil.example/x.png', 'javascript:alert(1)',
		ok + '"onerror="x', 'data:image/png;base64,AA" onerror="x', { a: 1 }, null]) assert.equal(safeImageSrc(bad), '');
});

await test('file-start messages: honest ones pass, hostile fields are dropped', () => {
	const good = { fileId: 'file_1733800000000_k3j2h1g0f', fileName: 'report.pdf', originalSize: 1234, totalVolumes: 3, userName: 'Bob' };
	assert.equal(validFileStart(good), true);
	assert.equal(validFileStart({ ...good, isArchive: true, fileCount: 4, fileName: '4 files.zip' }), true);
	for (const p of PAYLOADS) {
		assert.equal(validFileStart({ ...good, totalVolumes: p }), false, 'totalVolumes ' + p);
		assert.equal(validFileStart({ ...good, originalSize: p }), false, 'originalSize ' + p);
		assert.equal(validFileStart({ ...good, fileId: p }), false, 'fileId ' + p);
		assert.equal(validFileStart({ ...good, fileCount: p }), false, 'fileCount ' + p);
	}
	for (const bad of [null, 'x', [], { ...good, totalVolumes: 0 }, { ...good, totalVolumes: 1.5 }, { ...good, totalVolumes: 1e9 },
		{ ...good, originalSize: -1 }, { ...good, originalSize: NaN }, { ...good, fileName: 'x'.repeat(5000) }, { ...good, fileId: 'a'.repeat(200) },
		{ ...good, userName: { toString() { return '<b>'; } } }]) assert.equal(validFileStart(bad), false);
});

await test('brand links: only http(s) URLs and plain e-mail addresses', () => {
	assert.equal(safeHttpUrl('javascript:alert(1)'), '');
	assert.equal(safeHttpUrl('data:text/html,<b>'), '');
	assert.equal(safeHttpUrl('  https://example.com/terms '), 'https://example.com/terms');
	assert.equal(safeEmail('a b@c.d'), '');
	assert.equal(safeEmail('<img src=x>'), '');
});

await test('a hostile backup file cannot install junk or throw past the dialog', async () => {
	localStorage.clear();
	const seed = 'A'.repeat(43);
	// valid envelope, hostile contents
	for (const [s, o] of [['<img src=x onerror=1>', 'ownerSecret_0123456789abc'], [seed, '"><script>alert(1)</script>'], [{}, []], [seed, null]]) {
		const text = await createOwnerBackup('correct horse', { masterSeed: s, ownerSecret: o });
		await assert.rejects(() => applyOwnerBackup(text, 'correct horse', async () => ({ status: 200 })));
		assert.equal(localStorage.getItem('nfc_master_seed'), null);
		assert.equal(localStorage.getItem('nfc_owner_node'), null);
	}
	// envelope itself is hostile
	for (const text of ['', '{', 'null', '[]', '{"format":"x"}', JSON.stringify({ format: 'nfc-owner-backup-v2', iter: 600000, salt: '<b>', iv: '<b>', ct: '<b>' })]) {
		await assert.rejects(() => applyOwnerBackup(text, 'correct horse', async () => ({ status: 200 })));
	}
	assert.equal(localStorage.getItem('nfc_master_seed'), null);
});

// ---- ratchets: the next person who adds a sink or an inline handler is told --
const jsDir = new URL('../client/js/', import.meta.url);
const files = fs.readdirSync(jsDir).filter(f => f.endsWith('.js'));
const read = f => fs.readFileSync(new URL(f, jsDir), 'utf8');

await test('no inline event-handler attributes in markup (the CSP blocks them, so they silently do nothing)', () => {
	const html = fs.readFileSync(new URL('../client/index.html', import.meta.url), 'utf8');
	assert.equal(/\son(?:click|error|load|change|input|submit|mouse\w+|key\w+)\s*=\s*["']/i.test(html), false, 'index.html');
	for (const f of files) {
		assert.equal(/<[a-z][^>]*\son(?:click|error|load|change|input|submit|mouse\w+|key\w+)\s*=\s*["\\]/i.test(read(f)), false, f);
	}
});

await test('no eval, Function constructor, document.write or string timers', () => {
	for (const f of files) {
		const t = read(f).replace(/\/\/.*$/gm, '');
		assert.equal(/(^|[^.\w])eval\s*\(|new Function\s*\(|document\.write\s*\(|set(?:Timeout|Interval)\(\s*['"`]/.test(t), false, f);
	}
});

await test('file send strips the local room handle before the message goes on the wire', () => {
	const m = read('main.js');
	assert.match(m, /const\s*\{\s*targetRoom:\s*_localRoom,\s*\.\.\.wireMessage\s*\}\s*=\s*message/);
	assert.match(m, /msgWithUser\s*=\s*\{\s*\.\.\.wireMessage,\s*userName\s*\}/);
	assert.equal(/msgWithUser\s*=\s*\{\s*\.\.\.message[,\s]/.test(m), false);
});

// Count of innerHTML / insertAdjacentHTML assignments per file, as reviewed in 4.3.9.
// Adding one is allowed; it must be reviewed (escape every dynamic value) and the number raised here.
const REVIEWED_SINKS = {
	'chat.js': 4, 'main.js': 1, 'room.js': 3, 'ui.js': 7, 'util.admin.js': 3, 'util.avatar.js': 1,
	'util.dialog.js': 1, 'util.dom.js': 1, 'util.fileUpload.js': 3, 'util.flow.js': 1, 'util.image.js': 1, 'util.settings.js': 2
};
await test('innerHTML sinks are exactly the reviewed ones', () => {
	const found = {};
	for (const f of files) {
		const n = (read(f).match(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/g) || []).length;
		if (n) found[f] = n;
	}
	assert.deepEqual(found, REVIEWED_SINKS);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('ALL PASS: xss');
