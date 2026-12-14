// Import necessary modules
// 导入必要的模块
import { deflate, Inflate } from 'fflate';
import { showFileUploadModal } from './util.fileUpload.js';
import { t } from './util.i18n.js';

// ---- Limits -----------------------------------------------------------------
// Everything a member sends in a file message is untrusted, and a phone holds
// the whole transfer in memory, so every dimension is bounded.
export const MAX_FILE_BYTES = 25 * 1024 * 1024;          // per transfer, before compression
export const MAX_FILES_PER_SEND = 100;
export const MAX_VOLUME_RAW = 256 * 1024;                // largest volume a sender may use
export const MIN_VOLUME_RAW = 8 * 1024;                  // smallest (big rooms)
export const MAX_VOLUME_B64 = Math.ceil(MAX_VOLUME_RAW / 3) * 4;
export const MAX_COMPRESSED_BYTES = MAX_FILE_BYTES + 64 * 1024;   // deflate can expand a little
export const MAX_FILE_VOLUMES = Math.ceil(MAX_COMPRESSED_BYTES / MIN_VOLUME_RAW) + 1;
export const MAX_INCOMING_ACTIVE = 4;                    // transfers being received at once
export const MAX_RETAINED_CHARS = 120 * 1024 * 1024;     // base64 text held for all transfers together
export const INCOMING_IDLE_MS = 5 * 60 * 1000;           // drop a transfer that stalls this long
// One relay packet is every recipient's copy of a volume (each encrypted
// separately, about 2.4x the raw size on the wire). It must fit the smallest
// WebSocket message a Worker has had to accept: 1 MiB (Cloudflare raised it to
// 32 MiB in late 2025, but older runtimes and local dev still stop at 1 MiB and
// close the connection). The node's own ceiling is 8 MiB. So the volume size
// shrinks as the room grows.
const PACKET_BUDGET = 960 * 1024;
const WIRE_FACTOR = 2.4;
const SEND_BUFFER_LIMIT = 4 * 1024 * 1024;               // pause while the socket queue is longer
export function volumeSizeFor(recipients) {
	const n = Math.max(1, Math.floor(Number(recipients) || 1));
	const raw = Math.floor(PACKET_BUDGET / (n * WIRE_FACTOR) / 1024) * 1024;
	return Math.max(MIN_VOLUME_RAW, Math.min(MAX_VOLUME_RAW, raw));
}
const DEFAULT_VOLUME_SIZE = MAX_VOLUME_RAW;
// Per-recipient encryption means one upload costs about 2.4 x size x recipients.
// Keep the total a sender pushes through a phone connection near 120 MB.
export const UPLOAD_BUDGET_BYTES = 120 * 1024 * 1024;
export const COMPLETED_KEEP_MS = 30 * 60 * 1000;          // a finished but unsaved file is released after this
export function maxFileBytesFor(recipients) {
	const n = Math.max(1, Math.floor(Number(recipients) || 1));
	const raw = Math.floor(UPLOAD_BUDGET_BYTES / (WIRE_FACTOR * n) / 262144) * 262144;
	return Math.max(262144, Math.min(MAX_FILE_BYTES, raw));
}
function formatLimit(bytes) {
	const mb = bytes / (1024 * 1024);
	return (Math.round(mb * 100) / 100).toString().replace(/\.0+$/, '');
}
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

function notify(text) {
	if (typeof window !== 'undefined' && typeof window.addSystemMsg === 'function') window.addSystemMsg(text);
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// A name that came from another member is used as a download name only.
export function safeDownloadName(name) {
	const n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '_').replace(/^\.+/, '_').slice(0, 200).trim();
	return n || 'file';
}

// File transfer state management
// 文件传输状态管理
window.fileTransfers = new Map();

// Base64 encoding for binary data (more efficient than hex)
// Base64编码用于二进制数据（比十六进制更高效）
function arrayBufferToBase64(buffer) {
	const uint8Array = new Uint8Array(buffer);
	let binary = '';
	const chunkSize = 0x8000; // 32KB chunks to avoid call stack limits
	
	for (let i = 0; i < uint8Array.length; i += chunkSize) {
		const chunk = uint8Array.subarray(i, i + chunkSize);
		binary += String.fromCharCode.apply(null, chunk);
	}
	
	return btoa(binary);
}

