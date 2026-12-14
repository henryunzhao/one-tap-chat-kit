// The buyer's admin panel.
//
// This is the thing that makes the product sellable to a stranger: after
// deploying, the buyer renames the product, creates tags, sets how long a room
// lasts, and has a kill switch — all without redeploying or rewriting a tag.
//
// It is reachable only with the owner secret, which the server verifies on
// every request. There is no separate account system to set up, which is the
// point: zero added friction for the buyer.

import { t } from './util.i18n.js';
import { escapeHTML } from './util.string.js';
import { showAlert, showConfirm } from './util.dialog.js';
import {
	newTagId, buildTagLink, isValidTagId, isValidTagKey, deriveTagKey
} from './util.tags.js';
import { getMasterSeed, hasMasterSeed } from './util.seed.js';
import { applyOwnerBackup, openRestoreDialog } from './util.restore.js';
import { ensureOwnerFlowGroup } from './util.flow.js';
import { getOwnerSecret, saveOwnerSecret, isValidOwnerSecret } from './util.roomkeys.js';
import { createOwnerBackup } from './util.backup.js';
import { brand, applyBrandToDocument, onBrandChange } from './util.brand.js';

let panelRoot = null;
let ownerSecret = null;

// ---- HTTP helpers -----------------------------------------------------------

async function api(path, method, body) {
	const res = await fetch(path, {
		method: method || 'GET',
		headers: {
			'Content-Type': 'application/json',
			'x-owner-secret': ownerSecret || ''
		},
		body: body ? JSON.stringify(body) : undefined
	});
	let data = null;
	try { data = await res.json(); } catch (e) { data = null; }
	if (!res.ok || !data || data.ok !== true) {
		const err = new Error((data && data.error) || ('http_' + res.status));
		err.code = (data && data.error) || ('http_' + res.status);
		throw err;
	}
	return data;
}

// ---- Rendering --------------------------------------------------------------

export function adminSectionHtml() {
	return `
		<div id="admin-panel">
			<div id="admin-body">
				<div class="settings-section"><div class="settings-item-desc">${t('admin.loading', 'Loading…')}</div></div>
			</div>
		</div>
	`;
}

export async function bindAdminPanel(root, secret) {
	panelRoot = root;
	ownerSecret = secret;
	const body = root ? root.querySelector('#admin-body') : null;
	if (!body) return;
	if (!ownerSecret) {
		body.innerHTML = `<div class="settings-item-desc">${escapeHTML(t('admin.need_owner', 'Open your owner link to administer this node.'))}</div>`;
		return;
	}

	let state;
	try {
		state = await api('/api/admin/state');
	} catch (e) {
		body.innerHTML = `<div class="settings-item-desc">${escapeHTML(
			e.code === 'forbidden'
				? t('admin.forbidden', 'This device is not the owner of this node.')
				: t('admin.load_failed', 'Could not load the admin panel.')
		)}</div>`;
		return;
	}

	render(body, state);
}

function render(body, state) {
	body.innerHTML = '';

	body.appendChild(brandBlock(state.brand));
	body.appendChild(tagsBlock(state.tags));
	body.appendChild(backupBlock());
	body.appendChild(securityBlock(state));
	body.appendChild(reportsBlock(state.reports));
}

// ---- Brand ------------------------------------------------------------------

