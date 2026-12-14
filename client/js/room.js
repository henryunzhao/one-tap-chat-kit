// Room management logic for NodeCrypt web client
// NodeCrypt 网页客户端的房间管理逻辑

import {
	createAvatarSVG
} from './util.avatar.js';
import {
	renderChatArea,
	addSystemMsg,
	addOtherMsg,
	updateChatInputStyle
} from './chat.js';
import {
	renderMainHeader,
	renderUserList
} from './ui.js';
import {
	escapeHTML
} from './util.string.js';
import {
	deriveRoomMaterial, sealMail, openMail, MAILBOX_MIN_PASSWORD,
	getOwnerSecret, saveOwnerSecret, newOwnerSecret, isValidOwnerSecret, getDeviceId
} from './util.roomkeys.js';
import { deriveTagRoom } from './util.tags.js';
import {
	$id,
	createElement
} from './util.dom.js';
import { t } from './util.i18n.js';
let roomsData = [];
let activeRoomIndex = -1;

// Get a new room data object
// 获取一个新的房间数据对象
export function getNewRoomData() {
	return {
		roomName: '',
		userList: [],
		userMap: {},
		myId: null,
		myUserName: '',
		chat: null,
		messages: [],
		prevUserList: [],
		knownUserIds: new Set(),
		unreadCount: 0,
		privateChatTargetId: null,
		privateChatTargetName: null
	}
}

// Switch to another room by index
// 切换到指定索引的房间
export function switchRoom(index) {
	if (index < 0 || index >= roomsData.length) return;
	activeRoomIndex = index;
	const rd = roomsData[index];
	if (typeof rd.unreadCount === 'number') rd.unreadCount = 0;
	const sidebarUsername = document.getElementById('sidebar-username');
	if (sidebarUsername) sidebarUsername.textContent = rd.myUserName;
	setSidebarAvatar(rd.myUserName);
	renderRooms(index);
	renderMainHeader();
	renderUserList(false);
	renderChatArea();
	updateChatInputStyle()
}

// Set the sidebar avatar
// 设置侧边栏头像
export function setSidebarAvatar(userName) {
	if (!userName) return;
	const svg = createAvatarSVG(userName, true);
	const el = $id('sidebar-user-avatar');
	if (el) {
		el.setAttribute('data-avatar-name', userName);
		el.setAttribute('data-avatar-self', 'true');
		const cleanSvg = svg.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
		el.innerHTML = cleanSvg
	}
}

// Render the room list
// 渲染房间列表
export function renderRooms(activeId = 0) {
	const roomList = $id('room-list');
	roomList.innerHTML = '';
	roomsData.forEach((rd, i) => {
		const div = createElement('div', {
			class: 'room' + (i === activeId ? ' active' : ''),
			onclick: () => switchRoom(i)
		});
		const safeRoomName = escapeHTML(rd.roomName);
		let unreadHtml = '';
		if (rd.unreadCount && i !== activeId) {
			unreadHtml = `<span class="room-unread-badge">${rd.unreadCount>99?'99+':rd.unreadCount}</span>`
		}
		div.innerHTML = `<div class="info"><div class="title">#${safeRoomName}</div></div>${unreadHtml}`;
		roomList.appendChild(div)
	})
}

// Text shown when the node refuses or ends a room (by WebSocket close code)
function deniedText(code) {
	if (code === 4410) return t('system.room_closed', 'This room was closed by its owner.');
	if (code === 4411) return t('system.room_expired', 'This room has expired. Ask the owner for a new link.');
	if (code === 4429) return t('system.node_busy', 'This node is busy right now. Try again in a few minutes.');
	if (code === 4404) return t('system.room_unknown', 'This tag is not set up on this node. Only the node owner can create rooms — use the link on your tag.');
	if (code === 4405) return t('system.tag_disabled', 'This tag has been switched off by the node owner.');
	if (code === 4406) return t('system.tag_expired', 'This tag link has expired. Ask the owner for a current one.');
	if (code === 4407) return t('system.tag_closed_hours', 'This table is outside opening hours. Please come back during business hours.');
	if (code === 4412) return t('system.tag_link_reset', 'This sticker was reset by the owner. Ask for a new sticker.');
	if (code === 4430) return t('system.node_disabled', 'This node has been switched off by its owner.');
	if (code === 4400) return t('system.room_bad', 'This room link is not valid.');
	return t('system.room_denied', 'This node does not allow that room. Check the room name on your tag.');
}