// Base64 decoding back to binary
// Base64解码回二进制数据
function base64ToArrayBuffer(base64) {
	const binary = atob(base64);
	const uint8Array = new Uint8Array(binary.length);
	
	for (let i = 0; i < binary.length; i++) {
		uint8Array[i] = binary.charCodeAt(i);
	}
	
	return uint8Array;
}

// Generate unique file ID
// 生成唯一文件ID
function generateFileId() {
	return 'file_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
}

// Calculate SHA-256 hash for data integrity verification
// 计算SHA-256哈希值用于数据完整性验证
async function calculateHash(data) {
	const hashBuffer = await crypto.subtle.digest('SHA-256', data);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}



// Compress file into volumes with optimized compression
// 将文件压缩为分卷，优化压缩算法
async function compressFileToVolumes(file, volumeSize = DEFAULT_VOLUME_SIZE) { // 96KB原始数据，base64后约128KB
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = async function(e) {
			const arrayBuffer = new Uint8Array(e.target.result);
			
			try {
				// Calculate hash of original file for integrity
				const originalHash = await calculateHash(arrayBuffer);
				
				// Use single compression pass with balanced compression
				// 使用单次压缩，平衡压缩率和速度
				deflate(arrayBuffer, { 
					level: 6, // 平衡压缩级别
					mem: 8    // 合理内存使用
				}, (err, compressed) => {
					if (err) {
						reject(err);
						return;
					}
					
					// Split compressed data into volumes
					const volumes = [];
					for (let i = 0; i < compressed.length; i += volumeSize) {
						const volume = compressed.slice(i, i + volumeSize);
						volumes.push(arrayBufferToBase64(volume));
					}
					
					resolve({
						volumes,
						originalSize: file.size,
						compressedSize: compressed.length,
						originalHash
					});
				});
			} catch (hashError) {
				reject(hashError);
			}
		};
		reader.onerror = () => reject(reader.error);
		reader.readAsArrayBuffer(file);
	});
}

// Compress multiple files into a single archive with volumes
// 将多个文件压缩为单个分卷归档
async function compressFilesToArchive(files, volumeSize = DEFAULT_VOLUME_SIZE) {	try {
		// Create a simple archive format: [file1_size][file1_name_length][file1_name][file1_data][file2_size]...
		// 创建简单的归档格式
		const archiveData = [];
		const fileManifest = [];
		
		for (const file of files) {
			const fileBuffer = await readFileAsArrayBuffer(file);
			const nameBytes = new TextEncoder().encode(file.name);
			
			// Add file metadata to manifest
			fileManifest.push({
				name: file.name,
				size: file.size,
				offset: 0 // Will be calculated later
			});
			
			// File format: [name_length(4)][name][size(8)][data]
			// Use separate arrays to avoid alignment issues
			const nameLengthBytes = new Uint8Array(4);
			const nameLengthView = new DataView(nameLengthBytes.buffer);
			nameLengthView.setUint32(0, nameBytes.length, true); // little endian
			
			const fileSizeBytes = new Uint8Array(8);
			const fileSizeView = new DataView(fileSizeBytes.buffer);
			fileSizeView.setBigUint64(0, BigInt(file.size), true); // little endian
			
			archiveData.push(
				nameLengthBytes,
				nameBytes,
				fileSizeBytes,
				new Uint8Array(fileBuffer)
			);
		}		
		// Combine all data
		const totalLength = archiveData.reduce((sum, part) => sum + part.length, 0);
		
		const combinedData = new Uint8Array(totalLength);
		let offset = 0;
		
		for (const part of archiveData) {
			combinedData.set(part, offset);
			offset += part.length;
		}
		
		// Calculate hash of the entire archive
		const archiveHash = await calculateHash(combinedData);
		
		// Compress the archive
		return new Promise((resolve, reject) => {
			deflate(combinedData, { 
				level: 6,
				mem: 8
			}, (err, compressed) => {
				if (err) {
					reject(err);
					return;
				}
				
				// Split compressed data into volumes
				const volumes = [];
				for (let i = 0; i < compressed.length; i += volumeSize) {
					const volume = compressed.slice(i, i + volumeSize);
					volumes.push(arrayBufferToBase64(volume));
				}
				
				resolve({
					volumes,
					originalSize: totalLength,
					compressedSize: compressed.length,
					archiveHash,
					fileCount: files.length,
					fileManifest
				});
			});
		});
	} catch (error) {
		throw new Error(`Archive compression failed: ${error.message}`);
	}
}