function brandBlock(currentBrand) {
	const wrap = el('div', 'settings-section');
	wrap.appendChild(sectionTitle(t('admin.brand', 'Your brand')));

	const note = el('div', 'settings-item-desc');
	note.textContent = t('admin.brand_note',
		'These values replace every mention of a vendor name on this node. Changes apply immediately — no redeploy, no rewriting tags.');
	wrap.appendChild(note);

	const fields = [
		['name', t('admin.brand_name', 'Product name'), 'e.g. Acme Chat'],
		['tagline', t('admin.brand_tagline', 'Tagline'), 'e.g. Tap to talk to our team'],
		['footer', t('admin.brand_footer', 'Footer text (leave empty for none)'), ''],
		['contactEmail', t('admin.brand_email', 'Contact email for abuse reports'), 'you@example.com'],
		['privacyUrl', t('admin.brand_privacy', 'Privacy policy URL'), 'https://…'],
		['termsUrl', t('admin.brand_terms', 'Terms URL'), 'https://…']
	];

	const inputs = {};
	for (const [key, label, placeholder] of fields) {
		// A two-column grid instead of .settings-item's horizontal flex keeps
		// Chinese labels on one line even when the input is 100% wide.
		const row = el('div', 'admin-form-row');
		const input = document.createElement('input');
		input.type = 'text';
		input.id = 'admin-brand-' + key;
		input.value = currentBrand[key] || '';
		input.placeholder = placeholder;
		input.maxLength = 400;

		const lab = el('label', 'admin-form-label');
		lab.htmlFor = input.id;
		lab.textContent = label;
		row.appendChild(lab);
		row.appendChild(input);
		inputs[key] = input;
		wrap.appendChild(row);
	}

	const save = button(t('admin.brand_save', 'Save brand'), 'ui-btn-primary');
	save.onclick = async () => {
		save.disabled = true;
		const payload = {};
		for (const key of Object.keys(inputs)) payload[key] = inputs[key].value;
		try {
			const res = await api('/api/admin/brand', 'POST', { brand: payload });
			// Reflect it immediately, without a reload.
			Object.assign(brand(), res.brand);
			applyBrandToDocument();
			window.dispatchEvent(new CustomEvent('brandChange', { detail: res.brand }));
			save.textContent = t('admin.saved', 'Saved');
		} catch (e) {
			await showAlert(t('admin.brand_failed', 'Could not save the brand settings.'));
		} finally {
			save.disabled = false;
			setTimeout(() => { save.textContent = t('admin.brand_save', 'Save brand'); }, 1500);
		}
	};
	wrap.appendChild(save);

	return wrap;
}

// ---- Tags -------------------------------------------------------------------

function tagsBlock(tags) {
	const wrap = el('div', 'settings-section');
	wrap.appendChild(sectionTitle(t('admin.tags', 'NFC tags')));

	const note = el('div', 'settings-item-desc');
	note.textContent = t('admin.tags_note',
		'Links are rebuilt from your master seed, so you can show any tag again after a new phone or a cleared browser. Resetting a link invalidates the printed sticker.');
	wrap.appendChild(note);
	if (!hasMasterSeed()) {
		const warn = el('div', 'settings-item-desc ui-warn');
		warn.textContent = t('admin.seed_missing',
			'No master seed on this device. Back up your owner file before creating tags.');
		wrap.appendChild(warn);
	}

	const list = el('div', '');
	if (!tags.length) {
		const empty = el('div', 'settings-item-desc');
		empty.textContent = t('admin.no_tags', 'No tags yet. Create one below.');
		list.appendChild(empty);
	}
	for (const tag of tags) list.appendChild(tagRow(tag));
	wrap.appendChild(list);

	const create = button(t('admin.tag_create', 'Create a tag'), 'ui-btn-primary');
	create.onclick = async () => {
		if (tags.length && !(await requireSeed())) return;
		let backupDone = false;
		try { backupDone = localStorage.getItem('nfc_backup_done') === '1'; } catch (e) {}
		if (!tags.length && !backupDone) {
			const proceed = await showConfirm(
				t('admin.backup_before_tag', 'You have not downloaded your Owner Backup yet. If you lose this browser, you cannot recover or manage these NFC tags. Create a tag anyway?'),
				{ danger: true }
			);
			if (!proceed) return;
		}
		create.disabled = true;
		try {
			const tagId = newTagId();
			const version = 1;
			const seed = getMasterSeed();
			await ensureOwnerFlowGroup(seed);
			const tagKey = await deriveTagKey(seed, tagId, version);
			const res = await api('/api/admin/tag', 'POST', {
				id: tagId,
				label: t('admin.default_label', 'My tag'),
				mode: 'daily',
				validDays: 1,
				tzOffsetMinutes: -new Date().getTimezoneOffset(),
				rotateHour: 0,
				version
			});
			const url = buildTagLink(tagId, tagKey, undefined, version);
			list.appendChild(tagRow(res.tag, url, true));
			await showAlert(
				t('admin.tag_created', 'Tag created. Write this link to your NFC tag:') + '\n\n' + url
			);
			try { await navigator.clipboard.writeText(url); } catch (e) { /* clipboard may be unavailable */ }
		} catch (e) {
			await showAlert(t('admin.tag_create_failed', 'Could not create the tag.'));
		} finally {
			create.disabled = false;
		}
	};
	wrap.appendChild(create);

	return wrap;
}