// Join a room
// 加入一个房间
//   ownerSecret : owner proof from an owner link (optional)
//   fromTap     : true when opened from a tap link — a visitor then does not
//                 create an owner secret of their own
//   tag         : { tagId, dayIndex } when the room comes from a stable tag link
export function joinRoom(userName, roomName, password, modal = null, onResult, ownerSecret = null, fromTap = false, tag = null) {
	const newRd = getNewRoomData();
	newRd.roomName = roomName;
	newRd.myUserName = userName;
	newRd.password = password;
	newRd.tag = tag || null;
	// Owner status is decided by the server, never by the name someone types.
	newRd.isOwner = false;
	newRd.noShare = false;
	newRd.ttlHours = 0;
	newRd.alone = false;
	newRd.mailKey = null;
	newRd.mailAllowed = (password || '').length >= MAILBOX_MIN_PASSWORD;

	// Whoever creates a room from the login form becomes its owner; the secret
	// stays on this device. Opening your own tag again on this device (or an
	// owner link on another one) proves ownership again.
	let secret = isValidOwnerSecret(ownerSecret) ? ownerSecret : getOwnerSecret();
	if (!secret && !fromTap) secret = newOwnerSecret();
	if (secret) saveOwnerSecret(secret);
	newRd.ownerSecret = secret || null;

	roomsData.push(newRd);
	const idx = roomsData.length - 1;
	switchRoom(idx);
	const sidebarUsername = $id('sidebar-username');
	if (sidebarUsername) sidebarUsername.textContent = userName;
	setSidebarAvatar(userName);
	// Room positions shift when another room is closed, so look it up by identity.
	const at = () => roomsData.indexOf(newRd);
	let closed = false;
	const callbacks = {
		onServerClosed: () => {
			if (onResult && !closed) {
				closed = true;
				onResult(false)
			}
		},		onServerSecured: () => {
			if (modal) modal.remove();
			else {
				const loginContainer = $id('login-container');
				if (loginContainer) loginContainer.style.display = 'none';
				const chatContainer = $id('chat-container');
				if (chatContainer) chatContainer.style.display = '';
				

			}
			if (onResult && !closed) {
				closed = true;
				onResult(true)
			}
			addSystemMsg(t('system.secured', 'Secure connection established'))
			if (/^Guest_/i.test(userName)) {
				addSystemMsg(t('system.name_hint', 'You joined as a guest. Change your name in Settings → Display name.'))
			}
		},
		onOwnerSecret: (secret) => {
			if (!isValidOwnerSecret(secret)) return;
			saveOwnerSecret(secret);
			newRd.ownerSecret = secret;
			addSystemMsg(t('system.owner_secret_saved',
				'Owner key saved on this device. Open Node administration and back it up now.'), true);
		},
		onServerKeyMismatch: (info) => {
			const text = t('system.key_changed',
				'This node is presenting a different security key than before. The connection was refused to protect you. If you are the node owner and just redeployed, open the admin panel to accept the new key.');
			if (at() >= 0) newRd.messages.push({ type: 'system', text });
			if (at() >= 0 && activeRoomIndex === at()) addSystemMsg(text, true);
			window.dispatchEvent(new CustomEvent('nodecrypt:key-mismatch', { detail: info || {} }));
			if (onResult && !closed) { closed = true; onResult(false); }
			if (modal) modal.remove();
			const dropIdx = at();
			if (dropIdx >= 0) roomsData.splice(dropIdx, 1);
		},
		onRoomDenied: (code) => {
			const text = deniedText(code);
			const wasShown = at() >= 0;
			if (wasShown) newRd.messages.push({ type: 'system', text });
			if (wasShown && activeRoomIndex === at()) addSystemMsg(text, true);
			window.dispatchEvent(new CustomEvent('nodecrypt:room-denied', { detail: { room: roomName, code, text } }))
			// The UI was shown optimistically on onServerSecured, before the
			// server validated the room. Roll it back: reset the login button
			// and remove the dead room so the sidebar has no ghost entry.
			// onServerSecured has usually already reported success, so do not
			// check `closed` here: the login button must always be re-enabled.
			if (onResult) {
				closed = true;
				onResult(false)
			}
			if (modal) modal.remove();
			const dropIdx = at();
			if (dropIdx >= 0) roomsData.splice(dropIdx, 1);
			if (roomsData.length) {
				switchRoom(Math.max(0, Math.min(activeRoomIndex, roomsData.length - 1)));
			} else if (!modal) {
				const loginContainer = $id('login-container');
				const chatContainer = $id('chat-container');
				if (loginContainer) loginContainer.style.display = '';
				if (chatContainer) chatContainer.style.display = 'none';
			}
		},
		onClientSecured: (user) => handleClientSecured(at(), user),
		onClientList: (list, selfId, info) => handleClientList(at(), list, selfId, info),
		onClientLeft: (clientId) => handleClientLeft(at(), clientId),
		onClientMessage: (msg) => { markActivity(); handleClientMessage(at(), msg) },
		onMailbox: (items) => receiveOfflineMessages(newRd, items),
		onMailboxReply: (reply) => {
			if (reply && reply.ok === false) {
				const why = {
					online: t('system.mail_online', 'Someone just joined — send your message again.'),
					full: t('system.mail_full', 'The mailbox is full (20 messages). Try again after they read some.'),
					size: t('system.mail_size', 'That message is too long to leave for later.')
				}[reply.e] || t('system.mail_failed', 'Could not leave the message.');
				if (activeRoomIndex === at()) addSystemMsg(why);
			}
		}
	};
	// Deriving the room keys takes a moment (PBKDF2); connect once they exist.
	deriveRoomMaterial(roomName, password).then((mat) => {
		if (at() < 0) return;                       // left before the keys were ready
		newRd.mailKey = mat.mailKey;
		const chatInst = new window.NodeCrypt(window.config, callbacks);
		chatInst.setCredentials(userName, roomName, password, {
			rid: mat.rid,
			ownerSecret: secret || '',
			deviceId: getDeviceId(),
			tagId: tag ? tag.tagId : '',
			dayIndex: tag ? tag.dayIndex : null
		});
		chatInst.connect();
		newRd.chat = chatInst
	}).catch(() => {
		if (onResult && !closed) {
			closed = true;
			onResult(false)
		}
	});
}