// Helper function to read file as array buffer
// 辅助函数：将文件读取为ArrayBuffer
function readFileAsArrayBuffer(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = (e) => resolve(e.target.result);
		reader.onerror = () => reject(reader.error);
		reader.readAsArrayBuffer(file);
	});
}

// Inflate with a hard ceiling on the real output. The announced size comes from
// the sender and is not trusted, and deflate can expand ~1000x, so the input is
// fed in small slices and the output is counted as it appears: the first slice
// that crosses the ceiling stops the job before more memory is committed.
export function inflateBounded(compressed, maxBytes) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		let done = false;
		const fail = (e) => { if (!done) { done = true; reject(e); } };
		const inf = new Inflate((chunk, final) => {
			if (done) return;
			total += chunk.length;
			if (total > maxBytes) {
				try { inf.terminate(); } catch (e) { /* already stopped */ }
				fail(new Error('File is larger than announced'));
				return;
			}
			chunks.push(chunk);
			if (final) {
				done = true;
				const out = new Uint8Array(total);
				let o = 0;
				for (const c of chunks) { out.set(c, o); o += c.length; }
				resolve(out);
			}
		});
		try {
			const STEP = 16 * 1024;
			for (let i = 0; i < compressed.length && !done; i += STEP) {
				inf.push(compressed.subarray(i, Math.min(i + STEP, compressed.length)), i + STEP >= compressed.length);
			}
			if (!done && compressed.length === 0) fail(new Error('Empty file data'));
		} catch (e) {
			fail(e);
		}
	});
}

function joinVolumes(volumes, totalVolumes) {
	if (!Array.isArray(volumes) || volumes.length !== totalVolumes) throw new Error('File data is incomplete');
	const parts = volumes.map(v => {
		if (typeof v !== 'string') throw new Error('File data is incomplete');
		return base64ToArrayBuffer(v);
	});
	const total = parts.reduce((n, a) => n + a.length, 0);
	if (total > MAX_COMPRESSED_BYTES) throw new Error('File data is too large');
	const out = new Uint8Array(total);
	let o = 0;
	for (const a of parts) { out.set(a, o); o += a.length; }
	return out;
}

