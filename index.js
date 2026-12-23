import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
  downloadMediaMessage,
  normalizeMessageContent,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { fileURLToPath } from 'url';
import { askAI, askGeminiWithMedia, extractUrls, fetchLinkContent } from './ai.js';
import { makeSticker, STICKER_PACK, STICKER_AUTHOR } from './sticker.js';
import { validateEmailListLocally } from './tanya-tools.js';
import { handleMusicCommand } from './music.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');
const PHONE = (process.env.WA_PHONE || '').replace(/[^0-9]/g, '');
const PREFIX = process.env.WA_PREFIX || '.';
const API_PORT = Number(process.env.WA_API_PORT || 3210);
const API_TOKEN = process.env.WA_API_TOKEN || '';
const OWNER = (process.env.WA_OWNER || '').replace(/[^0-9]/g, '');
const START_TIME = Date.now();
const MAX_CHARS = Math.max(200, Number(process.env.TANYA_MAX_CHARS) || 4000); // .tanya limit, termasuk teks pesan yang di-reply

// --- Chat history storage ---
const HISTORY_ENABLED = true;
const HISTORY_EXCLUDED_CHATS = [];
const HISTORY_MAX_MESSAGES = 1000;
const HISTORY_MAX_DAYS = 14;
const HISTORY_DIR = path.join(__dirname, 'data', 'history');
const HISTORY_CONFIG = path.join(__dirname, 'data', 'history-config.json');

fs.mkdirSync(HISTORY_DIR, { recursive: true });

function safeHistoryJid(jid) {
  return String(jid || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180);
}

function historyFile(jid) {
  return path.join(HISTORY_DIR, `${safeHistoryJid(jid)}.jsonl`);
}

function loadHistoryConfig() {
  try {
    if (!fs.existsSync(HISTORY_CONFIG)) return {};
    return JSON.parse(fs.readFileSync(HISTORY_CONFIG, 'utf8'));
  } catch {
    return {};
  }
}

function saveHistoryConfig(config) {
  fs.mkdirSync(path.dirname(HISTORY_CONFIG), { recursive: true });
  fs.writeFileSync(HISTORY_CONFIG, JSON.stringify(config, null, 2));
}

let historyConfig = loadHistoryConfig();
const historyCache = new Map();

function isHistoryEnabledFor(jid) {
  if (!HISTORY_ENABLED || HISTORY_EXCLUDED_CHATS.includes(jid)) return false;
  if (historyConfig[jid]?.enabled === false) return false;
  return historyConfig[jid]?.enabled !== false;
}

function loadHistoryCache(jid) {
  if (historyCache.has(jid)) return historyCache.get(jid);
  const file = historyFile(jid);
  const rows = [];
  if (fs.existsSync(file)) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { rows.push(JSON.parse(line)); } catch {}
      }
    } catch {}
  }
  historyCache.set(jid, rows.slice(-HISTORY_MAX_MESSAGES));
  return historyCache.get(jid);
}

function appendHistory(jid, row) {
  if (!isHistoryEnabledFor(jid)) return;
  const rows = loadHistoryCache(jid);
  rows.push(row);
  if (rows.length > HISTORY_MAX_MESSAGES) rows.splice(0, rows.length - HISTORY_MAX_MESSAGES);
  fs.appendFileSync(historyFile(jid), `${JSON.stringify(row)}\n`);
}

function pruneHistory(jid) {
  const cutoff = Date.now() - HISTORY_MAX_DAYS * 24 * 60 * 60 * 1000;
  const file = historyFile(jid);
  let rows = loadHistoryCache(jid);
  rows = rows.filter((r) => Number(r.time || 0) >= cutoff).slice(-HISTORY_MAX_MESSAGES);
  historyCache.set(jid, rows);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join(rows.length ? '\n' : '') + (rows.length ? '\n' : ''));
}

function pruneAllHistory() {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  for (const name of fs.readdirSync(HISTORY_DIR)) {
    if (!name.endsWith('.jsonl')) continue;
    const jidLike = name.slice(0, -6);
    pruneHistory(jidLike);
  }
}

function clearHistory(jid) {
  historyCache.set(jid, []);
  const file = historyFile(jid);
  try { fs.writeFileSync(file, ''); } catch {}
}

pruneAllHistory();
setInterval(pruneAllHistory, 6 * 60 * 60 * 1000).unref?.();

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' });

let currentSock = null;
let isConnected = false;
let pairingRequested = false;
let reconnectTimer = null;
const sentIds = new Set();
const processedCommandIds = new Set();
const recentAudioByChat = new Map();
const chatHistory = new Map();
const CHAT_HISTORY_LIMIT = 15;
const CHAT_HISTORY_TTL_MS = 6 * 60 * 60 * 1000;

function rememberChatMessage(jid, sender, text) {
  if (!jid || !text) return;
  const cleanText = String(text).trim().slice(0, 300);
  if (!cleanText) return;
  let entry = chatHistory.get(jid);
  if (!entry) {
    entry = { updatedAt: Date.now(), items: [] };
    chatHistory.set(jid, entry);
  }
  entry.updatedAt = Date.now();
  entry.items.push({ sender: String(sender || 'Seseorang').slice(0, 80), text: cleanText, time: Date.now() });
  if (entry.items.length > CHAT_HISTORY_LIMIT) entry.items.splice(0, entry.items.length - CHAT_HISTORY_LIMIT);
}

function formatChatHistory(jid) {
  const now = Date.now();
  const entry = chatHistory.get(jid);
  if (!entry) return '';
  if (now - entry.updatedAt > CHAT_HISTORY_TTL_MS) {
    chatHistory.delete(jid);
    return '';
  }
  let out = '';
  for (const item of entry.items) {
    const line = `${item.sender}: ${item.text}`;
    if ((out + '\n' + line).length > 2000) break;
    out += (out ? '\n' : '') + line;
  }
  return out;
}

function purgeOldChatHistory() {
  const now = Date.now();
  for (const [jid, entry] of chatHistory.entries()) {
    if (now - entry.updatedAt > CHAT_HISTORY_TTL_MS) chatHistory.delete(jid);
  }
}

setInterval(purgeOldChatHistory, 30 * 60 * 1000).unref?.();

function rememberSentId(id) {
  if (!id) return;
  sentIds.add(id);
  if (sentIds.size > 500) {
    const first = sentIds.values().next().value;
    sentIds.delete(first);
  }
}

function fromMeOwner(sock, msg) {
  if (!msg?.key?.fromMe) return false;
  const ownerJid = normalizeWhatsAppJid(sock?.user?.id || currentSock?.user?.id || '');
  const ownerBase = ownerJid.split('@')[0].split(':')[0];
  const senderBase = senderOf(msg, sock);
  return Boolean(ownerBase && senderBase === ownerBase);
}

