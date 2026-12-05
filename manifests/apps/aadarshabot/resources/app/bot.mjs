// Aadarsha's funky WhatsApp bot.
// WhatsApp side: Baileys links this process as a "linked device" of a WhatsApp (Business)
// account, so it can sit in ordinary groups (the official Cloud API can't).
// Web side: a tiny login page that shows the QR / pairing code. It is protected by basic
// auth at the ingress; anyone who could open it could link their own account instead.
import http from 'node:http';
import fs from 'node:fs/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  areJidsSameUser,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { awayMessage, funnyReply, llmEnabled } from './brain.mjs';
import { handleGame, randomAwayLine, randomMentionLine } from './games.mjs';

const AUTH_DIR = process.env.AUTH_DIR || './auth';
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_HOST = process.env.PUBLIC_HOST || '';
const TRIGGERS = (process.env.TRIGGER_WORDS || 'aadarshadhakalg,aadarshadhakal,@aadarsha')
  .split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
const COOLDOWN_MS = Number(process.env.CHAT_COOLDOWN_MS || 4000); // per group, for free-form replies

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const state = { status: 'starting', qr: null, pairingCode: null, me: null, lastError: null };
let sock = null;

// Messages we sent, so retries can be re-encrypted (getMessage) and our own echoes ignored.
const sent = new Map();
const remember = (msg) => {
  if (!msg?.key?.id) return;
  sent.set(msg.key.id, msg.message);
  if (sent.size > 500) sent.delete(sent.keys().next().value);
};

const history = new Map(); // chatId -> [{ name, text }]
const lastReplyAt = new Map(); // chatId -> ms

function pushHistory(chatId, name, text) {
  const h = history.get(chatId) || [];
  h.push({ name, text: text.slice(0, 500) });
  while (h.length > 12) h.shift();
  history.set(chatId, h);
}

function textOf(message) {
  const m = normalizeMessageContent(message);
  if (!m) return { text: '', ctx: null };
  const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
  const ctx = m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo || m.videoMessage?.contextInfo || null;
  return { text, ctx };
}

function isMe(jid) {
  if (!jid || !sock?.user) return false;
  return areJidsSameUser(jid, sock.user.id) || (sock.user.lid && areJidsSameUser(jid, sock.user.lid));
}

async function reply(chatId, text, quoted) {
  try {
    await sock.sendPresenceUpdate('composing', chatId);
    await new Promise((r) => setTimeout(r, 600 + Math.random() * 900)); // look human, and avoid burst sends
    // Pick the id first and remember it before sending: Baileys emits our own message as an
    // upsert before sendMessage returns, and it must not look like Aadarsha replying.
    const messageId = generateMessageIDV2(sock.user?.id);
    sent.set(messageId, undefined);
    const msg = await sock.sendMessage(chatId, { text }, quoted ? { quoted, messageId } : { messageId });
    remember(msg);
    await sock.sendPresenceUpdate('paused', chatId);
  } catch (err) {
    console.error('send failed', chatId, err?.message || err);
  }
}

// ---------------------------------------------------------------- away replies
// In one-to-one chats the bot stays quiet unless Aadarsha leaves someone hanging: after
// AWAY_AFTER_MS without his reply it sends one "dada ko aatma" line. His own reply (from any
// device) cancels it, and one line covers a whole unanswered stretch so nobody gets spammed.
const AWAY_AFTER_MS = Number(process.env.AWAY_AFTER_MS || 5 * 60_000);
const AWAY_COOLDOWN_MS = Number(process.env.AWAY_COOLDOWN_MS || 30 * 60_000);
const away = new Map(); // chat key -> { keys, timer, sentAt }

// Baileys 7 may name a chat by phone number and by LID; track both so a reply on either cancels.
const chatKeys = (key) => [...new Set([key.remoteJid, key.remoteJidAlt].filter(Boolean).map(jidNormalizedUser))];

function ownerReplied(key) {
  for (const k of chatKeys(key)) {
    const st = away.get(k);
    if (!st) continue;
    clearTimeout(st.timer);
    for (const kk of st.keys) away.delete(kk);
  }
}