// Without the master seed, getMasterSeed() would silently invent a NEW one and
// every link derived from it would differ from the stickers already printed.
// A device that administers existing tags but has no seed must restore first.
async function requireSeed() {
	if (hasMasterSeed()) return true;
	await showAlert(t('admin.seed_missing', 'This device does not have your master seed. Restore your Owner backup first, otherwise new links will not match the stickers you already printed.'));
	openRestoreDialog();
	return false;
}

function tagRow(tag, url, isNew) {
	const row = el('div', 'settings-item');
	row.style.cssText = 'display:block;padding:10px 0;border-top:1px solid #e5e5ea;';

	const head = el('div', '');
	head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;';

	const title = el('div', '');
	title.style.fontWeight = '600';
	title.textContent = tag.label || tag.id;
	head.appendChild(title);

	const badge = el('span', 'ui-badge ' + (tag.enabled ? 'is-on' : 'is-off'));
	badge.textContent = tag.enabled ? t('admin.tag_on', 'active') : t('admin.tag_off', 'off');
	head.appendChild(badge);
	row.appendChild(head);

	const detail = el('div', 'settings-item-desc');
	detail.style.marginTop = '4px';
	detail.textContent = describeTag(tag);
	row.appendChild(detail);

	const link = el('div', 'nfc-preview');
	link.textContent = url || t('admin.link_rebuilding', 'Rebuilding link…');
	row.appendChild(link);
	if (!url && !hasMasterSeed()) {
		link.textContent = t('admin.link_failed', 'Import your owner backup to rebuild this link.');
	} else if (!url) {
		ensureOwnerFlowGroup(getMasterSeed()).then(() => deriveTagKey(getMasterSeed(), tag.id, tag.version || 1))
			.then(key => { link.textContent = buildTagLink(tag.id, key, undefined, tag.version || 1); })
			.catch(() => { link.textContent = t('admin.link_failed', 'Import your owner backup to rebuild this link.'); });
	}

	const fieldsGrid = el('div', 'admin-tag-fields');
	const addField = (labelText, inputEl, fullWidth) => {
		const box = el('div', 'admin-tag-field' + (fullWidth ? ' admin-tag-field-full' : ''));
		const lab = document.createElement('label');
		lab.textContent = labelText;
		if (inputEl.id) lab.htmlFor = inputEl.id;
		box.appendChild(lab);
		box.appendChild(inputEl);
		fieldsGrid.appendChild(box);
	};

	const modeSelect = document.createElement('select');
	modeSelect.id = 'tag-mode-' + tag.id;
	modeSelect.className = 'language-select';
	for (const [value, label] of [
		['daily', t('admin.mode_daily', 'New room every day')],
		['weekly', t('admin.mode_weekly', 'New room every week')],
		['fixed', t('admin.mode_fixed', 'One room, never rotates')]
	]) {
		const opt = document.createElement('option');
		opt.value = value;
		opt.textContent = label;
		if (tag.mode === value) opt.selected = true;
		modeSelect.appendChild(opt);
	}
	addField(t('admin.tag_mode_label', 'Room rotation'), modeSelect, true);

	const daysInput = document.createElement('input');
	daysInput.id = 'tag-days-' + tag.id;
	daysInput.type = 'number';
	daysInput.min = '0';
	daysInput.max = '3650';
	daysInput.value = String(tag.validDays === undefined ? 1 : tag.validDays);
	daysInput.title = t('admin.valid_days', 'How many days a room stays open (0 = forever)');
	daysInput.className = 'ui-field ui-field-sm';
	addField(t('admin.tag_days_label', 'Valid days (0 = forever)'), daysInput, true);

	const fromInput = document.createElement('input');
	fromInput.id = 'tag-from-' + tag.id;
	fromInput.type = 'time';
	fromInput.value = minutesToTime(tag.openFrom);
	fromInput.title = t('admin.hours_from', 'Opening time (blank = always open)');
	fromInput.className = 'ui-field ui-field-sm';
	addField(t('admin.tag_open_from_label', 'Open from (blank = 24/7)'), fromInput, false);

	const toInput = document.createElement('input');
	toInput.id = 'tag-to-' + tag.id;
	toInput.type = 'time';
	toInput.value = minutesToTime(tag.openTo);
	toInput.title = t('admin.hours_to', 'Closing time (blank = always open)');
	toInput.className = 'ui-field ui-field-sm';
	addField(t('admin.tag_open_to_label', 'Open until (blank = 24/7)'), toInput, false);

	row.appendChild(fieldsGrid);
	const controls = el('div', 'nfc-row');

	const save = button(t('admin.save', 'Save'), 'ui-btn-primary');
	save.onclick = async () => {
		save.disabled = true;
		try {
			const res = await api('/api/admin/tag/' + encodeURIComponent(tag.id), 'PUT', {
				mode: modeSelect.value,
				validDays: Number(daysInput.value),
				tzOffsetMinutes: -new Date().getTimezoneOffset(),
				openFrom: toMinutes(fromInput.value),
				openTo: toMinutes(toInput.value)
			});
			detail.textContent = describeTag(res.tag);
			save.textContent = t('admin.saved', 'Saved');
		} catch (e) {
			await showAlert(t('admin.tag_save_failed', 'Could not save the tag.'));
		} finally {
			save.disabled = false;
			setTimeout(() => { save.textContent = t('admin.save', 'Save'); }, 1500);
		}
	};
	controls.appendChild(save);

	const toggle = button(tag.enabled ? t('admin.tag_disable', 'Turn off') : t('admin.tag_enable', 'Turn on'));
	toggle.onclick = async () => {
		toggle.disabled = true;
		try {
			const res = await api('/api/admin/tag/' + encodeURIComponent(tag.id), 'PUT', { enabled: !tag.enabled });
			badge.textContent = res.tag.enabled ? t('admin.tag_on', 'active') : t('admin.tag_off', 'off');
			badge.className = 'ui-badge ' + (res.tag.enabled ? 'is-on' : 'is-off');
			toggle.textContent = res.tag.enabled ? t('admin.tag_disable', 'Turn off') : t('admin.tag_enable', 'Turn on');
			tag.enabled = res.tag.enabled;
		} catch (e) {
			await showAlert(t('admin.tag_save_failed', 'Could not save the tag.'));
		} finally {
			toggle.disabled = false;
		}
	};
	controls.appendChild(toggle);

	const reset = button(t('admin.tag_reset', 'Reset link'), 'ui-btn-danger');
	reset.onclick = async () => {
		if (!(await requireSeed())) return;
		const ok = await showConfirm(
			t('admin.tag_reset_confirm', 'Reset this link? The sticker already written must be replaced.'),
			{ danger: true }
		);
		if (!ok) return;
		reset.disabled = true;
		try {
			const res = await api('/api/admin/tag/' + encodeURIComponent(tag.id) + '/reset', 'POST', {});
			tag.version = res.tag.version;
			await ensureOwnerFlowGroup(getMasterSeed());
			link.textContent = buildTagLink(tag.id, await deriveTagKey(getMasterSeed(), tag.id, tag.version), undefined, tag.version);
			await showAlert(t('admin.tag_reset_done', 'Link reset. Rewrite this sticker before using it again.'));
		} catch (e) {
			await showAlert(t('admin.tag_reset_failed', 'Could not reset this link.'));
		} finally {
			reset.disabled = false;
		}
	};
	controls.appendChild(reset);

	const remove = button(t('admin.tag_delete', 'Delete'), 'ui-btn-danger');
	remove.classList.add('ui-btn-danger');
	remove.onclick = async () => {
		const ok = await showConfirm(
			t('admin.tag_delete_confirm', 'Delete this tag? Links already written to it will stop working.'),
			{ danger: true }
		);
		if (!ok) return;
		try {
			await api('/api/admin/tag/' + encodeURIComponent(tag.id), 'DELETE');
			row.remove();
		} catch (e) {
			await showAlert(t('admin.tag_delete_failed', 'Could not delete the tag.'));
		}
	};
	controls.appendChild(remove);

	row.appendChild(controls);
	return row;
}

