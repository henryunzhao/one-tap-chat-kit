// A bottle is one line of plain text with no links. The hint under the box says
// so; this is what enforces it, so the hint is not just a wish.
const LINK_RE = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|cn|co|me|app|ly|xyz|top)\b\/?)/i;

export function normalizeFlowText(raw) {
	const text = String(raw == null ? '' : raw).replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
	if (!text) return { ok: false, error: 'empty', text: '' };
	if (LINK_RE.test(text)) return { ok: false, error: 'link', text };
	return { ok: true, text };
}