function startAwayTimer(m, chatId) {
  const keys = chatKeys(m.key);
  const existing = keys.map((k) => away.get(k)).find(Boolean);
  if (existing && (existing.timer || Date.now() - existing.sentAt < AWAY_COOLDOWN_MS)) return;
  const st = { keys, sentAt: 0, timer: null };
  st.timer = setTimeout(async () => {
    st.timer = null;
    st.sentAt = Date.now();
    const out = (await awayMessage({ history: history.get(chatId) || [] })) || randomAwayLine();
    pushHistory(chatId, 'बोट', out);
    await reply(chatId, out);
  }, AWAY_AFTER_MS);
  for (const k of keys) away.set(k, st);
}

// Reactions, deletes and key exchanges are not "someone wrote to me".
const IGNORED = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage', 'keepInChatMessage']);
const isRealMessage = (message) => Object.keys(normalizeMessageContent(message) || {}).some((k) => !IGNORED.has(k));

async function onMessage(m, live) {
  const chatId = m.key.remoteJid;
  if (!chatId || chatId === 'status@broadcast' || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast')) return;
  if (!m.message || sent.has(m.key.id) || !isRealMessage(m.message)) return;

  const isGroup = chatId.endsWith('@g.us');
  // Aadarsha answered this chat himself (text, voice note, sticker...): the aatma stands down.
  if (m.key.fromMe && !isGroup) ownerReplied(m.key);
  if (!live) return; // offline backlog: only used to cancel timers, never answered

  const { text, ctx } = textOf(m.message);
  const name = (m.key.fromMe ? 'आदर्श' : m.pushName) || 'साथी';
  if (text.trim()) pushHistory(chatId, name, text);

  // This is the owner's own account: their typed messages arrive as fromMe. Only commands
  // from them count, so the bot doesn't answer everything Aadarsha types.
  if (m.key.fromMe && !text.trim().startsWith('!')) return;

  // 1. Commands and running games work everywhere, instantly.
  const gameReply = text.trim() ? handleGame(chatId, text, name) : null;
  if (gameReply) {
    pushHistory(chatId, 'बोट', gameReply);
    return reply(chatId, gameReply, m);
  }
  if (m.key.fromMe) return;

  // 2. One-to-one chats: wait to see if Aadarsha replies.
  if (!isGroup) return startAwayTimer(m, chatId);

  // 3. Groups: answer only when called.
  if (!text.trim()) return;
  const lower = text.toLowerCase();
  const mentionedAadarsha = TRIGGERS.some((w) => lower.includes(w));
  const mentionedBot = (ctx?.mentionedJid || []).some(isMe);
  const repliedToBot = ctx?.participant && isMe(ctx.participant) && ctx.stanzaId && sent.has(ctx.stanzaId);
  if (!(mentionedAadarsha || mentionedBot || repliedToBot)) return;

  const now = Date.now();
  if (now - (lastReplyAt.get(chatId) || 0) < COOLDOWN_MS) return;
  lastReplyAt.set(chatId, now);

  const generated = await funnyReply({ history: history.get(chatId) || [], isGroup, mentionedAadarsha: mentionedAadarsha || mentionedBot });
  const out = generated || randomMentionLine();
  pushHistory(chatId, 'बोट', out);
  return reply(chatId, out, m);
}

async function start() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  sock = makeWASocket({
    auth,
    version,
    logger,
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect: false, // keep the owner's phone notifications working
    syncFullHistory: false,
    getMessage: async (key) => sent.get(key.id),
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    if (u.qr) {
      state.status = 'waiting-for-scan';
      state.qr = u.qr;
    }
    if (u.connection === 'open') {
      state.status = 'connected';
      state.qr = null;
      state.pairingCode = null;
      state.me = jidNormalizedUser(sock.user?.id);
      console.log('connected as', state.me);
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      state.lastError = `${code || ''} ${u.lastDisconnect?.error?.message || ''}`.trim();
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone: wipe the session so a fresh QR appears.
        console.warn('logged out, clearing session');
        await fs.rm(AUTH_DIR, { recursive: true, force: true });
        state.status = 'logged-out';
        state.me = null;
      } else {
        state.status = 'reconnecting';
      }
      setTimeout(() => start().catch((e) => console.error('restart failed', e)), 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // 'append' is history caught up after a reconnect: it may hold Aadarsha's replies (which
    // cancel away timers) but is never answered.
    for (const m of messages) {
      onMessage(m, type === 'notify').catch((err) => console.error('message handler failed', err?.message || err));
    }
  });
}

// ---------------------------------------------------------------- login page

const page = (body) => `<!DOCTYPE html><html lang="ne"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>आदर्शको बोट</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;justify-content:center;padding:2rem 1rem;margin:0}
main{max-width:420px;width:100%;text-align:center}
h1{font-size:1.5rem}.card{background:#1e293b;border-radius:16px;padding:1.5rem;margin:1rem 0}
img{width:100%;max-width:300px;background:#fff;border-radius:12px;padding:8px;box-sizing:border-box}
code{font-size:2rem;letter-spacing:.3rem;color:#facc15}
input,button{font:inherit;padding:.6rem .9rem;border-radius:10px;border:0;margin:.25rem}
button{background:#22c55e;color:#052e16;font-weight:600;cursor:pointer}
.danger{background:#ef4444;color:#fff}.muted{color:#94a3b8;font-size:.9rem}
</style></head><body><main><h1>🤖 आदर्शको फंकी बोट</h1>${body}</main></body></html>`;

async function renderHome() {
  const ai = `<p class="muted">Gemini: ${llmEnabled() ? '✅ on' : '❌ off (canned jokes only — set GEMINI_API_KEY)'}</p>`;
  if (state.status === 'connected') {
    return page(`<div class="card"><p>✅ Connected as <b>+${(state.me || '').split('@')[0]}</b></p>
<form method="post" action="/logout"><button class="danger">Unlink / re-login</button></form></div>${ai}`);
  }
  let body = `<div class="card"><p>Status: <b>${state.status}</b></p>`;
  if (state.qr) {
    const img = await QRCode.toDataURL(state.qr, { margin: 1, width: 300 });
    body += `<p>WhatsApp Business → ⋮ / Settings → <b>Linked devices</b> → <b>Link a device</b>, then scan:</p><img src="${img}" alt="QR">`;
  }
  if (state.pairingCode) body += `<p>Or enter this code on your phone:</p><code>${state.pairingCode}</code>`;
  body += `</div><div class="card"><p>Only have one phone? Link with a code instead:</p>
<form method="post" action="/pair"><input name="phone" placeholder="9779812345678" inputmode="numeric" required><button>Get code</button></form>
<p class="muted">Country code + number, digits only. Then: Linked devices → Link with phone number.</p></div>${ai}
<p class="muted">This page refreshes every 5 seconds.</p><script>setTimeout(()=>location.reload(),5000)</script>`;
  return page(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2048) req.destroy(); });
    req.on('end', () => resolve(new URLSearchParams(data)));
  });
}

