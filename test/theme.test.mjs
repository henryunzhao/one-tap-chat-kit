// Theme contract: the skin must follow the owner's brand colour and both colour schemes.
import fs from 'node:fs';
import assert from 'node:assert/strict';

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('  PASS ' + name); };
const css = (f) => fs.readFileSync(new URL('../client/css/' + f, import.meta.url), 'utf8');
const system = css('system-ui.css');
const settings = css('settings-modern.css');

// Text colour on top of the accent (copied out of util.brand.js so no DOM is needed).
const src = fs.readFileSync(new URL('../client/js/util.brand.js', import.meta.url), 'utf8');
const fn = src.match(/export function readableOnAccent[\s\S]*?\n}\n/)[0].replace('export ', '');
const readableOnAccent = new Function(fn + ';return readableOnAccent')();

ok('system blue and brand red keep white text', () => {
	assert.equal(readableOnAccent('#007aff'), '#fff');
	assert.equal(readableOnAccent('#e11d48'), '#fff');
	assert.equal(readableOnAccent('#4f46e5'), '#fff');
});
ok('light brand colours get dark text', () => {
	assert.equal(readableOnAccent('#ffd60a'), '#000');
	assert.equal(readableOnAccent('#ffffff'), '#000');
	assert.equal(readableOnAccent('#34c759'), '#000');
});
ok('shorthand and garbage input do not throw', () => {
	assert.equal(readableOnAccent('#fff'), '#000');
	assert.equal(readableOnAccent('#000'), '#fff');
	assert.equal(readableOnAccent('nonsense'), '#fff');
});
ok('system-ui.css has a dark token set', () => {
	assert.match(system, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{/);
	assert.match(system, /color-scheme:\s*light dark/);
});
ok('accent is a token everywhere: no literal system blue outside the default token', () => {
	const lines = system.split('\n').filter((l) => /#007aff|#0a84ff|#0066d6/i.test(l));
	for (const l of lines) assert.match(l, /--color-accent:/, 'literal accent outside token: ' + l.trim());
	assert.equal(/#007aff|#0066d6/i.test(settings), false, 'settings-modern.css must not hardcode the accent');
});
ok('components read tokens for bubbles, send button and login button', () => {
	assert.match(system, /\.bubble\.me\s*\{[^}]*background:\s*var\(--color-accent\)/);
	assert.match(system, /\.send-message-btn\s*\{[^}]*background:\s*var\(--color-accent\)/);
	assert.match(system, /\.login-btn\s*\{[^}]*background:\s*var\(--color-accent\)/);
});
ok('modern.css no longer ships its own half-finished dark block', () => {
	assert.equal(/prefers-color-scheme:\s*dark/.test(css('modern.css')), false);
});

// ---- 4.3.9 regression guards for layering mistakes found in review ----------
const outsideMedia = (sheet) => sheet.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
ok('system-ui.css does not set chat paddings outside a media query (it would overwrite the phone layer)', () => {
	const flat = outsideMedia(system);
	assert.equal(/\.chat-area\s*\{[^}]*padding/.test(flat), false);
	assert.equal(/\.chat-input-area\s*\{[^}]*padding/.test(flat), false);
});
ok('phone layout keeps room under the fixed message bar', () => {
	assert.match(system, /@media \(max-width: 768px\)\s*\{[^@]*\.chat-area\s*\{\s*padding:\s*18px 16px calc\(96px \+ env\(safe-area-inset-bottom\)\)/);
});
ok('my own file card uses the field ink, not the bubble white', () => {
	assert.match(system, /\.bubble\.me \.file-message \.file-name\s*\{\s*color:\s*var\(--sys-text\)/);
	assert.match(system, /\.bubble\.me \.file-message \.file-meta[^{]*\{\s*color:\s*var\(--sys-sub\)/);
});
ok('private composer and bubbles follow tokens in both schemes', () => {
	assert.match(system, /\.chat-input-area\.private-mode \.chat-input-wrapper::before\s*\{\s*background:\s*var\(--sys-private-tint\)/);
	assert.match(system, /--sys-private-tint:[^;]*#fff/);
	const dark = system.slice(system.indexOf('@media (prefers-color-scheme: dark)'));
	assert.match(dark, /--sys-private-tint:/);
	assert.match(system, /\.bubble\.me\.private-message,\s*\.bubble\.other\.private-message\s*\{\s*background:\s*var\(--sys-private-bubble\)/);
});
ok('the login screen scrolls instead of clipping on a short screen', () => {
	assert.match(system, /\.login-container\s*\{[^}]*overflow-y:\s*auto/);
});
ok('upload modal: surface belongs to the card, not the full-screen layer', () => {
	assert.equal(/\.file-upload-modal\s*\{[^}]*background:\s*var\(--color-surface\)/.test(system), false);
	assert.match(system, /\.file-upload-container\s*\{[^}]*background:\s*var\(--color-surface\)/);
});
ok('a message left for later cannot wrap its meta line onto the text', () => {
	assert.match(system, /\.bubble-meta\s*\{\s*white-space:\s*nowrap/);
	assert.match(system, /\.bubble\.bubble-note\s*\{\s*min-width:\s*1[0-9]{2}px/);
});
ok('no accent-filled control hardcodes white text (a light brand colour would make it unreadable)', () => {
	const files = fs.readdirSync(new URL('../client/css/', import.meta.url)).filter((f) => f.endsWith('.css'));
	const offenders = [];
	for (const f of files) {
		const text = css(f).replace(/\/\*[\s\S]*?\*\//g, '');
		for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
			const body = m[2];
			const fill = /background(?:-color|-image)?\s*:[^;]*var\(--color-accent/.test(body);
			const white = /(^|[;\s])color\s*:\s*(#fff(?:fff)?|white)\b/i.test(body);
			if (fill && white) offenders.push(f + ': ' + m[1].trim().replace(/\s+/g, ' '));
		}
	}
	// Styles injected from JavaScript count too (the settings buttons and bottle buttons live there).
	const jsDir = new URL('../client/js/', import.meta.url);
	for (const f of fs.readdirSync(jsDir).filter((x) => x.endsWith('.js'))) {
		const text = fs.readFileSync(new URL(f, jsDir), 'utf8');
		for (const m of text.matchAll(/([.#][\w .#>:-]+)\{([^{}]*)\}/g)) {
			const body = m[2];
			if (/background(?:-color)?\s*:\s*var\(--color-accent/.test(body) && /(^|[;\s])color\s*:\s*(#fff(?:fff)?|white)\b/i.test(body)) offenders.push(f + ': ' + m[1].trim());
		}
	}
	assert.deepEqual(offenders, []);
});
ok('success/danger badge tokens have a dark-mode set in the last-loaded sheet', () => {
	const light = system.indexOf('--success-bg: #e7f6ee');
	const dark = system.search(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{\s*--danger-bg/);
	assert.ok(light > 0 && dark > light, 'dark override must follow the light definition');
	for (const k of ['--danger-bg', '--danger-text', '--success-bg', '--success-text']) {
		assert.match(system.slice(dark, dark + 400), new RegExp(k + ':'));
	}
	assert.equal(/--(danger|success)-(bg|text)\s*:/.test(css('modern.css')), false, 'modern.css loads earlier and must not redefine them');
});
ok('solid danger buttons keep a fixed red so white text stays readable in dark mode', () => {
	const modern = css('modern.css');
	assert.match(modern, /\.ui-btn-danger\s*\{[^}]*background:\s*var\(--danger-solid\)/);
	assert.match(css('enterprise.css'), /\.ui-btn-danger\s*\{[^}]*var\(--danger-solid/);
});
console.log(`ALL PASS: ${passed} passed, 0 failed`);