function saveBytes(bytes, name) {
	const blob = new Blob([bytes]);
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = safeDownloadName(name);
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

// Decompress volumes back to file
// 将分卷解压回文件
async function decompressVolumesToFile(transfer) {
	const compressed = joinVolumes(transfer.volumeData, transfer.totalVolumes);
	const decompressed = await inflateBounded(compressed, transfer.originalSize);
	if (decompressed.length !== transfer.originalSize) throw new Error('File size does not match what was announced');
	if (transfer.originalHash) {
		const calculatedHash = await calculateHash(decompressed);
		if (calculatedHash !== transfer.originalHash) throw new Error('File integrity check failed: hash mismatch');
	}
	saveBytes(decompressed, transfer.fileName);
}

// Decompress archive volumes to multiple files
// 将归档分卷解压为多个文件
async function decompressArchiveToFiles(transfer) {
	const compressed = joinVolumes(transfer.volumeData, transfer.totalVolumes);
	const decompressed = await inflateBounded(compressed, transfer.originalSize);
	if (decompressed.length !== transfer.originalSize) throw new Error('File size does not match what was announced');
	if (transfer.archiveHash) {
		const calculatedHash = await calculateHash(decompressed);
		if (calculatedHash !== transfer.archiveHash) throw new Error('Archive integrity check failed: hash mismatch');
	}
	// [name_length(4)][name][size(8)][data] repeated; every length is checked
	// against what is actually left, because the archive is another member's data.
	const view = new DataView(decompressed.buffer, decompressed.byteOffset, decompressed.byteLength);
	let at = 0;
	const extracted = [];
	for (let i = 0; i < transfer.fileCount; i++) {
		if (at + 4 > decompressed.length) throw new Error('Archive is damaged');
		const nameLength = view.getUint32(at, true); at += 4;
		if (nameLength > 4096 || at + nameLength + 8 > decompressed.length) throw new Error('Archive is damaged');
		const name = new TextDecoder().decode(decompressed.subarray(at, at + nameLength)); at += nameLength;
		const size = Number(view.getBigUint64(at, true)); at += 8;
		if (!Number.isSafeInteger(size) || at + size > decompressed.length) throw new Error('Archive is damaged');
		saveBytes(decompressed.slice(at, at + size), name);
		at += size;
		extracted.push(name);
		await sleep(100);
	}
	return extracted;
}

// Setup file sending functionality
// 设置文件发送功能
export function setupFileSend({
	inputSelector,
	attachBtnSelector,
	fileInputSelector,
	onSend
}) {
	const attachBtn = document.querySelector(attachBtnSelector);
	
	if (attachBtn) {
		// 点击附件按钮显示文件上传模态框
		// Click attach button to show file upload modal
		attachBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			
			showFileUploadModal(async (files) => {
				// Capture the destination room once, at upload start. File volumes
				// are sent asynchronously; switching rooms mid-transfer must not
				// redirect the remaining chunks to the wrong room.
				const targetRoom = typeof window.__ncGetActiveRoom === 'function'
					? window.__ncGetActiveRoom()
					: null;
				const userName = targetRoom?.myUserName || '';
				await handleFilesUpload(files, (msg) => {
					return onSend({ ...msg, userName, targetRoom });
				}, targetRoom);
			});
		});
	}
}

// Handle files upload
// 处理文件上传
// Number of people a message to this room is encrypted for.
function recipientCount(room) {
	if (!room) return 1;
	if (room.privateChatTargetId) return 1;
	const ch = (room.chat && room.chat.channel) || {};
	let n = 0;
	for (const id in ch) if (ch[id] && ch[id].shared && ch[id].username) n++;
	return Math.max(1, n);
}

export async function handleFilesUpload(files, onSend, targetRoom) {
	if (!files || files.length === 0) return;
	if (files.length > MAX_FILES_PER_SEND) { notify(t('file.too_many', 'A transfer can hold at most 100 files.')); return; }
	const recipients = recipientCount(targetRoom);
	const sizeLimit = maxFileBytesFor(recipients);
	if (Array.from(files).reduce((sum, f) => sum + f.size, 0) > sizeLimit) {
		if (sizeLimit < MAX_FILE_BYTES) {
			notify(t('file.too_large_room', 'With {n} people in this room, files are limited to {limit} MB per transfer.')
				.replace('{n}', String(recipients + 1)).replace('{limit}', formatLimit(sizeLimit)));
		} else {
			notify(t('file.too_large', 'Files are limited to 25 MB per transfer.'));
		}
		return;
	}
	const volumeSize = volumeSizeFor(recipients);
	const fileId = generateFileId();
	
	try {
		// Show compression progress
		let progressElement = null;
		
		// Compression of a large file takes a moment; say so once, so the person
		// does not tap again.
		function showProgress() {
			if (files.length > 1 || files[0].size > 1024 * 1024) notify(t('file.preparing', 'Preparing file…'));
		}
		function updateProgress() { /* the card shows progress */ }
		
		if (files.length === 1) {
			// Single file upload
			const file = files[0];
			showProgress();
			
			const { volumes, originalSize, compressedSize, originalHash } = await compressFileToVolumes(file, volumeSize);
			
			updateProgress();
			
			// Create file transfer state
			const fileTransfer = {
				fileId,
				fileName: file.name,
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				sentVolumes: 0,
				status: 'sending',
				originalHash
			};
			
			window.fileTransfers.set(fileId, fileTransfer);
			
			// Send file start message
			const startedOk = onSend({
				type: 'file_start',
				fileId,
				fileName: file.name,
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				originalHash
			});
			if (startedOk === false) {
				fileTransfer.status = 'failed';
				updateFileProgress(fileId);
				notify(t('file.send_failed', 'File not sent. The connection dropped or the room is too busy. Try again.'));
				return;
			}
			
			// Send volumes
			await sendVolumes(fileId, volumes, onSend, updateProgress, file.name, targetRoom);
			
		} else {
			// Multiple files upload - create archive
			const totalSize = files.reduce((sum, file) => sum + file.size, 0);
			showProgress();
			
			const { volumes, originalSize, compressedSize, archiveHash, fileCount, fileManifest } = await compressFilesToArchive(files, volumeSize);
			
			updateProgress();
			
			// Create file transfer state for archive
			const fileTransfer = {
				fileId,
				fileName: `${files.length} files.zip`, // Virtual archive name
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				sentVolumes: 0,
				status: 'sending',
				archiveHash,
				fileCount,
				fileManifest,
				isArchive: true
			};
			
			window.fileTransfers.set(fileId, fileTransfer);
			
			// Send archive start message
			const archiveStartedOk = onSend({
				type: 'file_start',
				fileId,
				fileName: `${files.length} files`,
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				archiveHash,
				fileCount,
				fileManifest,
				isArchive: true
			});
			if (archiveStartedOk === false) {
				fileTransfer.status = 'failed';
				updateFileProgress(fileId);
				notify(t('file.send_failed', 'File not sent. The connection dropped or the room is too busy. Try again.'));
				return;
			}
			
			// Send volumes
			await sendVolumes(fileId, volumes, onSend, updateProgress, `${files.length} files`, targetRoom);
		}
		
	} catch (error) {
		console.error('File compression error:', error);
		notify(t('file.compress_failed', 'Could not prepare the file: {reason}').replace('{reason}', String((error && error.message) || error)));
	}
}

