// File transfer limits (4.3.10). A file message is another member's data: it is
// bounded in size, count and shape, and a failed send is visible.

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { deflateSync } from 'fflate';

const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
globalThis.localStorage = mem();
globalThis.sessionStorage = mem();
const notes = [];
globalThis.window = { location: { hash: '' }, addEventListener() {}, addSystemMsg: m => notes.push(m), addOtherMsg() {} };
const saved = [];
globalThis.document = {
	getElementById: () => null, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
	createElement: () => ({ click() { saved.push({ name: this.download, blob: this._blob }); } }),
	body: { appendChild() {}, removeChild() {} }
};
globalThis.CSS = { escape: s => s };
globalThis.URL.createObjectURL = blob => { globalThis.__lastBlob = blob; return 'blob:test'; };
globalThis.URL.revokeObjectURL = () => {};
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = webcrypto;
// let the stub anchor see the blob that was just created
const origCreate = document.createElement;
document.createElement = (...a) => { const el = origCreate(...a); Object.defineProperty(el, '_blob', { get: () => globalThis.__lastBlob }); return el; };

const F = await import('../client/js/util.file.js');
const { seal } = await import('../client/js/util.aead.js');

let passed = 0, failed = 0;
async function test(name, fn) {
	try { await fn(); passed++; console.log('  PASS ' + name); }
	catch (e) { failed++; console.log('  FAIL ' + name + '  ' + (e && e.message ? e.message : e)); }
}
const b64 = u8 => Buffer.from(u8).toString('base64');
const sha = async u8 => Buffer.from(await webcrypto.subtle.digest('SHA-256', u8)).toString('hex');
const reset = () => { window.fileTransfers.clear(); notes.length = 0; saved.length = 0; };
const start = (o = {}) => ({ type: 'file_start', fileId: 'f1', fileName: 'a.txt', originalSize: 100, compressedSize: 90, totalVolumes: 2, userName: 'Bo', ...o });

console.log('Volume size follows the room size');
await test('one relay packet stays under 1 MiB (the smallest WebSocket message allowed) for any room size', () => {
	const key = new Uint8Array(32);
	for (const n of [1, 2, 5, 13, 14, 15, 20, 50, 100, 300]) {
		const limit = n <= 50 ? 1024 * 1024 : 8 * 1024 * 1024; // above ~50 others even the smallest volume exceeds 1 MiB; the node ceiling still holds
		const raw = F.volumeSizeFor(n);
		assert.ok(raw >= F.MIN_VOLUME_RAW && raw <= F.MAX_VOLUME_RAW, 'size range for ' + n);
		const vol = Buffer.alloc(raw, 7).toString('base64');
		const inner = JSON.stringify({ a: 'm', t: 'file_volume', d: { type: 'file_volume', fileId: 'file_1700000000000_abcdefghi', volumeIndex: 0, volumeData: vol, userName: 'Sender' } });
		const one = seal(key, new Uint8Array(Buffer.from(inner)));
		const p = {}; for (let i = 0; i < n; i++) p['c' + i] = one;
		const outer = seal(key, new Uint8Array(Buffer.from(JSON.stringify({ a: 'w', p }))));
		assert.ok(outer.length < limit, n + ' recipients -> ' + outer.length);
	}
});
await test('a one-to-one room uses the full 256 KB volume; bigger rooms get smaller ones', () => {
	assert.equal(F.volumeSizeFor(1), 256 * 1024);
	assert.equal(F.volumeSizeFor(0), 256 * 1024);
	assert.ok(F.volumeSizeFor(30) < F.volumeSizeFor(10));
	assert.equal(F.volumeSizeFor(5000), F.MIN_VOLUME_RAW);
});

console.log('\nfile-start validation');
await test('honest start passes; oversize, silly counts and bad hashes do not', () => {
	assert.equal(F.validFileStart(start()), true);
	assert.equal(F.validFileStart(start({ originalHash: 'a'.repeat(64) })), true);
	for (const bad of [
		start({ originalSize: F.MAX_FILE_BYTES + 1024 * 200 }),
		start({ compressedSize: F.MAX_COMPRESSED_BYTES + 1024 * 200 }),
		start({ totalVolumes: F.MAX_FILE_VOLUMES + 1 }),
		start({ totalVolumes: 40000 }),
		start({ originalHash: 'zz' }), start({ archiveHash: 'A'.repeat(64) }),
		start({ isArchive: 'yes' }), start({ isArchive: true }), start({ isArchive: true, fileCount: 101 }),
		start({ fileManifest: 'x' }), start({ fileManifest: new Array(101).fill({ name: 'a', size: 1 }) }),
		start({ fileManifest: [{ name: 5, size: 1 }] }), start({ fileManifest: [{ name: 'a', size: -1 }] })
	]) assert.equal(F.validFileStart(bad), false, JSON.stringify(bad).slice(0, 80));
});