// ---- Offline messages ------------------------------------------------------
const MAIL_MAX_CHARS = 1000;

// Called by the composer when nobody else is in the room.
// Returns { ok: true } when the message was handed over, or { ok: false, msg }.
export function leaveOfflineMessage(rd, text) {
	if (!rd || !rd.chat || !rd.mailKey) {
		return { ok: false, msg: t('system.mail_wait', 'Still connecting — try again in a moment.') };
	}
	if (!rd.mailAllowed) {
		return { ok: false, msg: t('system.mail_need_pwd', 'Nobody else is here yet. Leaving a message for later needs a room password of at least 8 characters.') };
	}
	if (text.length > MAIL_MAX_CHARS) {
		return { ok: false, msg: t('system.mail_long', 'A message left for later can be up to 1000 characters.') };
	}
	sealMail(rd.mailKey, { n: rd.myUserName, t: text, ts: Date.now() })
		.then((blob) => { if (rd.chat) rd.chat.putMailbox(blob, String(Date.now())) })
		.catch(() => addSystemMsg(t('system.mail_failed', 'Could not leave the message.')));
	return { ok: true };
}

// Messages that were left for us while we were away.
async function receiveOfflineMessages(rd, items) {
	if (!rd || !rd.mailKey || !Array.isArray(items)) return;
	const ids = [];
	const shown = [];
	for (const it of items) {
		if (!it || typeof it.i !== 'string') continue;
		ids.push(it.i);                                   // confirm even if unreadable, so it is not resent forever
		try {
			const m = await openMail(rd.mailKey, it.m);
			if (m && typeof m.t === 'string' && typeof m.n === 'string') {
				shown.push({ n: m.n.slice(0, 15), t: m.t.slice(0, MAIL_MAX_CHARS), ts: Number(m.ts) || Number(it.t) || Date.now() });
			}
		} catch (e) { /* not decryptable: drop it */ }
	}
	if (shown.length) {
		const idx = roomsData.indexOf(rd);
		const intro = t('system.mail_intro', 'Left for you while you were away (deleted from the server now):');
		rd.messages.push({ type: 'system', text: intro, timestamp: Date.now() });
		if (idx === activeRoomIndex) addSystemMsg(intro, true);
		for (const m of shown) {
			const label = m.n + t('ui.offline_tag', ' (offline)');
			rd.messages.push({ type: 'other', text: m.t, userName: label, avatar: m.n, msgType: 'text', timestamp: m.ts });
			if (idx === activeRoomIndex) addOtherMsg(m.t, label, m.n, true, 'text', m.ts);
		}
		if (window.notifyMessage) window.notifyMessage(rd.roomName, 'text', t('system.mail_notify', 'You have messages left while you were away'));
	}
	if (ids.length && rd.chat) rd.chat.ackMailbox(ids);
}