function isOwner(sock, msg) {
  if (fromMeOwner(sock, msg)) return true;
  if (!OWNER) return false;
  const senderBase = String(senderOf(msg, sock) || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  return Boolean(senderBase && senderBase === OWNER);
}

function rememberCommandId(id) {
  if (!id) return false;
  if (processedCommandIds.has(id)) return false;
  processedCommandIds.add(id);
  if (processedCommandIds.size > 500) {
    const first = processedCommandIds.values().next().value;
    processedCommandIds.delete(first);
  }
  return true;
}

function isSelfChat(jid) {
  if (!jid || !currentSock?.user) return false;
  const own = [currentSock.user.id, currentSock.user.lid]
    .filter(Boolean)
    .map((j) => j.split('@')[0].split(':')[0]);
  const target = jid.split('@')[0].split(':')[0];
  return own.includes(target);
}

function normalizeWhatsAppJid(rawJid) {
  let jid = String(rawJid || '').trim();
  if (!jid) return '';

  try {
    if (typeof jidNormalizedUser === 'function') {
      const normalized = jidNormalizedUser(jid);
      if (normalized) jid = normalized;
    }
  } catch {}

  // Lindungi dari suffix device pada PN JID (contoh: 628xxxxxxxxxx:0 at s.whatsapp.net)
  const at = jid.indexOf('@');
  if (at > -1) {
    const local = jid.slice(0, at);
    const server = jid.slice(at + 1);
    const base = local.split(':')[0];
    if (/^\d+$/.test(base)) jid = `${base}@${server}`;
  }

  return jid;
}

function jidsSame(a, b) {
  const na = normalizeWhatsAppJid(a);
  const nb = normalizeWhatsAppJid(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.split('@')[0].split(':')[0] === nb.split('@')[0].split(':')[0];
}

async function resolveJid(sock, groupJid, rawJid) {
  let jid = String(rawJid || '').trim();
  if (!jid) return null;

  console.log(`[UCAPKAN] JID raw: ${jid}`);

  if (jid.endsWith('@lid')) {
    try {
      const mapped = await sock.signalRepository?.lidMapping?.getPNForLID(jid);
      if (mapped && mapped.endsWith('@s.whatsapp.net')) {
        jid = mapped;
      } else if (mapped) {
        const pn = String(mapped).split('@')[0].split(':')[0];
        if (pn) jid = `${pn}@s.whatsapp.net`;
      }
    } catch (err) {
      console.log('[UCAPKAN] lidMapping gagal:', err?.message || err);
    }

    if (jid.endsWith('@lid') && groupJid?.endsWith('@g.us')) {
      try {
        const metadata = await sock.groupMetadata(groupJid);
        const participant = metadata?.participants?.find((p) =>
          p.id === rawJid || p.lid === rawJid || p.phoneNumber === rawJid
        );
        const phoneJid = participant?.phoneNumber || participant?.pn || participant?.id;
        if (phoneJid && phoneJid.endsWith('@s.whatsapp.net')) {
          jid = phoneJid;
        } else if (phoneJid) {
          const pn = String(phoneJid).split('@')[0].split(':')[0];
          if (pn) jid = `${pn}@s.whatsapp.net`;
        }
      } catch (err) {
        console.log('[UCAPKAN] groupMetadata gagal:', err?.message || err);
      }
    }
  }

  jid = normalizeWhatsAppJid(jid);
  console.log(`[UCAPKAN] JID hasil resolve: ${jid}`);
  return jid;
}


function pickRandom(list, avoid) {
  if (list.length === 1) return list[0];
  let item = avoid;
  for (let i = 0; i < 5 && item === avoid; i++) {
    item = list[Math.floor(Math.random() * list.length)];
  }
  return item;
}

/* ---------------- helpers ---------------- */

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d}h`);
  if (h) parts.push(`${h}j`);
  if (m) parts.push(`${m}m`);
  parts.push(`${sec}d`);
  return parts.join(' ');
}

function unwrapMessage(message) {
  if (normalizeMessageContent && typeof normalizeMessageContent === 'function') {
    const normalized = normalizeMessageContent(message);
    if (normalized) return normalized;
  }
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m || {};
}

// Khusus konteks pesan yang di-reply pada .tanya; tidak mengubah unwrap media fitur lain.
function unwrapQuotedMessage(message) {
  let m = message || {};
  for (let i = 0; i < 8 && m; i++) {
    let normalized = null;
    try { normalized = normalizeMessageContent?.(m); } catch {}
    if (normalized && normalized !== m) { m = normalized; continue; }
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message || m.documentWithCaptionMessage?.message || m.editedMessage?.message || m.protocolMessage?.editedMessage;
    if (!inner) break;
    m = inner;
  }
  return m || {};
}

function extractHistoryText(msg) {
  const normalized = normalizeMessageContent(msg.message);
  const m = normalized || unwrapMessage(msg.message);
  const text =
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    m?.ptvMessage?.caption ||
    m?.documentMessage?.caption ||
    '';
  if (String(text).trim()) return String(text).trim().slice(0, 500);

  if (m?.imageMessage) return '[foto]';
  if (m?.ptvMessage) return '[catatan video]';
  if (m?.videoMessage) return '[video]';
  if (m?.audioMessage) return m.audioMessage.ptt ? '[voice note]' : '[audio]';
  if (m?.stickerMessage) return '[stiker]';
  if (m?.documentMessage) return `[dokumen: ${String(m.documentMessage.fileName || 'file').slice(0, 120)}]`;
  if (m?.locationMessage) return '[lokasi]';
  if (m?.contactMessage || m?.contactsArrayMessage) return '[kontak]';
  if (m?.pollCreationMessage || m?.pollCreationMessageV2 || m?.pollCreationMessageV3) return '[polling]';
  return '';
}

function extractText(msg) {
  const m = unwrapMessage(msg.message);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

function getReplyInfo(msg, sock) {
  const m = unwrapMessage(msg.message);
  const ci = m?.extendedTextMessage?.contextInfo || m?.imageMessage?.contextInfo || m?.videoMessage?.contextInfo || m?.ptvMessage?.contextInfo || m?.documentMessage?.contextInfo || m?.stickerMessage?.contextInfo || m?.audioMessage?.contextInfo;
  const quoted = ci?.quotedMessage;
  if (!quoted) return '';
  const quotedText = extractHistoryText({ message: quoted }) || '[pesan media]';
  const participant = ci.participant || '';
  let name = 'seseorang';
  if (participant) {
    const jid = normalizeWhatsAppJid(participant);
    const num = jid.split('@')[0].split(':')[0];
    name = num ? `••${num.slice(-4)}` : 'seseorang';
  }
  return `(membalas ${name}: ${quotedText.slice(0, 60)})`;
}

function senderOf(msg, sock) {
  if (msg?.key?.fromMe) {
    const ownerJid = normalizeWhatsAppJid(sock?.user?.id || currentSock?.user?.id || '');
    if (ownerJid) return ownerJid.split('@')[0].split(':')[0];
  }

  // remoteJidAlt / participantAlt berisi nomor telepon asli saat chat memakai LID
  const jid =
    msg.key.participantAlt ||
    msg.key.participant ||
    msg.key.remoteJidAlt ||
    msg.key.remoteJid ||
    '';
  return jid.split('@')[0].split(':')[0];
}

function isUserChat(jid) {
  return (
    typeof jid === 'string' &&
    (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@g.us') || jid.endsWith('@lid'))
  );
}

async function getMediaForTanya(sock, msg) {
  const own = unwrapMessage(msg.message);

  const directTypes = ['imageMessage', 'videoMessage', 'ptvMessage', 'stickerMessage', 'audioMessage', 'documentMessage'];
  for (const type of directTypes) {
    if (own[type]) {
      const media = own[type];
      if (type === 'documentMessage' && media.mimetype?.startsWith('text/')) {
        // tetap ditangani sebagai dokumen teks oleh branch MIME
      } else if (type === 'documentMessage' && media.mimetype?.startsWith('video/')) {
        const maxSize = 20 * 1024 * 1024;
        if (Number(media.fileLength || 0) > maxSize) return { tooLarge: true };
      }
      const maxSize = (type === 'videoMessage' || type === 'ptvMessage') ? 20 * 1024 * 1024 : type === 'audioMessage' ? 10 * 1024 * 1024 : 10 * 1024 * 1024;
      return await downloadTanyaMedia(sock, msg, type, media, maxSize);
    }
  }

  const contextTypes = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage', 'stickerMessage', 'audioMessage'];
  let contextInfo = null;
  for (const type of contextTypes) {
    if (own[type]?.contextInfo?.quotedMessage) {
      contextInfo = own[type].contextInfo;
      break;
    }
  }
  const quoted = contextInfo?.quotedMessage;
  if (!quoted) return null;

  for (const type of directTypes) {
    if (type === 'documentMessage' && quoted[type]?.mimetype?.startsWith('video/')) {
      return await downloadTanyaMedia(sock, { key: { remoteJid: msg.key.remoteJid, fromMe: false, id: contextInfo.stanzaId || contextInfo.stanzaID || msg.key.id, participant: contextInfo.participant }, message: { videoMessage: quoted[type] } }, 'videoMessage', quoted[type], 20 * 1024 * 1024);
    }
    if (type === 'documentMessage' && quoted[type]?.mimetype?.startsWith('image/')) {
      return await downloadTanyaMedia(sock, { key: { remoteJid: msg.key.remoteJid, fromMe: false, id: contextInfo.stanzaId || contextInfo.stanzaID || msg.key.id, participant: contextInfo.participant }, message: { imageMessage: quoted[type] } }, 'imageMessage', quoted[type], 10 * 1024 * 1024);
    }
    if (quoted[type]) {
      const media = quoted[type];
      const downloadType = type === 'ptvMessage' ? 'videoMessage' : type;
      const quotedMsg = {
        key: {
          remoteJid: msg.key.remoteJid,
          fromMe: false,
          id: contextInfo.stanzaId || contextInfo.stanzaID || msg.key.id,
          participant: contextInfo.participant,
        },
        message: { [downloadType]: media },
      };
      const maxSize = (type === 'videoMessage' || type === 'ptvMessage') ? 20 * 1024 * 1024 : type === 'audioMessage' ? 10 * 1024 * 1024 : 10 * 1024 * 1024;
      return await downloadTanyaMedia(sock, quotedMsg, type, media, maxSize);
    }
  }
  return null;
}

async function downloadTanyaMedia(sock, sourceMsg, type, media, maxSize) {
  const declaredSize = Number(media.fileLength || media.size || 0);
  if (declaredSize && declaredSize > maxSize) {
    return { tooLarge: true };
  }

  try {
    const downloadSource = type === 'ptvMessage'
      ? { key: sourceMsg.key, message: { videoMessage: media } }
      : sourceMsg;
    const buffer = await downloadMediaMessage(downloadSource, 'buffer', {});
    if (!buffer?.length) throw new Error('buffer kosong');
    if (buffer.length > maxSize) return { tooLarge: true };

    let mimeType = media.mimetype || '';
    if (type === 'imageMessage') mimeType = mimeType || 'image/jpeg';
    if (type === 'videoMessage' || type === 'ptvMessage') mimeType = mimeType || 'video/mp4';
    if (type === 'stickerMessage') mimeType = 'image/webp';
    if (type === 'audioMessage') mimeType = mimeType || 'audio/ogg';
    if (type === 'documentMessage') mimeType = mimeType || 'application/octet-stream';

    return { type, mimeType, buffer };
  } catch (err) {
    console.error('[.tanya media] download error:', err?.stack || err?.message || err);
    return { downloadError: true };
  }
}

function waFormat(s) {
  return String(s)
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s*/gm, '')
    .split('\n')
    .map((line) => line.replace(/^\s*[-*+•]\s*/, '- '))
    .join('\n')
    .trim();
}

function getQuotedContext(msg) {
  const m = unwrapMessage(msg?.message);
  const contextTypes = [
    'extendedTextMessage', 'imageMessage', 'videoMessage', 'ptvMessage', 'documentMessage',
    'stickerMessage', 'audioMessage', 'buttonsResponseMessage', 'listResponseMessage',
    'templateButtonReplyMessage', 'interactiveResponseMessage',
  ];
  let contextInfo = null;
  for (const type of contextTypes) {
    const candidate = m?.[type]?.contextInfo;
    if (candidate?.quotedMessage) { contextInfo = candidate; break; }
  }
  const quoted = contextInfo?.quotedMessage ? unwrapQuotedMessage(contextInfo.quotedMessage) : null;
  if (!quoted) return null;

  const text = String(
    quoted.conversation ||
    quoted.extendedTextMessage?.text ||
    quoted.imageMessage?.caption ||
    quoted.videoMessage?.caption ||
    quoted.ptvMessage?.caption ||
    quoted.documentMessage?.caption ||
    quoted.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    quoted.audioMessage?.caption ||
    quoted.stickerMessage?.caption ||
    ''
  ).trim().slice(0, MAX_CHARS);
  if (!text) return null;

  const participant = contextInfo.participant || contextInfo.participantAlt || '';
  const sender = participant ? participant.split('@')[0].split(':')[0] : 'seseorang';
  return { text, sender: sender || 'seseorang' };
}

function buildTanyaQuestion(quoted, args) {
  const userQuestion = String(args || '').trim() || (quoted?.text ? 'Tolong jelaskan atau tanggapi pesan yang di-reply.' : 'Jelaskan media yang disertakan atau di-reply.');
  const parts = [];
  if (quoted?.text) parts.push(`[PESAN YANG DI-REPLY]: ${quoted.text}`);
  parts.push(`[PERTANYAAN PENGGUNA]: ${userQuestion}`);
  return parts.join('\n');
}

async function sendBotMessage(sock, jid, content, options = {}) {
  const sent = await sock.sendMessage(jid, content, options);
  rememberSentId(sent?.key?.id);
  return sent;
}

async function reply(sock, msg, text, extra = {}) {
  const jid = msg.key.remoteJid;
  const plain = waFormat(text);
  const payload = { text: plain, ...(extra.mentions ? { mentions: extra.mentions } : {}) };
  try {
    const sent = await sendBotMessage(sock, jid, payload, { quoted: msg });
  } catch (err) {
    console.error('[!] Gagal membalas (' + (err.message || err) + '), coba tanpa quote...');
    const sent = await sendBotMessage(sock, jid, payload);
  }
}

// Kirim jawaban .tanya panjang dalam beberapa pesan, tiap bagian maksimal 3000 karakter.
async function replyLong(sock, msg, text, maxChars = 3000) {
  const source = String(text || '').trim();
  if (!source) return;
  let remaining = source;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf('\n', maxChars);
    if (cut < Math.floor(maxChars * 0.6)) cut = remaining.lastIndexOf(' ', maxChars);
    if (cut < Math.floor(maxChars * 0.6)) cut = maxChars;
    const part = remaining.slice(0, cut).trim();
    if (part) await reply(sock, msg, part);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) await reply(sock, msg, remaining);
}

/* ---------------- ucapan romantis ---------------- */

const ROMANTIC_MESSAGES = [
  'Sayang, terima kasih sudah jadi bagian paling indah dalam hari-hariku. Setiap kali aku memikirkanmu, aku selalu tersenyum sendiri. ❤️',
  'Kamu bukan sekadar rumah, kamu adalah tempat pulang yang paling nyaman buat hatiku.',
  'Di antara jutaan hal yang tidak pasti di dunia ini, mencintaimu adalah satu hal yang paling aku yakini.',
  'Terima kasih sudah bertahan, sudah sabar, dan tetap memilih aku setiap hari. Aku janji akan terus menjaga hatimu.',
  'Kalau nanti aku lelah, aku cuma ingin pulang ke pelukanmu. Kamu adalah tempat istirahat favoritku.',
  'Aku mungkin tidak selalu pandai merangkai kata, tapi ketahuilah bahwa kamu selalu jadi orang pertama yang aku pikirkan saat bangun dan orang terakhir yang aku rindukan sebelum tidur.',
  'Setiap detik bersamamu terasa seperti hadiah. Aku bersyukur pernah dipertemukan denganmu.',
  'Kamu adalah alasan kenapa hal-hal biasa terasa begitu istimewa. Bahkan ngobrol sederhana denganmu bisa bikin hariku jauh lebih baik.',
  'Terima kasih sudah menjadi dirimu apa adanya. Aku mencintaimu bukan hanya saat kamu tersenyum, tapi juga saat kamu lelah dan butuh dipeluk.',
  'Aku tidak butuh kisah yang sempurna, cukup kisah yang berakhir denganmu. Tetap di sini ya, kita lewati semuanya bersama.',
  'Bukan hanya cantikmu yang membuatku jatuh hati, tapi caramu mencintaiku yang membuatku betah dan selalu ingin pulang.',
  'Maaf kalau aku belum jadi yang terbaik, tapi aku akan terus belajar menjadi seseorang yang pantas kamu perjuangkan.',
  'Terima kasih sudah hadir di hidupku dan mengajarku arti dicintai dengan tulus. Aku sayang kamu, selalu. 💕',
  'Kamu adalah doa yang tidak pernah aku sebutkan, tapi selalu aku syukuri setiap hari.',
  'Kalau boleh meminta satu hal pada waktu, aku ingin setiap detiknya berjalan bersamamu.',
];
let lastRomantic = '';
const lastTanyaAt = new Map();
const TANYA_COOLDOWN_MS = 3000;

/* ---------------- commands ---------------- */

function parseRekapArgs(args) {
  const s = String(args || '').trim().toLowerCase();
  const now = Date.now();
  if (!s) return { count: 100, from: 0, label: '100 pesan terakhir' };
  if (/^\d+$/.test(s)) {
    const n = Math.max(1, Math.min(300, Number(s)));
    return { count: n, from: 0, label: `${n} pesan terakhir` };
  }
  if (s === 'hari ini') {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return { count: 300, from: d.getTime(), label: 'hari ini (WIB)' };
  }
  if (s === 'kemarin') {
    const d = new Date(); d.setHours(0, 0, 0, 0);
    const to = d.getTime();
    d.setDate(d.getDate() - 1);
    return { count: 300, from: d.getTime(), to, label: 'kemarin (WIB)' };
  }
  const jam = s.match(/^(\d+)\s*(jam|hour|hours)$/);
  if (jam) {
    const h = Number(jam[1]);
    return { count: 300, from: now - h * 60 * 60 * 1000, label: `${h} jam terakhir` };
  }
  const hari = s.match(/^(\d+)\s*(hari|day|days)$/);
  if (hari) {
    const d = Number(hari[1]);
    return { count: 300, from: now - d * 24 * 60 * 60 * 1000, label: `${d} hari terakhir` };
  }
  return { count: 100, from: 0, label: '100 pesan terakhir' };
}

function getRekapRows(jid, spec) {
  const rows = loadHistoryCache(jid);
  const from = spec.from || 0;
  const to = spec.to || Number.POSITIVE_INFINITY;
  const filtered = rows.filter((r) => Number(r.time || 0) >= from && Number(r.time || 0) <= to);
  return filtered.slice(-spec.count);
}

function buildTranscript(rows) {
  let out = '';
  const selected = [];
  for (let i = rows.length - 1; i >= 0 && selected.length < rows.length; i--) selected.unshift(rows[i]);
  let included = 0;
  for (const r of selected) {
    const d = new Date(Number(r.time || Date.now()));
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const line = `[${hh}:${mm}] ${r.sender}: ${String(r.text || '').slice(0, 500)}`;
    if ((out + '\n' + line).length > 40000) break;
    out += (out ? '\n' : '') + line;
    included++;
  }
  const truncated = selected.length > included;
  if (truncated) {
    out = `Hanya ${included} pesan terakhir yang dirangkum\n${out}`;
  }
  return { transcript: out, count: included };
}

// --- Menu teks biasa (DIUBAH: diringkas agar tidak terpotong "Baca selengkapnya" di WhatsApp) ---
function buatTeksMenu(nama = 'kamu') {
  const namaAman = String(nama || '').trim() || 'kamu';
  return `╭━━〔 🤖 *BOT WHATSAPP* 〕━━⬣
┃ Halo, ${namaAman}! 👋
╰━━━━━━━━━━━━━━⬣

╭─〔 🧰 *UMUM* 〕
│ ➜ .ping  .menu  .me
│ ➜ .time  .uptime  .info
│ ➜ .echo <teks> : ulangi teks
╰─────────⬣

╭─〔 💬 *AI* 〕
│ ➜ .tanya <pertanyaan>
│ ➜ .rekap [50 / hari ini / 2 jam]
╰─────────⬣

╭─〔 💌 *UCAPAN* 〕
│ ➜ .ucapkan @orang [pesan]
╰─────────⬣

╭─〔 🎵 *MUSIK* 〕
│ ➜ .music <judul/link>
│ ➜ .music : putar acak
╰─────────⬣

╭─〔 🎨 *STIKER* 〕
│ ➜ .stik : foto jadi stiker
│ ➜ .stika : video/GIF animasi
│ ➜ .stiksou : stiker + suara 🔊
╰─────────⬣

💡 _.tanya bisa sambil reply pesan_`;
}

async function handleCommand(sock, msg, text) {
  if (!rememberCommandId(msg?.key?.id)) return;
  const body = text.slice(PREFIX.length).trim();
  if (!body) return;
  const [rawCmd, ...rest] = body.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const args = rest.join(' ');
  const sender = senderOf(msg, sock);
  const pushName = msg.pushName || 'Tanpa Nama';
  const isGroup = msg.key.remoteJid.endsWith('@g.us');

  switch (cmd) {
    case 'ping': {
      const t0 = Date.now();
      await reply(sock, msg, `🏓 *Pong!* (${Date.now() - t0} ms)`);
      break;
    }
    case 'menu':
    case 'help':
    case 'start': {
      // DIUBAH: kirim menu sebagai satu pesan teks biasa (bukan list/poll interaktif)
      const namaPengirim = String(msg.pushName || '').trim() || 'kamu';
      await sendBotMessage(sock, msg.key.remoteJid, { text: buatTeksMenu(namaPengirim) }, { quoted: msg });
      break;
    }
    case 'me': {
      await reply(
        sock,
        msg,
        `👤 *Info Kamu*\n` +
          `• Nama: ${pushName}\n` +
          `• Nomor: ${sender}\n` +
          `• Chat: ${isGroup ? 'Grup' : 'Pribadi'}\n` +
          `• ID Chat: ${msg.key.remoteJid}`
      );
      break;
    }
    case 'time': {
      let now;
      try {
        now = new Date().toLocaleString('id-ID', {
          timeZone: 'Asia/Jakarta',
          dateStyle: 'full',
          timeStyle: 'medium',
        });
      } catch {
        now = new Date().toISOString();
      }
      await reply(sock, msg, `🕒 *Waktu Sekarang (WIB)*\n${now}`);
      break;
    }
    case 'uptime': {
      await reply(sock, msg, `⏱️ Bot aktif selama *${formatUptime(Date.now() - START_TIME)}*`);
      break;
    }
    case 'echo': {
      if (!args) {
        await reply(sock, msg, `Ketik: ${PREFIX}echo <teks>\nContoh: ${PREFIX}echo halo dunia`);
      } else {
        await reply(sock, msg, args);
      }
      break;
    }
    case 'music': {
      await handleMusicCommand(sock, msg, args);
      break;
    }
    case 'stik':
    case 'stika':
    case 'stiksou': {
      const kind = cmd === 'stik' ? 'photo' : cmd === 'stika' ? 'animated' : 'soundSticker';

      if (cmd === 'stiksou') {
        try {
          const rawKeys = Object.keys(msg?.message || {});
          const unwrapped = unwrapMessage(msg?.message || {});
          const unwrapKeys = Object.keys(unwrapped || {});
          const mainType = unwrapKeys[0] || 'none';
          const main = unwrapped?.[mainType] || {};
          const ciPaths = [
            ['extendedTextMessage', msg?.message?.extendedTextMessage?.contextInfo],
            ['videoMessage', msg?.message?.videoMessage?.contextInfo],
            ['imageMessage', msg?.message?.imageMessage?.contextInfo],
            ['audioMessage', msg?.message?.audioMessage?.contextInfo],
            ['ptvMessage', msg?.message?.ptvMessage?.contextInfo],
            ['documentMessage', msg?.message?.documentMessage?.contextInfo],
            ['unwrapped.extendedTextMessage', unwrapped?.extendedTextMessage?.contextInfo],
            ['unwrapped.videoMessage', unwrapped?.videoMessage?.contextInfo],
            ['unwrapped.imageMessage', unwrapped?.imageMessage?.contextInfo],
            ['unwrapped.audioMessage', unwrapped?.audioMessage?.contextInfo],
            ['unwrapped.ptvMessage', unwrapped?.ptvMessage?.contextInfo],
            ['unwrapped.documentMessage', unwrapped?.documentMessage?.contextInfo],
          ];
          const foundCi = ciPaths.filter(([, v]) => v?.quotedMessage).map(([k, v]) => ({ path: k, stanzaId: v?.stanzaId, participant: v?.participant, quotedKeys: Object.keys(v?.quotedMessage || {}) }));
          console.log('[.stiksou][diag] rawKeys=', JSON.stringify(rawKeys));
          console.log('[.stiksou][diag] unwrappedType=', mainType, 'mimetype=', main?.mimetype, 'seconds=', main?.seconds, 'ptt=', main?.ptt);
          console.log('[.stiksou][diag] contextInfoFound=', JSON.stringify(foundCi));
        } catch (e) {
          console.error('[.stiksou][diag] log error', e?.message || e);
        }
      }

      if (kind !== 'photo') {
        await reply(sock, msg, 'Sebentar ya, lagi dibuat…');
      }

      let recentAudio = null;
      if (cmd === 'stiksou') {
        const found = recentAudioByChat.get(msg.key.remoteJid);
        if (found && Date.now() - found.time <= 2 * 60 * 1000) recentAudio = found;
      }
      const result = await makeSticker(sock, msg, kind, recentAudio);
      if (!result.ok) {
        await reply(sock, msg, result.error);
        break;
      }

      try {
        let sent;
        if (result.type === 'soundSticker') {
          sent = await sendBotMessage(sock,
            msg.key.remoteJid,
            { sticker: result.sticker, sound: result.sound, isAnimated: true },
            { quoted: msg }
          );
        } else {
          sent = await sendBotMessage(sock,
            msg.key.remoteJid,
            { sticker: result.sticker },
            { quoted: msg }
          );
        }
        console.log(`[Sticker] send key.id: ${sent?.key?.id || 'TIDAK ADA'}`);
        if (!sent?.key?.id) {
          await reply(sock, msg, 'Gagal membuat stiker suara, coba lagi ya');
        }
      } catch (err) {
        console.error('[Sticker] send error:', err?.stack || err?.message || err);
        await reply(sock, msg, kind === 'soundSticker' ? 'Gagal membuat stiker suara, coba lagi ya' : 'Gagal membuat stiker, coba lagi ya');
      }
      break;
    }
    case 'ucapkan': {
      const m = unwrapMessage(msg.message);
      const contextInfo =
        m?.extendedTextMessage?.contextInfo ||
        m?.imageMessage?.contextInfo ||
        m?.videoMessage?.contextInfo ||
        m?.documentMessage?.contextInfo ||
        null;

      const rawTarget = String(contextInfo?.mentionedJid?.[0] || contextInfo?.participant || '').trim();

      if (!rawTarget) {
        await reply(sock, msg, 'Tag orangnya: .ucapkan @nama isi ucapan');
        break;
      }

      if (isSelfChat(rawTarget)) {
        await reply(sock, msg, 'Maaf, jangan kirim ucapan untuk bot sendiri ya.');
        break;
      }

      const textToSend = args || pickRandom(ROMANTIC_MESSAGES, lastRomantic);
      if (!args) lastRomantic = textToSend;

      const groupJid = msg.key.remoteJid?.endsWith('@g.us') ? msg.key.remoteJid : null;
      const resolvedJid = await resolveJid(sock, groupJid, rawTarget);
      const targetJid = normalizeWhatsAppJid(resolvedJid || rawTarget);

      const sourceJid = normalizeWhatsAppJid(msg.key.remoteJid);
      const sameAsChat = jidsSame(sourceJid, targetJid);
      console.log(`[UCAPKAN] JID mentah: ${rawTarget}`);
      console.log(`[UCAPKAN] JID setelah resolve: ${resolvedJid || rawTarget}`);
      console.log(`[UCAPKAN] JID setelah normalisasi: ${targetJid}`);
      console.log(`[UCAPKAN] chat asal: ${sourceJid}; JID tujuan: ${targetJid}; sama=${sameAsChat}`);

      let dmExists = false;
      let onWhatsAppResult = null;
      if (targetJid && (targetJid.endsWith('@s.whatsapp.net') || targetJid.endsWith('@lid'))) {
        try {
          onWhatsAppResult = await sock.onWhatsApp(targetJid.endsWith('@s.whatsapp.net') ? targetJid : targetJid.split('@')[0]);
          const result = Array.isArray(onWhatsAppResult) ? onWhatsAppResult.find((r) => r?.exists) : null;
          dmExists = Boolean(result?.exists);
        } catch (err) {
          console.error('[UCAPKAN] onWhatsApp error:', err?.message || err);
        }
      }
      console.log(`[UCAPKAN] onWhatsApp: ${JSON.stringify(onWhatsAppResult)}; exists=${dmExists}`);

      let sentCount = 0;
      if (sameAsChat) {
        try {
          const sent = await sendBotMessage(sock, sourceJid, { text: textToSend }, { quoted: msg });
          sentCount = sent?.key?.id ? 1 : 0;
          console.log(`[UCAPKAN] sendMessage chat-sama key.id: ${sent?.key?.id || 'TIDAK ADA'}; jumlah=${sentCount}`);
          break;
        } catch (err) {
          console.log(`[UCAPKAN] sendMessage chat-sama error: ${err?.message || err}; jumlah=0`);
          await reply(sock, msg, 'Gagal mengirim ucapan, coba lagi ya');
          break;
        }
      }

      if (targetJid.endsWith('@lid') || !dmExists) {
        console.log('[UCAPKAN] sendMessage: skip DM, target tidak bisa diverifikasi');
      } else {
        try {
          const sent = await sendBotMessage(sock, targetJid, { text: textToSend });
          console.log(`[UCAPKAN] sendMessage key.id: ${sent?.key?.id || 'TIDAK ADA'}`);
          if (sent?.key?.id) {
            sentCount = 1;
            const mentionJid = normalizeWhatsAppJid(targetJid);
            await reply(sock, msg, `Ucapan terkirim ke @${mentionJid.split('@')[0]}`, { mentions: [mentionJid] });
            sentCount++;
            console.log(`[UCAPKAN] jumlah pesan dikirim: ${sentCount}; chat asal=${sourceJid}; tujuan=${targetJid}; sama=${sameAsChat}`);
            break;
          }
        } catch (err) {
          console.error('[UCAPKAN] sendMessage error:', err?.message || err);
        }
      }

      if (groupJid) {
        try {
          const sentFallback = await sendBotMessage(sock, groupJid, { text: textToSend, mentions: [targetJid || rawTarget] });
          console.log(`[UCAPKAN] fallback sendMessage key.id: ${sentFallback?.key?.id || 'TIDAK ADA'}`);
          if (sentFallback?.key?.id) {
            await reply(sock, msg, 'DM gagal, ucapan dikirim di grup');
            sentCount = 2;
            console.log(`[UCAPKAN] jumlah pesan dikirim: ${sentCount}; chat asal=${sourceJid}; tujuan=${targetJid}; sama=${sameAsChat}`);
          } else {
            await reply(sock, msg, 'Gagal mengirim ucapan, coba lagi ya');
          }
        } catch (err) {
          console.error('[UCAPKAN] fallback error:', err?.message || err);
          await reply(sock, msg, 'Gagal mengirim ucapan, coba lagi ya');
        }
      } else {
        await reply(sock, msg, 'Gagal mengirim ucapan, coba lagi ya');
      }
      break;
    }
    case 'rekap': {
      if (!isOwner(sock, msg)) {
        await reply(sock, msg, 'Maaf, fitur rekap hanya untuk owner.');
        break;
      }
      const control = String(args || '').trim().toLowerCase();
      if (['hapus', 'off', 'on'].includes(control)) {
        if (!isOwner(sock, msg)) {
          await reply(sock, msg, 'Perintah ini khusus pemilik bot');
          break;
        }
        if (control === 'hapus') clearHistory(msg.key.remoteJid);
        if (control === 'off') historyConfig[msg.key.remoteJid] = { enabled: false };
        if (control === 'on') historyConfig[msg.key.remoteJid] = { enabled: true };
        if (control === 'off' || control === 'on') saveHistoryConfig(historyConfig);
        await reply(sock, msg, control === 'hapus' ? 'Catatan chat di chat ini sudah dihapus' : `Pencatatan chat di chat ini sudah di-${control === 'off' ? 'matikan' : 'nyalakan'}`);
        break;
      }

      await reply(sock, msg, 'Sebentar ya, lagi merangkum...');
      const spec = parseRekapArgs(args);
      const rows = getRekapRows(msg.key.remoteJid, spec);
      if (!rows.length) {
        await reply(sock, msg, 'Belum ada obrolan yang tercatat di chat ini. Bot hanya mencatat pesan sejak aku aktif.');
        break;
      }

      const result = buildTranscript(rows);
      const prompt = `Rangkum obrolan WhatsApp di bawah ini dalam bahasa Indonesia yang santai dan ringkas. Format: 1) Ringkasan singkat 2-4 kalimat, 2) Poin penting atau keputusan, 3) Tugas/tindak lanjut/pertanyaan yang belum dijawab (sebut nama orangnya), 4) Link atau info penting yang dibagikan. Lewati bagian yang kosong. Jangan mengarang hal yang tidak ada di obrolan. Jangan menampilkan transkrip mentah. Kalau obrolannya cuma basa-basi, bilang saja begitu.\n\nTranskrip:\n${result.transcript}`;
      try {
        const { answer } = await askAI(prompt, { useTools: false });
        await reply(sock, msg, `📝 *Rekap chat* (${result.count} pesan, ${spec.label})\n\n${answer}`);
      } catch (err) {
        console.error('[Rekap] Gemini error:', err?.status || '', err?.message || err);
        const status = err?.status;
        const msgText = status === 429 ? 'Limit Gemini lagi habis/kena batas sementara. Coba lagi beberapa saat ya.'
          : (status === 503 || status === 502 || status === 504) ? 'Server Gemini lagi sibuk/overload. Coba lagi sebentar ya.'
          : 'Lagi ada gangguan saat menghubungi Gemini. Coba lagi sebentar ya.';
        await reply(sock, msg, msgText);
      }
      break;
    }
    case 'tanya': {
      const quoted = getQuotedContext(msg);
      const media = await getMediaForTanya(sock, msg);

      const own = unwrapMessage(msg.message);
      let quotedType = 'tidak ada';
      const ci = own?.extendedTextMessage?.contextInfo || own?.imageMessage?.contextInfo || own?.videoMessage?.contextInfo || own?.ptvMessage?.contextInfo || own?.documentMessage?.contextInfo || own?.stickerMessage?.contextInfo || own?.audioMessage?.contextInfo;
      if (ci?.quotedMessage) {
        quotedType = ci.quotedMessage.imageMessage ? 'imageMessage'
          : ci.quotedMessage.videoMessage ? 'videoMessage'
          : ci.quotedMessage.ptvMessage ? 'ptvMessage'
          : ci.quotedMessage.stickerMessage ? 'stickerMessage'
          : ci.quotedMessage.audioMessage ? 'audioMessage'
          : ci.quotedMessage.documentMessage ? 'documentMessage'
          : ci.quotedMessage.extendedTextMessage ? 'extendedTextMessage'
          : ci.quotedMessage.conversation ? 'conversation'
          : 'lainnya';
      }
      console.log(`[.tanya quoted] fromMe=${Boolean(msg.key?.fromMe)} tipe=${quotedType} ada=${Boolean(ci?.quotedMessage)} teks="${String(quoted?.text || '').slice(0, 80).replace(/\n/g, ' ')}"`);

      const historyTextBefore = formatChatHistory(msg.key.remoteJid);
      if (!args && !quoted && !media && !historyTextBefore) {
        await reply(sock, msg, `❓ Ketik: *${PREFIX}tanya <pertanyaan>*\nContoh: ${PREFIX}tanya jelaskan apa itu black hole`);
        break;
      }

      const tanyaQuestion = buildTanyaQuestion(quoted, args);
      const tanyaInputChars = String(args || '').trim().length + (quoted?.text?.length || 0);
      if (tanyaInputChars > MAX_CHARS) {
        await reply(sock, msg, `⚠️ Gabungan pertanyaan dan pesan yang di-reply terlalu panjang (maks ${MAX_CHARS} karakter).`);
        break;
      }
      const now = Date.now();
      const last = lastTanyaAt.get(sender) || 0;
      if (now - last < TANYA_COOLDOWN_MS) {
        await reply(sock, msg, '⏳ Tunggu sebentar sebelum bertanya lagi ya.');
        break;
      }
      lastTanyaAt.set(sender, now);

      const localValidation = validateEmailListLocally(tanyaQuestion);
      if (localValidation) {
        await replyLong(sock, msg, localValidation);
        break;
      }

      try {
        await sock.sendPresenceUpdate('composing', msg.key.remoteJid).catch(() => {});

        if (media) {
          if (media.tooLarge) {
            await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
            await reply(sock, msg, 'Medianya terlalu besar, coba yang lebih pendek');
            break;
          }
          if (media.downloadError) {
            await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
            await reply(sock, msg, 'Medianya gagal dibuka, coba kirim ulang');
            break;
          }

          if (media.type === 'videoMessage' || media.type === 'ptvMessage' || media.type === 'audioMessage') {
            await reply(sock, msg, 'Sebentar ya, lagi dilihat…');
          }

          const historyText = formatChatHistory(msg.key.remoteJid);
          const llmQuestion = [
            historyText ? `Riwayat obrolan terakhir (paling lama ke paling baru):\n${historyText}` : '',
            tanyaQuestion,
          ].filter(Boolean).join('\n\n');

          const { answer } = await askGeminiWithMedia(media, llmQuestion);
          const out = answer.trim();
          await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
          await replyLong(sock, msg, out);
          break;
        }

        const historyText = formatChatHistory(msg.key.remoteJid);

        const rekapIntent = /\b(rekap|recap|rangkum|ringkas|tadi\s+(?:ngobrolin|ngobrol|bicarain)|siapa\s+yang|ada\s+info\s+apa\s+di\s+chat|ngobrolin\s+apa)\b/i.test(args || '');
        if (rekapIntent) {
          await reply(sock, msg, 'Sebentar ya, lagi merangkum...');
          const spec = { count: 150, from: 0, label: '150 pesan terakhir' };
          const rows = getRekapRows(msg.key.remoteJid, spec);
          if (!rows.length) {
            await reply(sock, msg, 'Belum ada obrolan yang tercatat di chat ini. Bot hanya mencatat pesan sejak aku aktif.');
            break;
          }
          const result = buildTranscript(rows);
          const prompt = `Jawab pertanyaan user berdasarkan transkrip obrolan WhatsApp ini. Pertanyaan: ${tanyaQuestion}\n\nTranskrip:\n${result.transcript}`;
          try {
            const { answer } = await askAI(prompt, { useTools: false });
            await replyLong(sock, msg, answer.trim());
          } catch (err) {
            console.error('[Rekap via tanya] Gemini error:', err?.status || '', err?.message || err);
            const status = err?.status;
            const msgText = status === 429 ? 'Limit Gemini lagi habis/kena batas sementara. Coba lagi beberapa saat ya.'
              : (status === 503 || status === 502 || status === 504) ? 'Server Gemini lagi sibuk/overload. Coba lagi sebentar ya.'
              : 'Lagi ada gangguan saat menghubungi Gemini. Coba lagi sebentar ya.';
            await reply(sock, msg, msgText);
          }
          break;
        }

        const urlTextParts = [args, quoted?.text || '', historyText].filter(Boolean);
        const urls = extractUrls(urlTextParts.join('\n')).slice(0, 3);

        if (urls.length) {
          await reply(sock, msg, 'Sebentar ya, lagi dibuka…');
          const linkContents = [];
          for (const url of urls) {
            const result = await fetchLinkContent(url);
            if (result.kind === 'private') {
              await reply(sock, msg, "File ini privat. Ubah akses jadi 'Siapa saja yang memiliki link' lalu coba lagi.");
              break;
            }
            if (result.kind === 'folder') {
              await reply(sock, msg, 'Folder tidak bisa dibaca langsung. Kirim link file-nya satu per satu ya.');
              break;
            }
            if (result.kind === 'too_large') {
              await reply(sock, msg, 'File terlalu besar (maks 15 MB)');
              break;
            }
            if (result.kind === 'error') {
              console.error('[Link] fetch error:', result.message);
              await reply(sock, msg, 'Linknya gagal dibuka sekarang. Coba kirim ulang linknya ya.');
              break;
            }

            const mime = result.mimeType || '';
            if (/^text\//.test(mime) || ['application/json','application/xml','text/csv','text/markdown'].includes(mime)) {
              const text = result.buffer.toString('utf8').slice(0, 30000);
              linkContents.push(`Isi dari ${url}:\n${text}`);
            } else if (/^image\/(jpeg|png|webp|bmp)|^application\/pdf|^audio\//.test(mime) || /^video\//.test(mime)) {
              linkContents.push({ media: { mimeType: mime || 'application/octet-stream', buffer: result.buffer }, url });
            } else {
              await reply(sock, msg, 'Format belum didukung');
              break;
            }
          }

          if (linkContents.length) {
            const textItems = linkContents.filter((x) => typeof x === 'string').join('\n\n');
            const mediaItems = linkContents.filter((x) => typeof x === 'object');
            const request = tanyaQuestion || 'Baca isi link dan jelaskan secara singkat.';
            let prompt = [textItems, request].filter(Boolean).join('\n\n');

            if (mediaItems.length) {
              const media = mediaItems[0].media;
              prompt = `Isi dari ${mediaItems[0].url}:\n${textItems ? textItems + '\n\n' : ''}${prompt}`;
              const { answer } = await askGeminiWithMedia(media, prompt);
              await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
              await replyLong(sock, msg, answer.trim());
            } else {
              const { answer } = await askAI(prompt);
              await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
              await replyLong(sock, msg, answer.trim());
            }
            break;
          }
        }

        const llmQuestion = [
          historyText ? `Riwayat obrolan terakhir (paling lama ke paling baru):\n${historyText}` : '',
          tanyaQuestion,
        ].filter(Boolean).join('\n\n');

        const { answer } = await askAI(llmQuestion);
        const out = answer.trim();
        await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
        await replyLong(sock, msg, out);
      } catch (err) {
        await sock.sendPresenceUpdate('paused', msg.key.remoteJid).catch(() => {});
        console.error('[.tanya] error:', err?.status || '', err?.message || err);
        const status = err?.status;
        const msgText = status === 429 ? 'Limit Gemini lagi habis/kena batas sementara. Coba lagi beberapa saat ya.'
          : (status === 503 || status === 502 || status === 504) ? 'Server Gemini lagi sibuk/overload. Coba lagi sebentar ya.'
          : status === 401 || status === 403 ? 'Akses Gemini ditolak (API key/izin bermasalah). Cek konfigurasi bot ya.'
          : 'Lagi ada gangguan saat menghubungi Gemini. Coba lagi sebentar ya.';
        await reply(sock, msg, msgText);
      }
      break;
    }
    case 'info': {
      await reply(
        sock,
        msg,
        `ℹ️ *Info Bot*\n` +
          `• Library: Baileys v7 (WhatsApp Web API)\n` +
          `• Prefix: ${PREFIX}\n` +
          `• Uptime: ${formatUptime(Date.now() - START_TIME)}\n` +
          `• Status: ${isConnected ? 'Terhubung ✅' : 'Terputus ❌'}`
      );
      break;
    }
    default: {
      await reply(sock, msg, `❓ Perintah *${PREFIX}${cmd}* tidak dikenal.\nKetik *${PREFIX}menu* untuk daftar perintah.`);
    }
  }
}

/* ---------------- WhatsApp connection ---------------- */

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  currentSock = sock;
  sock.ev.on('creds.update', saveCreds);

  // Mode pairing code (hanya jika belum terdaftar dan WA_PHONE diisi)
  if (PHONE && !state.creds.registered && !pairingRequested) {
    pairingRequested = true;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PHONE);
        console.log('\n========================================');
        console.log('  PAIRING CODE : ' + code.match(/.{1,4}/g).join('-'));
        console.log('========================================');
        console.log('Buka WhatsApp > Perangkat Tertaut > Tautkan Perangkat >');
        console.log('Tautkan dengan nomor telepon, lalu masukkan kode di atas.\n');
      } catch (err) {
        console.error('[!] Gagal minta pairing code:', err.message);
        pairingRequested = false;
      }
    }, 3000);
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !PHONE) {
      console.log('\n[QR] Scan QR ini dari WhatsApp > Perangkat Tertaut > Tautkan Perangkat:\n');
      qrcode.generate(qr, { small: true });
      fs.writeFileSync(path.join(__dirname, 'last_qr.txt'), qr);
      console.log('\n(QR juga disimpan di ~/wa-bot/last_qr.txt)');
    }

    if (connection === 'open') {
      isConnected = true;
      const me = sock.user;
      console.log(`\n[OK] Terhubung ke WhatsApp sebagai ${me?.name || ''} (${me?.id || ''})`);
      console.log(`[INFO] Bot siap. Prefix: ${PREFIX} | API lokal: http://127.0.0.1:${API_PORT}`);
      console.log('[INFO] Tekan Ctrl+C untuk berhenti.\n');
    }

    if (connection === 'close') {
      isConnected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = Object.entries(DisconnectReason).find(([, v]) => v === code)?.[0] || code;
      console.log(`\n[!] Koneksi terputus: ${reason}`);

      if (code === DisconnectReason.loggedOut) {
        console.log('[!] Sesi logout. Hapus folder auth_info_baileys lalu jalankan ulang untuk pairing baru.');
        process.exit(1);
      }

      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          console.log('[..] Menyambung ulang...');
          start().catch((e) => console.error('[!] Reconnect gagal:', e.message));
        }, 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        const jid = msg.key.remoteJid;
        if (!isUserChat(jid)) continue;
        if (jid === 'status@broadcast') continue;
        if (msg.key.id && sentIds.has(msg.key.id)) continue;

        const fromMe = Boolean(msg.key.fromMe);

        const text = extractText(msg);

        // DIHAPUS: handler interactiveResponseMessage/nativeFlowResponseMessage (menu list interaktif) — tidak dipakai lagi karena .menu sekarang teks biasa.

        // Penyimpanan JSONL: semua pesan teks/media biasa; perintah dan protokol dilewati.
        const historyText = extractHistoryText(msg);
        if (historyText && !historyText.startsWith('.') && !text?.startsWith(PREFIX)) {
          const senderName = fromMe
            ? 'Saya'
            : String(msg.pushName || senderOf(msg, sock) || 'Seseorang').slice(0, 80);
          const replyInfo = getReplyInfo(msg, sock);
          const finalText = `${historyText}${replyInfo ? ` ${replyInfo}` : ''}`.slice(0, 500);
          const row = {
            id: String(msg.key.id || ''),
            time: Number(msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now()),
            sender: senderName,
            text: finalText,
          };
          appendHistory(jid, row);
        }

        const ownAudio = unwrapMessage(msg.message)?.audioMessage;
        if (ownAudio) {
          recentAudioByChat.set(jid, {
            stanzaId: msg.key?.id,
            participant: msg.key?.participant,
            type: 'audioMessage',
            media: ownAudio,
            time: Date.now(),
          });
        }

        // Riwayat teks hanya untuk pesan biasa; pesan perintah dan balasan bot tidak disimpan.
        if (text && !text.startsWith(PREFIX)) {
          const historySender = fromMe
            ? 'Saya'
            : String(msg.pushName || senderOf(msg, sock) || 'Seseorang').slice(0, 80);
          rememberChatMessage(jid, historySender, text);
        }

        // Pemilik boleh mengetik perintah di chat mana pun, tapi pesan biasa tidak diproses.
        if (fromMe && !text.startsWith(PREFIX)) continue;

        const stickerMessage = msg.message?.audioStickerMessage?.message?.stickerMessage
          || msg.message?.stickerMessage
          || msg.message?.ephemeralMessage?.message?.stickerMessage
          || msg.message?.viewOnceMessage?.message?.stickerMessage;
        if (stickerMessage) {
          const safeStickerJson = {
            key: {
              id: msg.key?.id,
              remoteJid: msg.key?.remoteJid,
              participant: msg.key?.participant,
              fromMe: msg.key?.fromMe,
            },
            stickerMessage: {
              mimetype: stickerMessage.mimetype,
              isAnimated: stickerMessage.isAnimated,
              isAvatar: stickerMessage.isAvatar,
              isAiSticker: stickerMessage.isAiSticker,
              isLottie: stickerMessage.isLottie,
              firstFrameLength: stickerMessage.firstFrameLength,
              width: stickerMessage.width,
              height: stickerMessage.height,
              mediaKeyLength: stickerMessage.mediaKey?.length,
              directPath: stickerMessage.directPath,
              fileSha256Length: stickerMessage.fileSha256?.length,
              fileEncSha256Length: stickerMessage.fileEncSha256?.length,
              fileLength: stickerMessage.fileLength,
              audioMessage: stickerMessage.audioMessage
                ? {
                    mimetype: stickerMessage.audioMessage.mimetype,
                    seconds: stickerMessage.audioMessage.seconds,
                    fileLength: stickerMessage.audioMessage.fileLength,
                    mediaKeyLength: stickerMessage.audioMessage.mediaKey?.length,
                    directPath: stickerMessage.audioMessage.directPath,
                    fileSha256Length: stickerMessage.audioMessage.fileSha256?.length,
                    fileEncSha256Length: stickerMessage.audioMessage.fileEncSha256?.length,
                  }
                : null,
              contextInfo: stickerMessage.contextInfo || null,
            },
            audioStickerWrapper: Boolean(msg.message?.audioStickerMessage),
          };
          console.log('[Sticker] incoming sound/data:', JSON.stringify(safeStickerJson));
        }

        if (!text) continue;

        const sender = senderOf(msg, sock);
        const chatLabel = jid.endsWith('@g.us') ? `[GRUP ${jid}]` : '[PRIVAT]';
        console.log(`[PESAN] ${chatLabel} ${sender} (${msg.pushName || '-'}): ${text}`);

        if (text.startsWith(PREFIX)) {
          await handleCommand(sock, msg, text);
        }
      } catch (err) {
        console.error('[!] Error memproses pesan:', err.message);
      }
    }
  });

  return sock;
}