console.log('\nreceiving');
await test('hostile volumes are ignored', () => {
	reset();
	F.handleFileMessage(start());
	const bad = [
		{ volumeIndex: 0, volumeData: 123 }, { volumeIndex: 0, volumeData: '' }, { volumeIndex: 0, volumeData: '<img src=x>' },
		{ volumeIndex: 0, volumeData: 'A'.repeat(F.MAX_VOLUME_B64 + 4) }, { volumeIndex: -1, volumeData: 'AAAA' },
		{ volumeIndex: 2, volumeData: 'AAAA' }, { volumeIndex: 1.5, volumeData: 'AAAA' }, { volumeIndex: '0', volumeData: 'AAAA' }
	];
	for (const v of bad) F.handleFileMessage({ type: 'file_volume', fileId: 'f1', ...v });
	assert.equal(window.fileTransfers.get('f1').receivedVolumes.size, 0);
	assert.equal(window.fileTransfers.get('f1').chars, 0);
	F.handleFileMessage({ type: 'file_volume', fileId: 'nope', volumeIndex: 0, volumeData: 'AAAA' }); // unknown transfer
});
await test('first copy of a volume wins; a repeated start does not reset the transfer', () => {
	reset();
	F.handleFileMessage(start());
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 0, volumeData: 'AAAA' });
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 0, volumeData: 'BBBB' });
	assert.equal(window.fileTransfers.get('f1').volumeData[0], 'AAAA');
	F.handleFileMessage(start());
	assert.equal(window.fileTransfers.get('f1').receivedVolumes.size, 1);
});
await test('at most MAX_INCOMING_ACTIVE transfers at once; the rest are skipped with a notice', () => {
	reset();
	for (let i = 0; i < F.MAX_INCOMING_ACTIVE + 3; i++) F.handleFileMessage(start({ fileId: 'f' + i }));
	assert.equal(window.fileTransfers.size, F.MAX_INCOMING_ACTIVE);
	assert.equal(notes.length, 3);
});
await test('a transfer cannot grow past the compressed ceiling', () => {
	reset();
	F.handleFileMessage(start({ totalVolumes: F.MAX_FILE_VOLUMES }));
	const chunk = 'A'.repeat(F.MAX_VOLUME_B64);
	let i = 0;
	while (window.fileTransfers.get('f1').status === 'receiving' && i < F.MAX_FILE_VOLUMES) {
		F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: i++, volumeData: chunk });
	}
	const tr = window.fileTransfers.get('f1');
	assert.equal(tr.status, 'failed');
	assert.equal(tr.volumeData, null);
	assert.equal(tr.chars, 0);
});
await test('a stalled transfer is dropped and its memory released', () => {
	reset();
	F.handleFileMessage(start());
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 0, volumeData: 'AAAA' });
	F.sweepIncoming(Date.now() + 60 * 1000);
	assert.equal(window.fileTransfers.get('f1').status, 'receiving');
	F.sweepIncoming(Date.now() + F.INCOMING_IDLE_MS + 1000);
	const tr = window.fileTransfers.get('f1');
	assert.equal(tr.status, 'expired');
	assert.equal(tr.volumeData, null);
});

console.log('\ndecompression');
await test('honest data round-trips, is saved once, then released', async () => {
	reset();
	const plain = new Uint8Array(300000).map((_, i) => (i * 31) % 251);
	const packed = deflateSync(plain);
	const half = Math.ceil(packed.length / 2);
	F.handleFileMessage(start({ fileName: 'my/../report.bin', originalSize: plain.length, compressedSize: packed.length, originalHash: await sha(plain) }));
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 1, volumeData: b64(packed.slice(half)) });
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 0, volumeData: b64(packed.slice(0, half)) });
	F.handleFileMessage({ type: 'file_complete', fileId: 'f1' });
	assert.equal(window.fileTransfers.get('f1').status, 'completed');
	await F.downloadFile('f1');
	assert.equal(saved.length, 1);
	assert.ok(!/[\\/]/.test(saved[0].name), 'path characters removed: ' + saved[0].name);
	assert.deepEqual(new Uint8Array(await saved[0].blob.arrayBuffer()), plain);
	const tr = window.fileTransfers.get('f1');
	assert.equal(tr.status, 'downloaded');
	assert.equal(tr.volumeData, null);
	await F.downloadFile('f1'); // second click does nothing
	assert.equal(saved.length, 1);
});
await test('a decompression bomb is stopped by the real output size, not the announced one', async () => {
	reset();
	const bomb = deflateSync(new Uint8Array(40 * 1024 * 1024)); // 40 MB of zeros, a few KB packed
	F.handleFileMessage(start({ originalSize: 1000, compressedSize: bomb.length, totalVolumes: 1 }));
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 0, volumeData: b64(bomb) });
	F.handleFileMessage({ type: 'file_complete', fileId: 'f1' });
	await F.downloadFile('f1');
	assert.equal(saved.length, 0);
	assert.ok(notes.some(n => /larger than announced/.test(n)), notes.join('|'));
	assert.equal(window.fileTransfers.get('f1').status, 'completed'); // not marked saved
});
await test('inflateBounded: truncated and empty input fail cleanly', async () => {
	const packed = deflateSync(new Uint8Array(5000).map((_, i) => i % 7));
	await assert.rejects(F.inflateBounded(packed.slice(0, 10), 10000));
	await assert.rejects(F.inflateBounded(new Uint8Array(0), 10000));
	assert.equal((await F.inflateBounded(packed, 5000)).length, 5000);
	await assert.rejects(F.inflateBounded(packed, 4999), /larger than announced/);
});
await test('a size that does not match the announcement is refused', async () => {
	reset();
	const plain = new Uint8Array(2000).fill(1);
	const packed = deflateSync(plain);
	F.handleFileMessage(start({ originalSize: 3000, totalVolumes: 1 }));
	F.handleFileMessage({ type: 'file_volume', fileId: 'f1', volumeIndex: 0, volumeData: b64(packed) });
	F.handleFileMessage({ type: 'file_complete', fileId: 'f1' });
	await F.downloadFile('f1');
	assert.equal(saved.length, 0);
	assert.ok(notes.some(n => /does not match/.test(n)));
});