function describeTag(tag) {
	const parts = [];
	if (tag.mode === 'fixed') {
		parts.push(t('admin.desc_fixed', 'one permanent room'));
	} else if (tag.mode === 'weekly') {
		parts.push(t('admin.desc_weekly', 'a new room each week'));
	} else {
		parts.push(t('admin.desc_daily', 'a new room each day'));
	}
	const days = Number(tag.validDays || 0);
	parts.push(days > 0
		? t('admin.desc_valid', 'each room stays open {n} day(s)').replace('{n}', days)
		: t('admin.desc_forever', 'rooms never expire'));
	if (tag.openFrom !== null && tag.openTo !== null && tag.openFrom !== undefined && tag.openTo !== undefined) {
		parts.push(t('admin.desc_hours', 'open {a}–{b}')
			.replace('{a}', minutesToTime(tag.openFrom)).replace('{b}', minutesToTime(tag.openTo)));
	}
	if ((tag.version || 1) > 1) parts.push(t('admin.desc_version', 'link v{n}').replace('{n}', tag.version));
	return parts.join(' · ');
}

// ---- Encrypted owner backup -------------------------------------------------

function backupBlock() {
	const wrap = el('div', 'settings-section');
	wrap.appendChild(sectionTitle(t('admin.backup_title', 'Owner backup')));

	const note = el('div', 'settings-item-desc');
	note.textContent = t('admin.backup_note',
		'The master seed rebuilds every sticker link; the owner key administers this node. Both are encrypted in the backup file with a passphrase you choose. Losing the seed means rewriting every sticker.');
	wrap.appendChild(note);

	const pass = document.createElement('input');
	pass.type = 'password';
	pass.placeholder = t('admin.backup_passphrase', 'Backup passphrase (8+ characters)');
	pass.className = 'ui-field';
	pass.style.cssText = 'width:100%;box-sizing:border-box;margin:10px 0';
	wrap.appendChild(pass);

	const actions = el('div', 'nfc-row');
	const download = button(t('admin.backup_download', 'Download encrypted backup'), 'ui-btn-primary');
	download.onclick = async () => {
		try {
			const blob = new Blob([await createOwnerBackup(pass.value, {
				masterSeed: getMasterSeed(),
				ownerSecret: getOwnerSecret()
			})], { type: 'application/json' });
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'owner-backup.json';
			a.click();
			const href = a.href;
			setTimeout(() => { try { URL.revokeObjectURL(href); } catch (e) {} }, 10000);
			try { localStorage.setItem('nfc_backup_done', '1'); } catch (e) {}
			await showAlert(t('admin.backup_saved', 'Backup downloaded. Store it away from this device.'));
		} catch (e) {
			await showAlert(t('admin.backup_failed', 'Could not create the backup. Use at least 8 characters.'));
		}
	};
	actions.appendChild(download);

	const file = document.createElement('input');
	file.type = 'file';
	file.accept = '.json,application/json';
	file.style.cssText = 'display:none';
	const restore = button(t('admin.backup_restore', 'Restore from backup'));
	restore.onclick = () => file.click();
	file.onchange = async () => {
		const chosen = file.files && file.files[0];
		if (!chosen) return;
		try {
			const r = await applyOwnerBackup(await chosen.text(), pass.value);
			await showAlert(r.owner
				? t('admin.backup_restored', 'Backup restored. Reloading the panel.')
				: t('restore.seed_only', 'Your tag links are restored, but this node no longer accepts that owner key (it was reset). Use a new CLAIM_TOKEN together with RESET_OWNER to take the node back.'));
			window.location.reload();
		} catch (e) {
			await showAlert(t('admin.backup_restore_failed', 'Could not restore that file. Check the passphrase.'));
		}
	};
	actions.appendChild(restore);
	actions.appendChild(file);
	wrap.appendChild(actions);

	return wrap;
}