// Basic auth credentials ride along on cross-site form posts, so refuse POSTs from other origins.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return req.headers['sec-fetch-site'] !== 'cross-site';
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || (PUBLIC_HOST && host === PUBLIC_HOST);
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(state.status);
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(await renderHome());
    }
    if (req.method === 'POST' && (req.url === '/pair' || req.url === '/logout')) {
      if (!sameOrigin(req)) {
        res.writeHead(403);
        return res.end('forbidden');
      }
      const form = await readBody(req);
      if (req.url === '/pair') {
        const phone = (form.get('phone') || '').replace(/\D/g, '');
        if (phone.length >= 8 && state.status !== 'connected' && sock) {
          state.pairingCode = await sock.requestPairingCode(phone).catch((e) => {
            state.lastError = e?.message;
            return null;
          });
        }
      } else if (sock && state.status === 'connected') {
        await sock.logout().catch(() => {}); // triggers loggedOut -> session wipe -> fresh QR
      }
      res.writeHead(303, { location: '/' });
      return res.end();
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    console.error('http error', err);
    res.writeHead(500);
    res.end('error');
  }
});

server.listen(PORT, () => console.log(`login page on :${PORT}, gemini ${llmEnabled() ? 'on' : 'off'}`));
start().catch((err) => {
  console.error("startup failed", err);
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); sock?.end?.(); process.exit(0); });