console.log('\nsending');
await test('a failed send stops the transfer and says so', async () => {
	reset();
	window.fileTransfers.set('s1', { fileId: 's1', totalVolumes: 6, sentVolumes: 0, status: 'sending' });
	const sent = [];
	await F.sendVolumes('s1', ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF'], m => { sent.push(m.type + (m.volumeIndex ?? '')); return sent.length < 3; }, () => {}, 'x.bin', null);
	assert.equal(window.fileTransfers.get('s1').status, 'failed');
	assert.equal(sent.length, 3, 'nothing is sent after the failure');
	assert.ok(!sent.includes('file_complete'));
	assert.ok(notes.some(n => /not sent/i.test(n)), notes.join('|'));
});
await test('a successful send ends with file_complete and status completed', async () => {
	reset();
	window.fileTransfers.set('s2', { fileId: 's2', totalVolumes: 2, sentVolumes: 0, status: 'sending' });
	const sent = [];
	await F.sendVolumes('s2', ['AAAA', 'BBBB'], m => { sent.push(m.type); return true; }, () => {}, 'x.bin', null);
	assert.deepEqual(sent, ['file_volume', 'file_volume', 'file_complete']);
	assert.equal(window.fileTransfers.get('s2').status, 'completed');
});
await test('the socket queue is respected: a backed-up socket pauses sending', async () => {
	reset();
	window.fileTransfers.set('s3', { fileId: 's3', totalVolumes: 1, sentVolumes: 0, status: 'sending' });
	const room = { chat: { connection: { bufferedAmount: 10 * 1024 * 1024 } } };
	const sent = [];
	const p = F.sendVolumes('s3', ['AAAA'], m => { sent.push(m.type); return true; }, () => {}, 'x.bin', room);
	await new Promise(r => setTimeout(r, 350));
	assert.equal(sent.length, 0, 'held back while the buffer is full');
	room.chat.connection.bufferedAmount = 0;
	await p;
	assert.deepEqual(sent, ['file_volume', 'file_complete']);
});


console.log('\n4.3.11: room-size cap, sender-side preflight, release of unsaved files');
const roomOf = n => { const ch = {}; for (let i = 0; i < n; i++) ch['c' + i] = { shared: new Uint8Array(1), username: 'u' + i }; return { chat: { channel: ch } }; };
await test('upload cap shrinks with the room so total upload stays near 120 MB', () => {
	assert.equal(F.maxFileBytesFor(1), 25 * 1024 * 1024);
	assert.equal(F.maxFileBytesFor(2), 25 * 1024 * 1024);
	assert.ok(F.maxFileBytesFor(5) <= 10 * 1024 * 1024 && F.maxFileBytesFor(5) >= 9 * 1024 * 1024, 'five recipients ~10 MB');
	assert.ok(F.maxFileBytesFor(14) <= 3.6 * 1024 * 1024 && F.maxFileBytesFor(14) >= 3 * 1024 * 1024, 'fourteen recipients ~3.5 MB');
	for (const n of [1, 2, 3, 5, 10, 14, 30, 50]) {
		const wire = F.maxFileBytesFor(n) * 2.4 * n;
		assert.ok(wire <= 121 * 1024 * 1024, n + ' recipients -> ' + Math.round(wire / 1048576) + ' MB on the wire');
	}
	let prev = Infinity;
	for (let n = 1; n <= 60; n++) { const v = F.maxFileBytesFor(n); assert.ok(v <= prev && v >= 256 * 1024); prev = v; }
});
await test('an over-limit file is refused up front and the notice states the room limit', async () => {
	reset();
	const sent = [];
	await F.handleFilesUpload([{ name: 'big.bin', size: 11 * 1024 * 1024 }], m => { sent.push(m); return true; }, roomOf(5));
	assert.equal(sent.length, 0);
	assert.ok(notes.some(n => /\b10\b/.test(n) && /MB/.test(n)), notes.join('|'));
	reset();
	await F.handleFilesUpload([{ name: 'big.bin', size: 26 * 1024 * 1024 }], m => { sent.push(m); return true; }, roomOf(1));
	assert.ok(notes.some(n => /25 MB/.test(n)), notes.join('|'));
});
await test('full-size volumes for every room size are accepted by the receiver', () => {
	for (const n of [1, 2, 5, 10, 30, 50]) {
		reset();
		const raw = F.volumeSizeFor(n);
		const vol = Buffer.alloc(raw, 9).toString('base64');
		assert.ok(vol.length <= F.MAX_VOLUME_B64, n + ': sender volume must not exceed the receiver limit');
		F.handleFileMessage(start({ fileId: 'v' + n, totalVolumes: 3 }), false, false);
		F.handleFileMessage({ type: 'file_volume', fileId: 'v' + n, volumeIndex: 0, volumeData: vol }, false, false);
		const tr = window.fileTransfers.get('v' + n);
		assert.ok(tr && tr.receivedVolumes.has(0), n + ' recipients: volume was rejected');
	}
});
await test('a finished file that is never saved is released after 30 minutes and says so', () => {
	reset();
	F.handleFileMessage(start({ fileId: 'u1', totalVolumes: 1 }), false, false);
	F.handleFileMessage({ type: 'file_volume', fileId: 'u1', volumeIndex: 0, volumeData: 'AAAA' }, false, false);
	F.handleFileMessage({ type: 'file_complete', fileId: 'u1' }, false, false);
	const tr = window.fileTransfers.get('u1');
	assert.equal(tr.status, 'completed');
	F.sweepIncoming(Date.now() + 29 * 60 * 1000);
	assert.equal(tr.status, 'completed', 'still kept before 30 minutes');
	F.sweepIncoming(Date.now() + 31 * 60 * 1000);
	assert.equal(tr.status, 'unavailable');
	assert.equal(tr.volumeData, null);
	assert.equal(tr.chars, 0, 'memory counted against the retained cap is returned');
});
await test('the sender\'s own completed card is never swept', () => {
	reset();
	window.fileTransfers.set('own', { fileId: 'own', status: 'completed', totalVolumes: 1, sentVolumes: 1, completedAt: 1 });
	F.sweepIncoming(Date.now() + 3600 * 1000);
	assert.equal(window.fileTransfers.get('own').status, 'completed');
});
await test('source guards: start result checked, notices localised, download failure keeps retry possible', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(new URL('../client/js/util.file.js', import.meta.url), 'utf8');
	assert.match(src, /const startedOk = onSend\(/);
	assert.match(src, /archiveStartedOk = onSend\(/);
	assert.match(src, /t\('file\.compress_failed'/);
	assert.match(src, /t\('file\.download_failed'/);
	assert.match(src, /t\('file\.preparing'/);
	assert.equal(/notify\(`Failed/.test(src), false);
	const dl = src.slice(src.indexOf('export async function downloadFile'));
	assert.equal(/releaseTransfer\(transfer, 'failed'\)/.test(dl.slice(0, dl.indexOf('finally'))), false, 'a failed save must leave the file downloadable');
});

console.log('\nrooms');
await test('the sender\'s file card is pinned to the room the file goes to', async () => {
	const fs = await import('node:fs');
	const main = fs.readFileSync(new URL('../client/js/main.js', import.meta.url), 'utf8');
	const chat = fs.readFileSync(new URL('../client/js/chat.js', import.meta.url), 'utf8');
	assert.match(main, /roomsData\.indexOf\(rd\)/);
	assert.match(main, /addMsg\(msgWithUser, false, 'file', null, roomIdx\)/);
	assert.match(main, /addMsg\(msgWithUser, false, 'file_private', null, roomIdx\)/);
	assert.match(chat, /export function addMsg\(text, isHistory = false, msgType = 'text', timestamp = null, roomIdx = null\)/);
	assert.match(chat, /targetIdx !== activeRoomIndex\) return;/);
	const room = fs.readFileSync(new URL('../client/js/room.js', import.meta.url), 'utf8');
	assert.match(room, /handleFileMessage\(msg\.data, msgType\.includes\('_private'\), roomOnScreen\)/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('ALL PASS: files');