// Send volumes with progress tracking
// 发送分卷并跟踪进度
// onSend returns false when a message could not be sent (socket closed, packet
// too large because the room grew). The transfer then stops and the card says so,
// instead of showing "sent" for data that never left.
export async function sendVolumes(fileId, volumes, onSend, updateProgress, fileName, targetRoom) {
	const fileTransfer = window.fileTransfers.get(fileId);
	if (!fileTransfer) return;

	const fail = () => {
		fileTransfer.status = 'failed';
		updateFileProgress(fileId);
		notify(t('file.send_failed', 'File not sent. The connection dropped or the room is too busy. Try again.'));
	};
	const waitForSocket = async () => {
		const ws = targetRoom && targetRoom.chat && targetRoom.chat.connection;
		let waited = 0;
		while (ws && ws.bufferedAmount > SEND_BUFFER_LIMIT) {
			if (waited > 60000) return false;
			await sleep(100);
			waited += 100;
		}
		return true;
	};

	// Several small volumes per round, but never more than ~3 MiB of packets.
	const volRaw = Math.max(1, Math.floor(volumes[0] ? volumes[0].length * 3 / 4 : MAX_VOLUME_RAW));
	const batchSize = Math.max(1, Math.min(5, Math.floor((3 * 1024 * 1024) / (volRaw * WIRE_FACTOR * recipientCount(targetRoom)))));

	for (let i = 0; i < volumes.length;) {
		if (!(await waitForSocket())) return fail();
		const end = Math.min(i + batchSize, volumes.length);
		for (let j = i; j < end; j++) {
			const ok = onSend({
				type: 'file_volume',
				fileId,
				volumeIndex: j,
				volumeData: volumes[j],
				isLast: j === volumes.length - 1
			});
			if (ok === false) return fail();
		}
		fileTransfer.sentVolumes = end;
		updateFileProgress(fileId);
		i = end;
		await sleep(100);
	}

	if (onSend({ type: 'file_complete', fileId }) === false) return fail();
	fileTransfer.status = 'completed';
	updateFileProgress(fileId);
	updateProgress(`✓ Sent ${fileName} successfully`);
}