// ---- Security: fingerprint + kill switch ------------------------------------

function securityBlock(state) {
	const wrap = el('div', 'settings-section');
	wrap.appendChild(sectionTitle(t('admin.security', 'Security')));

	const fp = el('div', 'settings-item');
	const fpLabel = el('div', 'settings-item-label');
	const fpTitle = el('div', '');
	fpTitle.textContent = t('admin.fingerprint', 'Node security key fingerprint');
	fpLabel.appendChild(fpTitle);
	const fpDesc = el('div', 'settings-item-desc');
	fpDesc.textContent = state.serverKeyFingerprint || t('admin.fingerprint_unknown', 'not available yet');
	fpLabel.appendChild(fpDesc);
	fp.appendChild(fpLabel);
	wrap.appendChild(fp);

	const fpNote = el('div', 'settings-item-desc');
	fpNote.textContent = t('admin.fingerprint_note',
		'Browsers remember this fingerprint and refuse to connect if it changes. If you redeployed this node and the change is legitimate, use the button below on each device you own.');
	wrap.appendChild(fpNote);

	const retrust = button(t('admin.retrust', 'Trust this node again on this device'));
	retrust.style.marginTop = '8px';
	retrust.onclick = async () => {
		try {
			const res = await fetch('/api/status', { cache: 'no-store' });
			const data = await res.json();
			const fp = data && data.serverKeyFingerprint;
			if (!fp) throw new Error('no fingerprint');
			const configured = String((brand() && brand().pinnedServerKeyFingerprint) || '').trim();
			if (configured && configured !== fp) {
				await showAlert(t('admin.retrust_pin_blocked',
					'This build pins a different fingerprint. Clear pinnedServerKeyFingerprint in brand settings first.'));
				return;
			}
			try { localStorage.setItem('nodecrypt_server_key_fp', fp); } catch (e) { /* private mode */ }
			await showAlert(t('admin.retrust_done', 'This node is trusted again on this device. The page will reload.'));
			window.location.reload();
		} catch (e) {
			await showAlert(t('admin.retrust_failed', 'Could not read the current node key. Check the connection and try again.'));
		}
	};
	wrap.appendChild(retrust);

	const plainRow = el('div', 'settings-item');
	const plainLabel = el('div', 'settings-item-label');
	const plainTitle = el('div', '');
	plainTitle.textContent = t('admin.plain_reports', 'Let reporters attach the exact text');
	plainLabel.appendChild(plainTitle);
	const plainDesc = el('div', 'settings-item-desc');
	plainDesc.textContent = t('admin.plain_reports_desc', 'Off by default. When on, a visitor may choose to send up to 500 characters of the offending message; it is stored unencrypted on your node until you clear reports.');
	plainLabel.appendChild(plainDesc);
	plainRow.appendChild(plainLabel);
	const plainSwitch = document.createElement('label');
	plainSwitch.className = 'switch';
	const plainBox = document.createElement('input');
	plainBox.type = 'checkbox';
	plainBox.checked = !!state.node.allowPlainReports;
	const plainSlider = document.createElement('span');
	plainSlider.className = 'slider';
	plainSwitch.appendChild(plainBox);
	plainSwitch.appendChild(plainSlider);
	plainBox.onchange = async () => {
		plainBox.disabled = true;
		try {
			const res = await api('/api/admin/reports/plain', 'POST', { allow: plainBox.checked });
			state.node.allowPlainReports = !!res.allowPlainReports;
			plainBox.checked = state.node.allowPlainReports;
		} catch (e) {
			plainBox.checked = !plainBox.checked;
			await showAlert(t('admin.save_failed', 'Could not save. Try again.'));
		} finally {
			plainBox.disabled = false;
		}
	};
	plainRow.appendChild(plainSwitch);
	wrap.appendChild(plainRow);

	const kill = el('div', 'settings-item');
	const killLabel = el('div', 'settings-item-label');
	const killTitle = el('div', '');
	killTitle.textContent = t('admin.kill', 'Emergency shut-off');
	killLabel.appendChild(killTitle);
	const killDesc = el('div', 'settings-item-desc');
	killDesc.textContent = state.node.disabled
		? t('admin.kill_on', 'This node is currently switched off. Nobody can connect.')
		: t('admin.kill_desc', 'Disconnects everyone immediately and refuses new connections until you switch it back on.');
	killLabel.appendChild(killDesc);
	kill.appendChild(killLabel);

	const killBtn = button(state.node.disabled ? t('admin.kill_turn_on', 'Turn node back on') : t('admin.kill_btn', 'Shut this node down'));
	killBtn.classList.add(state.node.disabled ? 'ui-btn-neutral' : 'ui-btn-danger');
	killBtn.onclick = async () => {
		const turningOff = !state.node.disabled;
		if (turningOff) {
			const ok = await showConfirm(
				t('admin.kill_confirm', 'Shut this node down now? Everyone is disconnected and nobody can connect until you turn it back on.'),
				{ danger: true }
			);
			if (!ok) return;
		}
		killBtn.disabled = true;
		try {
			const res = await api('/api/admin/disable', 'POST', { disabled: turningOff });
			state.node.disabled = res.disabled;
			killDesc.textContent = res.disabled
				? t('admin.kill_on', 'This node is currently switched off. Nobody can connect.')
				: t('admin.kill_desc', 'Disconnects everyone immediately and refuses new connections until you switch it back on.');
			killBtn.textContent = res.disabled ? t('admin.kill_turn_on', 'Turn node back on') : t('admin.kill_btn', 'Shut this node down');
			killBtn.classList.toggle('ui-btn-neutral', res.disabled);
			killBtn.classList.toggle('ui-btn-danger', !res.disabled);
		} catch (e) {
			await showAlert(t('admin.kill_failed', 'Could not change the node state.'));
		} finally {
			killBtn.disabled = false;
		}
	};
	kill.appendChild(killBtn);
	wrap.appendChild(kill);

	return wrap;
}