// Idle-exit bookkeeping: any activity resets the clock.
function markActivity() {
	if (typeof window.__ncActivity === 'function') window.__ncActivity();
}

// Change the display name of the active room and broadcast it to all peers.
// 修改当前房间的昵称并广播给房间里所有人。
export function renameActive(newName) {
	const rd = roomsData[activeRoomIndex];
	if (!rd || !rd.chat || typeof rd.chat.rename !== 'function') return false;
	const name = String(newName || '').trim().slice(0, 15);
	if (!name || name === rd.myUserName) return false;
	if (!rd.chat.rename(name)) return false;
	rd.myUserName = name;
	if (rd.myId && rd.userMap && rd.userMap[rd.myId]) {
		rd.userMap[rd.myId].userName = name;
	}
	const selfIdx = (rd.userList || []).findIndex(u => u.clientId === rd.myId);
	if (selfIdx >= 0) rd.userList[selfIdx].userName = name;
	const sidebarUsername = $id('sidebar-username');
	if (sidebarUsername) sidebarUsername.textContent = name;
	setSidebarAvatar(name);
	renderMainHeader();
	renderUserList(false);
	addSystemMsg(t('system.name_changed', 'You are now known as {name}.').replace('{name}', name));
	return true;
}

// Settings panel reaches the rename function through this global to avoid a
// circular import between ui.js, room.js and util.settings.js.
if (typeof window !== 'undefined') window.__ncRenameSelf = renameActive;

// Handle the client list update
// 处理客户端列表更新
// Add a system note to a room, shown right away if that room is on screen.
function roomNote(rd, text) {
	rd.messages.push({ type: 'system', text, timestamp: Date.now() });
	if (roomsData[activeRoomIndex] === rd) addSystemMsg(text, true);
}

export function handleClientList(idx, list, selfId, info) {
	const rd = roomsData[idx];
	if (!rd) return;
	if (info) {
		rd.isOwner = !!info.owner;
		rd.noShare = !!info.noShare;
		rd.ttlHours = info.ttlHours || 0;
		rd.tagInfo = info.tag || null;
		if (rd.isOwner && !rd.ownerHintShown) {
			rd.ownerHintShown = true;
			roomNote(rd, info.claimed
				? t('system.node_claimed', "You are now the owner of this node. Only you can create rooms here — strangers who find the address cannot. Open Settings → NFC Tap Link to copy your tag link, and save your Owner link somewhere safe.")
				: t('system.room_ready', 'Room ready — open Settings → NFC Tap Link to copy your tag link.'));
		}
	}
	rd.alone = list.length === 0;
	if (rd.alone && !rd.aloneHinted) {
		// Wait a moment: people already in the room appear in the list a beat after we join.
		rd.aloneHinted = true;
		setTimeout(() => {
			if (!rd.alone || roomsData.indexOf(rd) < 0) { rd.aloneHinted = false; return; }
			roomNote(rd, rd.mailAllowed
				? t('system.alone_mail', "You're the only one here. Messages you send now are left for the next person to join — encrypted, kept up to 7 days and deleted once they read them.")
				: t('system.alone_live', "You're the only one here. Messages only reach people who are in the room at the same time."));
		}, 2500);
	}
	const oldUserIds = new Set((rd.userList || []).map(u => u.clientId));
	const newUserIds = new Set(list.map(u => u.clientId));
	for (const oldId of oldUserIds) {
		if (!newUserIds.has(oldId)) {
			handleClientLeft(idx, oldId)
		}
	}
	rd.userList = list;
	rd.userMap = {};
	list.forEach(u => {
		rd.userMap[u.clientId] = u
	});
	rd.myId = selfId;
	if (activeRoomIndex === idx) {
		renderUserList(false);
		renderMainHeader();
		updateChatInputStyle()
	}
	rd.initCount = (rd.initCount || 0) + 1;
	if (rd.initCount === 2) {
		rd.isInitialized = true;
		rd.knownUserIds = new Set(list.map(u => u.clientId))
	}
}