// Update file progress in chat
// 更新聊天中的文件进度
function updateFileProgress(fileId) {
	const transfer = window.fileTransfers.get(fileId);
	if (!transfer) return;
	const elements = document.querySelectorAll(`[data-file-id="${CSS.escape(fileId)}"]`);
	elements.forEach(element => {
		const progressContainer = element.querySelector('.file-progress-container');
		const progressBar = element.querySelector('.file-progress');
		const statusText = element.querySelector('.file-status');
		const downloadBtn = element.querySelector('.file-download-btn');
		
		// 判断是否为发送方（发送方没有volumeData）
		const isSender = !transfer.volumeData || transfer.volumeData.length === 0;
		
		if (transfer.status === 'sending') {
			const progress = (transfer.sentVolumes / transfer.totalVolumes) * 100;
			if (progressContainer) {
				progressContainer.style.display = 'block';
				progressContainer.classList.remove('fade-out');
			}
			if (progressBar) progressBar.style.width = `${progress}%`;
			if (statusText) statusText.textContent = `${t("file.sending", "Sending")} ${transfer.sentVolumes}/${transfer.totalVolumes}`;
			if (downloadBtn) {
				downloadBtn.classList.remove('show', 'animate-in');
				downloadBtn.style.display = 'none';
			}
		} else if (transfer.status === 'receiving') {
			const progress = (transfer.receivedVolumes.size / transfer.totalVolumes) * 100;
			if (progressContainer) {
				progressContainer.style.display = 'block';
				progressContainer.classList.remove('fade-out');
			}
			if (progressBar) progressBar.style.width = `${progress}%`;
			if (statusText) statusText.textContent = `${t("file.receiving", "Receiving")} ${transfer.receivedVolumes.size}/${transfer.totalVolumes}`;
			if (downloadBtn) {
				downloadBtn.classList.remove('show', 'animate-in');
				downloadBtn.style.display = 'none';
			}
		} else if (transfer.status === 'failed' || transfer.status === 'expired' || transfer.status === 'unavailable' || transfer.status === 'downloaded') {
			const label = transfer.status === 'downloaded' ? t('file.saved', 'Saved')
				: transfer.status === 'expired' ? t('file.expired', 'Incomplete')
				: transfer.status === 'unavailable' ? t('file.unavailable', 'No longer available')
				: t('file.failed', 'Failed');
			if (progressContainer) {
				progressContainer.style.display = 'block';
				progressContainer.classList.remove('fade-out');
			}
			if (progressBar) progressBar.style.width = transfer.status === 'downloaded' ? '100%' : '0%';
			if (statusText) statusText.textContent = label;
			if (downloadBtn) {
				downloadBtn.classList.remove('show', 'animate-in');
				downloadBtn.style.display = 'none';
			}
		} else if (transfer.status === 'completed') {
			// 传输完成时的动画序列
			if (progressContainer) {
				// 先添加淡出动画类
				progressContainer.classList.add('fade-out');
				// 延迟后完全隐藏
				setTimeout(() => {
					progressContainer.style.display = 'none';
				}, 400);
			}
			
			if (downloadBtn) {
				// 只有接收方才显示下载按钮
				if (isSender) {
					downloadBtn.classList.remove('show', 'animate-in');
					downloadBtn.style.display = 'none';
				} else {
					// 延迟显示下载按钮，等进度条消失动画完成
					setTimeout(() => {
						downloadBtn.style.display = 'flex';
						downloadBtn.classList.add('show');
						downloadBtn.disabled = false;
						// 添加进入动画
						setTimeout(() => {
							downloadBtn.classList.add('animate-in');
						}, 50);
						// 清理动画类
						setTimeout(() => {
							downloadBtn.classList.remove('animate-in');
						}, 550);
					}, 200);
				}
			}
		}
	});
}

// Handle incoming file messages
// 处理接收到的文件消息
// `render` is false when the message belongs to a room that is not on screen:
// the data is still collected (so the file is complete when the person opens
// that room) but nothing is drawn into the visible chat.
export function handleFileMessage(message, isPrivate = false, render = true) {
	if (!message || typeof message !== 'object') return;
	switch (message.type) {
		case 'file_start':
			handleFileStart(message, isPrivate, render);
			break;
		case 'file_volume':
			handleFileVolume(message);
			break;
		case 'file_complete':
			handleFileComplete(message);
			break;
	}
}

