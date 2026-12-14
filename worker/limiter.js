// Per-connection flood guard.
//
// Two token buckets per WebSocket: one counts messages, one counts bytes. The
// numbers are deliberately generous. A legitimate file transfer sends at most
// five volumes per 100 ms (<= ~50 msg/s) and is further slowed by socket
// back-pressure, so it never comes near these ceilings. A script that floods the
// node does, and is dropped first and disconnected only when it keeps going.

export const LIMIT_DEFAULTS = Object.freeze({
	msgCapacity: 200,
	msgRefillPerSec: 100,
	byteCapacity: 96 * 1024 * 1024,
	byteRefillPerSec: 48 * 1024 * 1024,
	// Close only after this many dropped messages inside one window.
	abuseDrops: 400,
	abuseWindowMs: 10000
});

export function createLimiter(now, opts = {}) {
	const o = { ...LIMIT_DEFAULTS, ...opts };
	return {
		o,
		msgTokens: o.msgCapacity,
		byteTokens: o.byteCapacity,
		last: now,
		drops: 0,
		windowStart: now
	};
}

// Returns 'ok' | 'drop' | 'close'.
export function admit(limiter, bytes, now) {
	const o = limiter.o;
	const elapsed = Math.max(0, now - limiter.last) / 1000;
	limiter.last = now;
	limiter.msgTokens = Math.min(o.msgCapacity, limiter.msgTokens + elapsed * o.msgRefillPerSec);
	limiter.byteTokens = Math.min(o.byteCapacity, limiter.byteTokens + elapsed * o.byteRefillPerSec);

	if (limiter.msgTokens >= 1 && limiter.byteTokens >= bytes) {
		limiter.msgTokens -= 1;
		limiter.byteTokens -= bytes;
		return 'ok';
	}

	if (now - limiter.windowStart > o.abuseWindowMs) {
		limiter.windowStart = now;
		limiter.drops = 0;
	}
	limiter.drops += 1;
	return limiter.drops >= o.abuseDrops ? 'close' : 'drop';
}