// Handle client secured event
// 处理客户端安全连接事件
export function handleClientSecured(idx, user) {
	const rd = roomsData[idx];
	if (!rd) return;
	rd.alone = false;
	rd.userMap[user.clientId] = user;
	const existingUserIndex = rd.userList.findIndex(u => u.clientId === user.clientId);
	if (existingUserIndex === -1) {
		rd.userList.push(user)
	} else {
		rd.userList[existingUserIndex] = user
	}
	if (activeRoomIndex === idx) {
		renderUserList(false);
		renderMainHeader();
		updateChatInputStyle()
	}
	if (!rd.isInitialized) {
		return
	}
	const isNew = !rd.knownUserIds.has(user.clientId);
	if (isNew) {
		rd.knownUserIds.add(user.clientId);		const name = user.userName || user.username || user.name || t('ui.anonymous', 'Anonymous');
		const msg = `${name} ${t('system.joined', 'joined the conversation')}`;
		rd.messages.push({
			type: 'system',
			text: msg
		});
		if (activeRoomIndex === idx) addSystemMsg(msg, true);
		if (window.notifyMessage) {
			window.notifyMessage(rd.roomName, 'system', msg)
		}
	}
}

// Handle client left event
// 处理客户端离开事件
export function handleClientLeft(idx, clientId) {
	const rd = roomsData[idx];
	if (!rd) return;
	if (rd.privateChatTargetId === clientId) {
		rd.privateChatTargetId = null;
		rd.privateChatTargetName = null;
		if (activeRoomIndex === idx) {
			updateChatInputStyle()
		}
	}
	const user = rd.userMap[clientId];
	const name = user ? (user.userName || user.username || user.name || 'Anonymous') : 'Anonymous';
	const msg = `${name} ${t('system.left', 'left the conversation')}`;
	rd.messages.push({
		type: 'system',
		text: msg
	});
	if (activeRoomIndex === idx) addSystemMsg(msg, true);
	rd.userList = rd.userList.filter(u => u.clientId !== clientId);
	delete rd.userMap[clientId];
	rd.alone = rd.userList.length === 0;
	if (activeRoomIndex === idx) {
		renderUserList(false);
		renderMainHeader();
		updateChatInputStyle()
	}
}

// Handle client message event
// 处理客户端消息事件
export function handleClientMessage(idx, msg) {
	const newRd = roomsData[idx];
	if (!newRd) return;

	// Prevent processing own messages unless it's a private message sent to oneself
	if (msg.clientId === newRd.myId && msg.userName === newRd.myUserName && !msg.type.includes('_private')) {
		return;
	}

	let msgType = msg.type || 'text';

	// Handle file messages
	if (msgType.startsWith('file_')) {
		// Part 1: Update message history and send notifications (for 'file_start' type)
		if (msgType === 'file_start' || msgType === 'file_start_private') {
			let realUserName = msg.userName;
			if (!realUserName && msg.clientId && newRd.userMap[msg.clientId]) {
				realUserName = newRd.userMap[msg.clientId].userName || newRd.userMap[msg.clientId].username || newRd.userMap[msg.clientId].name;
			}
			const historyMsgType = msgType === 'file_start_private' ? 'file_private' : 'file';
			
			const fileId = msg.data && msg.data.fileId;
			if (fileId) { // Only proceed if we have a fileId
				const messageAlreadyInHistory = newRd.messages.some(
					m => m.msgType === historyMsgType && m.text && m.text.fileId === fileId && m.userName === realUserName
				);

				if (!messageAlreadyInHistory) {
					newRd.messages.push({
						type: 'other',
						text: msg.data, // This is the file metadata object
						userName: realUserName,
						avatar: realUserName,
						msgType: historyMsgType,
						timestamp: (msg.data && msg.data.timestamp) || Date.now() 
					});
				}
			}

			const notificationMsgType = msgType.includes('_private') ? 'private file' : 'file';
			if (window.notifyMessage && msg.data && msg.data.fileName) {
				window.notifyMessage(newRd.roomName, notificationMsgType, `${msg.data.fileName}`, realUserName);
			}
		}

		// Part 2: Collect the file data, and draw it only when this room is on screen.
		// Volumes that arrive for a room the person is not looking at must still be
		// stored, or the file would never complete in that room.
		const roomOnScreen = activeRoomIndex === idx;
		if (window.handleFileMessage) {
			window.handleFileMessage(msg.data, msgType.includes('_private'), roomOnScreen);
		}
		if (!roomOnScreen && (msgType === 'file_start' || msgType === 'file_start_private')) {
			newRd.unreadCount = (newRd.unreadCount || 0) + 1;
			renderRooms(activeRoomIndex);
		}
		return; // File messages are fully handled.
	}

	// Handle image messages (both new and legacy formats)
	if (msgType === 'image' || msgType === 'image_private') {
		// Already has correct type
	} else if (!msgType.includes('_private')) {
		// Handle legacy image detection
		if (msg.data && typeof msg.data === 'string' && msg.data.startsWith('data:image/')) {
			msgType = 'image';
		} else if (msg.data && typeof msg.data === 'object' && msg.data.image) {
			msgType = 'image';
		}
	}
	let realUserName = msg.userName;
	if (!realUserName && msg.clientId && newRd.userMap[msg.clientId]) {
		realUserName = newRd.userMap[msg.clientId].userName || newRd.userMap[msg.clientId].username || newRd.userMap[msg.clientId].name;
	}

	// Add message to messages array for chat history
	roomsData[idx].messages.push({
		type: 'other',
		text: msg.data,
		userName: realUserName,
		avatar: realUserName,
		msgType: msgType,
		timestamp: Date.now()
	});

	// Only add message to chat display if it's for the active room
	if (activeRoomIndex === idx) {
		if (window.addOtherMsg) {
			window.addOtherMsg(msg.data, realUserName, realUserName, false, msgType);
		}
	} else {
		roomsData[idx].unreadCount = (roomsData[idx].unreadCount || 0) + 1;
		renderRooms(activeRoomIndex);
	}

	const notificationMsgType = msgType.includes('_private') ? `private ${msgType.split('_')[0]}` : msgType;
	if (window.notifyMessage) {
		window.notifyMessage(newRd.roomName, notificationMsgType, msg.data, realUserName);
	}
}