// Everything in a file-start message comes from another member. Accept only
// plain, bounded values; anything else is dropped before it is stored or shown.
export function validFileStart(m) {
	if (!m || typeof m !== 'object') return false;
	if (typeof m.fileId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(m.fileId)) return false;
	if (!Number.isInteger(m.totalVolumes) || m.totalVolumes < 1 || m.totalVolumes > MAX_FILE_VOLUMES) return false;
	if (typeof m.originalSize !== 'number' || !Number.isFinite(m.originalSize) || m.originalSize < 0 || m.originalSize > MAX_FILE_BYTES + 1024 * (MAX_FILES_PER_SEND + 1)) return false;
	if (m.compressedSize !== undefined && (typeof m.compressedSize !== 'number' || !Number.isFinite(m.compressedSize) || m.compressedSize < 0 || m.compressedSize > MAX_COMPRESSED_BYTES + 1024 * (MAX_FILES_PER_SEND + 1))) return false;
	if (m.fileName !== undefined && (typeof m.fileName !== 'string' || m.fileName.length > 1024)) return false;
	if (m.originalHash !== undefined && (typeof m.originalHash !== 'string' || !HASH_RE.test(m.originalHash))) return false;
	if (m.archiveHash !== undefined && (typeof m.archiveHash !== 'string' || !HASH_RE.test(m.archiveHash))) return false;
	if (m.isArchive !== undefined && typeof m.isArchive !== 'boolean') return false;
	if (m.fileCount !== undefined && (!Number.isInteger(m.fileCount) || m.fileCount < 0 || m.fileCount > MAX_FILES_PER_SEND)) return false;
	if (m.isArchive === true && (!Number.isInteger(m.fileCount) || m.fileCount < 1)) return false;
	if (m.fileManifest !== undefined) {
		if (!Array.isArray(m.fileManifest) || m.fileManifest.length > MAX_FILES_PER_SEND) return false;
		for (const f of m.fileManifest) {
			if (!f || typeof f !== 'object' || typeof f.name !== 'string' || f.name.length > 1024) return false;
			if (typeof f.size !== 'number' || !Number.isFinite(f.size) || f.size < 0 || f.size > MAX_FILE_BYTES) return false;
		}
	}
	if (m.userName !== undefined && typeof m.userName !== 'string') return false;
	return true;
}

function retainedChars() {
	let n = 0;
	for (const tr of window.fileTransfers.values()) n += Number(tr.chars) || 0;
	return n;
}

function releaseTransfer(transfer, status) {
	transfer.status = status;
	transfer.volumeData = null;
	if (transfer.receivedVolumes) transfer.receivedVolumes = new Set();
	transfer.chars = 0;
	updateFileProgress(transfer.fileId);
}

// A transfer that stalls is dropped so its memory comes back.
export function sweepIncoming(now = Date.now()) {
	for (const tr of window.fileTransfers.values()) {
		if (tr.status === 'receiving' && now - (tr.lastActivity || 0) > INCOMING_IDLE_MS) releaseTransfer(tr, 'expired');
		// A finished file that nobody saved must not sit in memory (and count against
		// the retained cap) for the rest of the session.
		else if (tr.status === 'completed' && tr.volumeData && !tr.downloading && now - (tr.completedAt || now) > COMPLETED_KEEP_MS) releaseTransfer(tr, 'unavailable');
	}
}
if (typeof setInterval === 'function') {
	const sweeper = setInterval(() => sweepIncoming(), 30 * 1000);
	if (sweeper && typeof sweeper.unref === 'function') sweeper.unref();
}