// ---- Reports ----------------------------------------------------------------

function reportsBlock(reports) {
	const wrap = el('div', 'settings-section');
	wrap.appendChild(sectionTitle(t('admin.reports', 'Abuse reports')));

	const note = el('div', 'settings-item-desc');
	note.textContent = t('admin.reports_note',
		'Reports contain the room, the time, a fixed reason and a coarse caller address. Exact text appears only when the reporter chose to attach it.');
	wrap.appendChild(note);

	if (!reports.length) {
		const empty = el('div', 'settings-item-desc');
		empty.textContent = t('admin.no_reports', 'No reports.');
		wrap.appendChild(empty);
		return wrap;
	}

	for (const r of reports.slice(0, 20)) {
		const row = el('div', 'settings-item');
		const label = el('div', 'settings-item-label');
		const title = el('div', '');
		title.textContent = '#' + String(r.room || '').slice(0, 12) + ' · ' + new Date(r.ts || 0).toLocaleString();
		label.appendChild(title);
		if (r.reason) {
			const desc = el('div', 'settings-item-desc');
			desc.textContent = t('report.' + r.reason, r.reason);
			label.appendChild(desc);
		}
		if (r.plain) {
			const plain = el('div', 'settings-item-desc');
			plain.textContent = r.plain;
			label.appendChild(plain);
		}
		row.appendChild(label);
		wrap.appendChild(row);
	}

	const clear = button(t('admin.reports_clear', 'Clear all reports'), 'ui-btn-danger');
	clear.onclick = async () => {
		const ok = await showConfirm(t('admin.reports_clear_confirm', 'Delete all stored reports?'), { danger: true });
		if (!ok) return;
		try {
			await api('/api/admin/reports/clear', 'POST', {});
			wrap.querySelectorAll('.settings-item').forEach(n => n.remove());
		} catch (e) {
			await showAlert(t('admin.reports_clear_failed', 'Could not clear the reports.'));
		}
	};
	wrap.appendChild(clear);

	return wrap;
}

// ---- Small DOM helpers ------------------------------------------------------

function el(tag, className) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	return node;
}

function toMinutes(value) {
	if (!value) return null;
	const parts = String(value).split(':');
	if (parts.length !== 2) return null;
	const h = Number(parts[0]); const m = Number(parts[1]);
	return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

function minutesToTime(value) {
	if (value === null || value === undefined) return '';
	const n = Number(value);
	if (!Number.isFinite(n)) return '';
	return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
}

function sectionTitle(text) {
	const node = el('div', 'settings-section-title');
	node.textContent = text;
	return node;
}

function button(text, variant) {
	const b = document.createElement('button');
	b.type = 'button';
	b.className = 'nfc-copy-btn' + (variant ? ' ' + variant : '');
	b.textContent = text;
	return b;
}

export { isValidTagId, isValidTagKey };