// Toggle private chat with a user
// 切换与某用户的私聊
export function togglePrivateChat(targetId, targetName) {
	const rd = roomsData[activeRoomIndex];
	if (!rd) return;
	if (rd.privateChatTargetId === targetId) {
		rd.privateChatTargetId = null;
		rd.privateChatTargetName = null
	} else {
		rd.privateChatTargetId = targetId;
		rd.privateChatTargetName = targetName
	}
	renderUserList();
	updateChatInputStyle()
}


// Exit the current room
// 退出当前房间
export function exitRoom() {
	if (activeRoomIndex >= 0 && roomsData[activeRoomIndex]) {
		const chatInst = roomsData[activeRoomIndex].chat;
		if (chatInst && typeof chatInst.destruct === 'function') {
			chatInst.destruct()
		} else if (chatInst && typeof chatInst.disconnect === 'function') {
			chatInst.disconnect()
		}
		roomsData[activeRoomIndex].chat = null;
		roomsData.splice(activeRoomIndex, 1);
		if (roomsData.length > 0) {
			switchRoom(0);
			return true
		} else {
			return false
		}
	}
	return false
}

// Join a room derived from a stable tag link. The room name and password are
// computed locally from the tag key and the server's day index, so the tag
// itself never has to be rewritten when the room rotates.
export async function joinTagRoom(userName, tagId, tagKey, dayIndex, onResult, ownerSecret = null, version = 1) {
	try {
		const { roomName, password } = await deriveTagRoom(tagId, tagKey, dayIndex, version);
		// The tag key stays in memory on this device only. It is never sent to
		// the server, but it lets the settings panel show the stable tag link
		// again, so the buyer can copy it without rewriting the tag.
		joinRoom(userName, roomName, password, null, onResult, ownerSecret, true, { tagId, dayIndex, tagKey, version });
		return true;
	} catch (e) {
		if (onResult) onResult(false);
		return false;
	}
}

export { roomsData, activeRoomIndex };

// Listen for sidebar username update event
// 监听侧边栏用户名更新事件
window.addEventListener('updateSidebarUsername', () => {
	if (activeRoomIndex >= 0 && roomsData[activeRoomIndex]) {
		const rd = roomsData[activeRoomIndex];
		const sidebarUsername = document.getElementById('sidebar-username');
		if (sidebarUsername && rd.myUserName) {
			sidebarUsername.textContent = rd.myUserName;
		}
		// Also update the avatar to ensure consistency
		if (rd.myUserName) {
			setSidebarAvatar(rd.myUserName);
		}
	}
});