function handleFileStart(message, isPrivate, render) {
	if (!validFileStart(message)) return;
	const { fileId, fileName, originalSize, compressedSize, totalVolumes, originalHash, archiveHash, fileCount, fileManifest, isArchive, userName } = message;
	// A repeated id must not reset a transfer that is already under way.
	if (window.fileTransfers.has(fileId)) return;
	let active = 0;
	for (const tr of window.fileTransfers.values()) if (tr.status === 'receiving') active++;
	if (active >= MAX_INCOMING_ACTIVE) {
		notify(t('file.incoming_skipped', 'A file from another member was skipped: too many files are waiting. Save or wait for the others first.'));
		return;
	}

	const fileTransfer = {
		fileId,
		fileName,
		originalSize,
		compressedSize,
		totalVolumes,
		receivedVolumes: new Set(),
		volumeData: new Array(totalVolumes),
		chars: 0,
		lastActivity: Date.now(),
		status: 'receiving',
		originalHash,
		archiveHash,
		fileCount,
		fileManifest,
		isArchive,
		userName // 记录发送者名字
	};
	
	window.fileTransfers.set(fileId, fileTransfer);
	
	// 添加文件消息到聊天
	if (render && window.addOtherMsg) {
		let displayData;
		if (isArchive) {
			displayData = {
				type: 'file',
				fileId,
				fileName: `${fileCount} files`,
				originalSize,
				totalVolumes,
				fileCount,
				isArchive: true,
				userName
			};
		} else {
			displayData = {
				type: 'file',
				fileId,
				fileName,
				originalSize,
				totalVolumes,
				userName
			};
		}
		
		window.addOtherMsg(displayData, userName, userName, false, isPrivate ? 'file_private' : 'file');
	}
}

// Handle file volume message
// 处理文件分卷消息
function handleFileVolume(message) {
	const { fileId, volumeIndex, volumeData } = message;
	const transfer = window.fileTransfers.get(fileId);
	
	if (!transfer || transfer.status !== 'receiving') return;
	if (!Number.isInteger(volumeIndex) || volumeIndex < 0 || volumeIndex >= transfer.totalVolumes) return;
	if (typeof volumeData !== 'string' || volumeData.length === 0 || volumeData.length > MAX_VOLUME_B64 || !B64_RE.test(volumeData)) return;
	if (transfer.receivedVolumes.has(volumeIndex)) return; // first copy wins
	if (transfer.chars + volumeData.length > Math.ceil(MAX_COMPRESSED_BYTES / 3) * 4 + 4 * transfer.totalVolumes) {
		releaseTransfer(transfer, 'failed');
		return;
	}
	if (retainedChars() + volumeData.length > MAX_RETAINED_CHARS) {
		releaseTransfer(transfer, 'failed');
		return;
	}

	transfer.receivedVolumes.add(volumeIndex);
	transfer.volumeData[volumeIndex] = volumeData;
	transfer.chars += volumeData.length;
	transfer.lastActivity = Date.now();
	
	updateFileProgress(fileId);
}

// Handle file complete message
// 处理文件完成消息
function handleFileComplete(message) {
	const { fileId } = message;
	const transfer = window.fileTransfers.get(fileId);
	
	if (!transfer || transfer.status !== 'receiving') return;
	
	// 检查是否所有分卷都已接收
	if (transfer.receivedVolumes.size === transfer.totalVolumes) {
		transfer.status = 'completed';
		transfer.completedAt = Date.now();
		updateFileProgress(fileId);
	}
}

// Download file from volumes
// 从分卷下载文件
// After a successful save the volumes are released: the file is on the person's
// disk and holding it in memory as well only costs phones their stability.
export async function downloadFile(fileId) {
	const transfer = window.fileTransfers.get(fileId);
	if (!transfer || transfer.status !== 'completed' || transfer.downloading) return;
	transfer.downloading = true;
	
	try {
		if (transfer.isArchive) {
			await decompressArchiveToFiles(transfer);
		} else {
			await decompressVolumesToFile(transfer);
		}
		releaseTransfer(transfer, 'downloaded');
	} catch (error) {
		console.error('Download error:', error);
		notify(t('file.download_failed', 'Could not save the file: {reason}. Tap download to try again.').replace('{reason}', String((error && error.message) || error)));
	} finally {
		transfer.downloading = false;
	}
}

// Format file size
// 格式化文件大小
export function formatFileSize(bytes) {
	if (bytes === 0) return '0 Bytes';
	const k = 1024;
	const sizes = ['Bytes', 'KB', 'MB', 'GB'];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Legacy image send function for backward compatibility
// 向后兼容的图片发送函数
export function setupImageSend(config) {
	setupFileSend(config);
}