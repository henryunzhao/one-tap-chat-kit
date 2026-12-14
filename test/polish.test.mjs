// 4.3.11 polish: Flow text rules, emoji support, accessibility hooks, wording.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeFlowText } from '../client/js/util.flowtext.js';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  PASS ' + name); };

t('Flow: newlines become spaces, plain text passes', () => {
	const r = normalizeFlowText('  hello\n\nthere \r\n friend  ');
	assert.deepEqual(r, { ok: true, text: 'hello there friend' });
});
t('Flow: links are refused, in several spellings', () => {
	for (const bad of ['see http://x.io', 'HTTPS://EVIL.TEST/a', 'go to www.example.org', 'visit evil.com/pay', 'a\nhttps://x.y'])
		assert.equal(normalizeFlowText(bad).ok, false, bad);
});
t('Flow: ordinary sentences are not mistaken for links', () => {
	for (const ok of ['Great coffee, thanks!', 'Table 3 says hi :)', 'Is it 9.5 or 10.5?', '谢谢，很好喝', 'e.g. a latte'])
		assert.equal(normalizeFlowText(ok).ok, true, ok);
});
t('Flow: empty stays empty (silently ignored)', () => {
	assert.equal(normalizeFlowText(' \n ').error, 'empty');
});
t('Flow composer uses the normaliser before sending', () => {
	const src = read('client/js/util.flow.js');
	assert.match(src, /normalizeFlowText\(/);
	assert.match(src, /flow\.no_links/);
});
t('emoji list has nothing newer than Unicode 16 (older phones draw boxes)', () => {
	const d = JSON.parse(read('client/public/emoji/en.json'));
	assert.ok(d.length > 1800);
	for (const e of d) {
		assert.ok(e.version < 17, e.emoji);
		for (const s of e.skins || []) assert.ok(s.version < 17, s.emoji);
	}
});
t('composer is exposed as a multi-line textbox with a translated name', () => {
	const html = read('client/index.html');
	assert.match(html, /class="input-message-input[^"]*"[^>]*role="textbox"[^>]*aria-multiline="true"/);
	assert.match(read('client/js/util.i18n.js'), /chat\.message_input/);
});
t('upload dialog: role, labelled, Esc to close, focus returns', () => {
	const src = read('client/js/util.fileUpload.js');
	assert.match(src, /role: 'dialog'/);
	assert.match(src, /'aria-modal': 'true'/);
	assert.match(src, /aria-labelledby/);
	assert.match(src, /e\.key === 'Escape'/);
	assert.match(src, /returnTo\.focus\(\)/);
});
t('empty composer drops the stray <br> so the placeholder returns', () => {
	assert.match(read('client/js/util.image.js'), /nodeName === 'BR'[\s\S]{0,80}replaceChildren\(\)/);
});
t('Chinese UI says 节点所有者, not 车主, and the site eyebrow is neutral', () => {
	for (const f of ['client/js/util.i18n.js', 'site/index.html', 'README.md', 'MANUAL-EN.md'])
		assert.equal(read(f).includes('车主'), false, f);
	assert.match(read('client/js/util.i18n.js'), /节点所有者备份/);
});
t('privacy copy no longer claims complete anonymity or that nothing is collected', () => {
	const s = read('client/js/util.i18n.js');
	assert.equal(/Complete Anonymity|完全匿名|no personal information collected|不收集任何个人信息/i.test(s), false);
	assert.match(s, /network addresses may be processed temporarily/i);
	assert.match(s, /临时处理网络地址/);
});
t('site dismiss button is translatable', () => {
	assert.match(read('site/index.html'), /data-i18n-aria="notice_dismiss"/);
});
console.log(`polish tests: ${n} passed`);