/* ---------------- local HTTP API ---------------- */

function normalizeJid(to) {
  const raw = String(to || '').trim();
  if (!raw) return '';
  if (raw.includes('@')) return raw;
  const digits = raw.replace(/[^0-9]/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function checkToken(req) {
  if (!API_TOKEN) return true;
  const h = req.headers['authorization'] || '';
  const x = req.headers['x-api-token'] || '';
  return h === `Bearer ${API_TOKEN}` || x === API_TOKEN;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${API_PORT}`);

  if (!checkToken(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    return sendJson(res, 200, {
      ok: true,
      connected: isConnected,
      user: currentSock?.user || null,
      uptimeMs: Date.now() - START_TIME,
    });
  }

  const isSend =
    (req.method === 'POST' && url.pathname === '/send') ||
    (req.method === 'GET' && url.pathname === '/send');

  if (!isSend) {
    return sendJson(res, 404, { ok: false, error: 'Not found. Gunakan GET /status atau POST /send' });
  }

  const handleSend = async ({ to, text }) => {
    if (!isConnected || !currentSock) {
      return sendJson(res, 503, { ok: false, error: 'WhatsApp belum terhubung' });
    }
    const jid = normalizeJid(to);
    if (!jid || !text) {
      return sendJson(res, 400, { ok: false, error: 'Field "to" dan "text" wajib diisi' });
    }
    try {
      const sent = await currentSock.sendMessage(jid, { text: String(text) });
      rememberSentId(sent?.key?.id);
      console.log(`[KIRIM] ${jid}: ${String(text).slice(0, 120)}`);
      return sendJson(res, 200, { ok: true, to: jid, id: sent?.key?.id || null });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  };

  if (req.method === 'GET') {
    const to = url.searchParams.get('to');
    const text = url.searchParams.get('text');
    return handleSend({ to, text });
  }

  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 1_000_000) req.destroy();
  });
  req.on('end', () => {
    try {
      const body = raw ? JSON.parse(raw) : {};
      handleSend({ to: body.to, text: body.text });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Body harus JSON valid: {"to":"628xxx","text":"halo"}' });
    }
  });
});

server.listen(API_PORT, '127.0.0.1', () => {
  console.log(`[API] HTTP API lokal aktif di http://127.0.0.1:${API_PORT}`);
});

process.on('SIGINT', () => {
  console.log('\n[INFO] Menghentikan bot...');
  process.exit(0);
});

start().catch((err) => {
  console.error('[!] Fatal:', err);
  process.exit(1);
});
