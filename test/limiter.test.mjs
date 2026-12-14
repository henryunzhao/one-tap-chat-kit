// Per-connection flood guard: generous for real use, firm against floods.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLimiter, admit, LIMIT_DEFAULTS } from '../worker/limiter.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('normal chat traffic is never limited', () => {
	const l = createLimiter(0);
	for (let i = 0; i < 2000; i++) assert.equal(admit(l, 2000, i * 200), 'ok'); // 5 msg/s for 400 s
});

// The sender paces <=5 volumes per 100 ms, each <= PACKET_BUDGET (960 KiB).
for (const [label, bytes] of [['1 recipient (large volumes)', 960 * 1024], ['50 recipients', 960 * 1024]]) {
	t('legitimate file transfer passes: ' + label, () => {
		const l = createLimiter(0);
		// Worst case: 5 full packets every 100 ms for 60 s.
		let now = 0;
		for (let tick = 0; tick < 600; tick++) {
			now = tick * 100;
			for (let k = 0; k < 5; k++) assert.equal(admit(l, bytes, now), 'ok', `tick ${tick} pkt ${k}`);
		}
	});
}

t('a flood is dropped, then the connection is closed when it persists', () => {
	const l = createLimiter(0);
	let ok = 0, drop = 0, close = 0;
	for (let i = 0; i < 5000; i++) {
		const v = admit(l, 100, 1 + (i >> 4)); // 16 msgs per ms = 16000/s
		if (v === 'ok') ok++; else if (v === 'drop') drop++; else close++;
		if (v === 'close') break;
	}
	assert.ok(ok >= LIMIT_DEFAULTS.msgCapacity, 'burst allowance is honoured');
	assert.ok(ok < 600, 'flood mostly refused: ' + ok);
	assert.equal(close, 1, 'closed exactly once');
});

t('a short burst over the limit is dropped but does not close the connection', () => {
	const l = createLimiter(0);
	let closed = false;
	for (let i = 0; i < 300; i++) if (admit(l, 10, 0) === 'close') closed = true;
	assert.equal(closed, false);
	assert.equal(admit(l, 10, 2000), 'ok', 'recovers after a pause');
});

t('byte bucket refuses sustained oversize flood', () => {
	const l = createLimiter(0);
	let refused = 0;
	for (let i = 0; i < 100; i++) if (admit(l, 8 * 1024 * 1024, i * 10) !== 'ok') refused++; // 800 MiB/s
	assert.ok(refused > 80, 'refused ' + refused);
});

t('server wires the limiter before any parsing', () => {
	const src = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
	const a = src.indexOf('admit(this.clients[clientId].limiter');
	const b = src.indexOf("if (message === 'ping')");
	const c = src.indexOf('generateKey', a);
	assert.ok(a > 0 && a < b && c > a, 'limiter runs before ping handling and key exchange');
});

console.log(`limiter tests: ${n} passed`);
