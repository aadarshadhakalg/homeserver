// Aadarsha's funky WhatsApp bot.
// WhatsApp side: Baileys links this process as a "linked device" of a WhatsApp (Business)
// account, so it can sit in ordinary groups (the official Cloud API can't).
// Web side: a signed-in dashboard (web.mjs) for linking WhatsApp and editing settings.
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
import { awayMessage, funnyReply, llmEnabled, memoryReply } from './brain.mjs';
import { addDraft, closeDraft, getDraft, pendingDrafts } from './drafts.mjs';
import { handleGame, randomAwayLine, randomMentionLine } from './games.mjs';
import { matchContact, memoryConfigured, projectContext, recentMessages, storeMessage } from './memory.mjs';
import { logReply } from './replies.mjs';
import { settings } from './settings.mjs';
import { startWeb } from './web.mjs';

const AUTH_DIR = process.env.AUTH_DIR || './auth';
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_HOST = process.env.PUBLIC_HOST || '';
// Trigger words, delays and switches are read from settings() on each message (dashboard-editable).
const triggers = () => settings().triggerWords.split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);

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
  if (!sock || state.status !== 'connected') return false;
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
    return true;
  } catch (err) {
    console.error('send failed', chatId, err?.message || err);
    return false;
  }
}

// Who a reply went to, for the dashboard log: the group's name, or the person's number.
const groupNames = new Map(); // group jid -> subject
async function chatLabel(key) {
  const chatId = key.remoteJid;
  if (chatId.endsWith('@g.us')) {
    if (!groupNames.has(chatId)) {
      const subject = await sock.groupMetadata(chatId).then((g) => g.subject).catch(() => null);
      if (subject) groupNames.set(chatId, subject);
      return subject || 'group';
    }
    return groupNames.get(chatId);
  }
  // Baileys 7 may name the chat by LID; the phone number is then in remoteJidAlt.
  const pn = [key.remoteJid, key.remoteJidAlt].find((j) => j?.endsWith('@s.whatsapp.net'));
  return pn ? `+${pn.split('@')[0]}` : chatId.split('@')[0];
}

async function logged(kind, m, incoming, out) {
  logReply({ kind, chat: await chatLabel(m.key), from: m.key.fromMe ? 'you' : m.pushName || '', incoming, reply: out });
}

// ---------------------------------------------------------------- away replies
// In one-to-one chats the bot sends one short auto-reply after awayAfterSec (0 = instant)
// unless Aadarsha replies first. His own reply (from any device) cancels it and resets the
// cooldown; one line covers a whole unanswered stretch so nobody gets spammed.
const away = new Map(); // chat key -> { keys, timer, sentAt }

// Baileys 7 may name a chat by phone number and by LID; track both so a reply on either cancels.
const chatKeys = (key) => [...new Set([key.remoteJid, key.remoteJidAlt].filter(Boolean).map(jidNormalizedUser))];

function ownerReplied(key) {
  for (const k of chatKeys(key)) {
    for (const map of [away, memoryJobs]) {
      const st = map.get(k);
      if (!st) continue;
      clearTimeout(st.timer);
      st.cancelled = true;
      for (const kk of st.keys) map.delete(kk);
    }
  }
}

function startAwayTimer(m, chatId, text) {
  const keys = chatKeys(m.key);
  const existing = keys.map((k) => away.get(k)).find(Boolean);
  if (existing && (existing.timer || Date.now() - existing.sentAt < settings().awayCooldownMin * 60_000)) return;
  const st = { keys, sentAt: 0, timer: null };
  st.timer = setTimeout(async () => {
    st.timer = null;
    st.sentAt = Date.now();
    const out = (await awayMessage({ history: history.get(chatId) || [] })) || randomAwayLine();
    pushHistory(chatId, 'बोट', out);
    await reply(chatId, out);
    await logged('personal', m, text || '(voice/photo/sticker)', out);
  }, settings().awayAfterSec * 1000);
  for (const k of keys) away.set(k, st);
}

// ---------------------------------------------------------------- replies from memory
// Contacts tagged with projects in the dashboard (e.g. Pradeep -> Beema365) get their chats
// stored in FalkorDB. When they write, the bot waits for the burst of messages to end, asks
// Gemini for an answer from memory, then either sends it (auto contacts, after a pause Aadarsha
// can pre-empt by replying) or sends it to Aadarsha's "Message yourself" chat as a draft.
const memoryJobs = new Map(); // chat key -> { keys, timer, cancelled }
const chatContact = new Map(); // chat key -> contact, so Aadarsha's replies to name-matched contacts are stored too

const phonesOf = (key) =>
  [key.remoteJid, key.remoteJidAlt, key.participantAlt].filter((j) => j?.endsWith('@s.whatsapp.net')).map((j) => j.split('@')[0].split(':')[0]);

async function taggedContact(m) {
  if (!memoryConfigured() || !settings().memoryReplies) return null;
  const keys = chatKeys(m.key);
  const found = await matchContact(phonesOf(m.key), m.key.fromMe ? '' : m.pushName);
  if (found) for (const k of keys) chatContact.set(k, found);
  return found || (m.key.fromMe ? keys.map((k) => chatContact.get(k)).find(Boolean) : null) || null;
}

const selfChat = () => jidNormalizedUser(sock?.user?.id);
const contactLabel = (c) => `${c.name || 'contact'}${c.phone ? ` (+${c.phone})` : ''}`;

function scheduleMemoryReply(m, chatId, contact) {
  const keys = chatKeys(m.key);
  const old = keys.map((k) => memoryJobs.get(k)).find(Boolean);
  if (old) {
    clearTimeout(old.timer);
    old.cancelled = true;
  }
  const job = { keys, timer: null, cancelled: false };
  job.timer = setTimeout(() => {
    job.timer = null;
    runMemoryReply(m, chatId, contact, job).catch((err) => console.error('memory reply failed', err?.message || err));
  }, settings().memoryWaitSec * 1000);
  for (const k of keys) memoryJobs.set(k, job);
}

async function runMemoryReply(m, chatId, contact, job) {
  const done = () => {
    for (const k of job.keys) if (memoryJobs.get(k) === job) memoryJobs.delete(k);
  };
  let messages = await recentMessages(contact.id, 30);
  // FalkorDB unreachable: answer from the in-memory lines of this chat instead.
  if (!messages.length) messages = (history.get(chatId) || []).map((h) => ({ fromMe: h.name === 'आदर्श', name: h.name, text: h.text }));
  const unanswered = [];
  for (let i = messages.length - 1; i >= 0 && !messages[i].fromMe; i--) unanswered.unshift(messages[i].text);
  const incoming = unanswered.join('\n') || textOf(m.message).text;
  const { projects, facts } = await projectContext(contact, incoming);
  const out = await memoryReply({ contact, projects, facts, messages });
  if (job.cancelled) return; // Aadarsha answered while the model was thinking
  if (!out?.relevant) {
    done();
    return settings().dmAway ? startAwayTimer(m, chatId, incoming) : undefined;
  }

  // Auto-send only to contacts matched by phone number (a WhatsApp name can be faked), and
  // only when the model found the answer in memory; anything else becomes a draft.
  if (contact.mode === 'auto' && !contact.byName && out.confident) {
    job.timer = setTimeout(async () => {
      job.timer = null;
      done();
      if (job.cancelled) return;
      if (await reply(chatId, out.reply)) {
        pushHistory(chatId, 'आदर्श', out.reply);
        await storeMessage(contact, { fromMe: true, name: 'Aadarsha (bot)', text: out.reply });
        await logged('memory', m, incoming, out.reply);
      }
    }, settings().autoSendAfterSec * 1000);
    return;
  }

  done();
  const projectNames = projects.map((p) => p.name).join(', ');
  const id = addDraft({ chatId, contactId: contact.id, contactName: contactLabel(contact), projects: projectNames, incoming: incoming.slice(0, 600), text: out.reply });
  const why = contact.mode === 'auto' ? (contact.byName ? ' (matched by name only, so not auto-sent)' : ' (not sure of the answer, so not auto-sent)') : '';
  await reply(
    selfChat(),
    `📝 *Draft #${id}* for ${contactLabel(contact)}${projectNames ? ` · ${projectNames}` : ''}${why}\n\n` +
      `They wrote:\n${incoming.slice(0, 600)}\n\nReply:\n${out.reply}\n\n` +
      `!send ${id} · !edit ${id} <your text> · !skip ${id}`,
  );
  if (settings().dmAway) startAwayTimer(m, chatId, incoming);
}

// Sends a pending draft, as written or with Aadarsha's text instead. Returns a status line.
export async function sendDraft(id, text) {
  const d = getDraft(id);
  if (!d || d.status !== 'pending') return `Draft #${id} is not waiting to be sent.`;
  const body = String(text ?? d.text).trim();
  if (!body) return 'Nothing to send.';
  if (!(await reply(d.chatId, body))) return `Could not send #${id}: WhatsApp is ${state.status}.`;
  closeDraft(id, 'sent', body);
  pushHistory(d.chatId, 'आदर्श', body);
  await storeMessage({ id: d.contactId }, { fromMe: true, name: 'Aadarsha', text: body });
  logReply({ kind: 'memory', chat: d.contactName, from: 'you', incoming: d.incoming, reply: body });
  return `✅ Sent #${id} to ${d.contactName}.`;
}

export function skipDraft(id) {
  const d = getDraft(id);
  if (!d || d.status !== 'pending') return `Draft #${id} is not waiting to be sent.`;
  closeDraft(id, 'skipped');
  return `🗑️ Skipped #${id}.`;
}

// Commands Aadarsha types in his own "Message yourself" chat.
async function draftCommand(text) {
  const [, cmd, id, rest] = text.trim().match(/^!(send|edit|skip|drafts)\b\s*(\d+)?\s*([\s\S]*)$/i) || [];
  if (!cmd) return null;
  switch (cmd.toLowerCase()) {
    case 'drafts': {
      const list = pendingDrafts();
      return list.length ? list.map((d) => `#${d.id} → ${d.contactName}: ${d.text.slice(0, 120)}`).join('\n\n') : 'No drafts waiting.';
    }
    case 'send':
      return id ? sendDraft(id) : 'Usage: !send <number>';
    case 'edit':
      return id && rest.trim() ? sendDraft(id, rest) : 'Usage: !edit <number> <your text>';
    case 'skip':
      return id ? skipDraft(id) : 'Usage: !skip <number>';
  }
  return null;
}

// Reactions, deletes and key exchanges are not "someone wrote to me".
const IGNORED = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage', 'keepInChatMessage']);
const isRealMessage = (message) => Object.keys(normalizeMessageContent(message) || {}).some((k) => !IGNORED.has(k));

async function onMessage(m, live) {
  const chatId = m.key.remoteJid;
  if (!chatId || chatId === 'status@broadcast' || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast')) return;
  if (!m.message || sent.has(m.key.id) || !isRealMessage(m.message)) return;

  const isGroup = chatId.endsWith('@g.us');
  // Aadarsha answered this chat himself (text, voice note, sticker...): the auto-reply stands down.
  if (m.key.fromMe && !isGroup) ownerReplied(m.key);
  if (!live) return; // offline backlog: only used to cancel timers, never answered

  const { text, ctx } = textOf(m.message);
  const name = (m.key.fromMe ? 'आदर्श' : m.pushName) || 'साथी';
  if (text.trim()) pushHistory(chatId, name, text);

  // Draft commands, only in Aadarsha's own "Message yourself" chat.
  if (m.key.fromMe && isMe(chatId) && text.trim().startsWith('!')) {
    const out = await draftCommand(text);
    if (out) return reply(chatId, out, m);
  }

  // Tagged contacts: keep the conversation (both sides) in FalkorDB.
  const contact = !isGroup && !isMe(chatId) ? await taggedContact(m) : null;
  if (contact && text.trim() && !text.trim().startsWith('!')) {
    await storeMessage(contact, { fromMe: m.key.fromMe, name: m.key.fromMe ? 'Aadarsha' : m.pushName, text });
  }

  // This is the owner's own account: their typed messages arrive as fromMe. Only commands
  // from them count, so the bot doesn't answer everything Aadarsha types.
  if (m.key.fromMe && !text.trim().startsWith('!')) return;

  // 1. Commands and running games work everywhere, instantly.
  const gameReply = text.trim() ? handleGame(chatId, text, name) : null;
  if (gameReply) {
    pushHistory(chatId, 'बोट', gameReply);
    await reply(chatId, gameReply, m);
    return logged('command', m, text, gameReply);
  }
  if (m.key.fromMe) return;

  // 2. One-to-one chats. Tagged contacts writing text get an answer from memory (which falls
  // back to the away line when the message isn't about their projects); everyone else gets the
  // away line, unless Aadarsha replies first.
  if (!isGroup) {
    if (contact && text.trim() && llmEnabled()) return scheduleMemoryReply(m, chatId, contact);
    return settings().dmAway ? startAwayTimer(m, chatId, text) : undefined;
  }

  // 3. Groups: answer only when called.
  if (!text.trim() || !settings().groupReplies) return;
  const lower = text.toLowerCase();
  const mentionedAadarsha = triggers().some((w) => lower.includes(w));
  const mentionedBot = (ctx?.mentionedJid || []).some(isMe);
  const repliedToBot = ctx?.participant && isMe(ctx.participant) && ctx.stanzaId && sent.has(ctx.stanzaId);
  if (!(mentionedAadarsha || mentionedBot || repliedToBot)) return;

  const now = Date.now();
  if (now - (lastReplyAt.get(chatId) || 0) < settings().groupCooldownSec * 1000) return;
  lastReplyAt.set(chatId, now);

  const generated = await funnyReply({ history: history.get(chatId) || [] });
  const out = generated || randomMentionLine();
  pushHistory(chatId, 'बोट', out);
  await reply(chatId, out, m);
  return logged('group', m, text, out);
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

// ---------------------------------------------------------------- dashboard

const server = startWeb({
  port: PORT,
  publicHost: PUBLIC_HOST,
  state,
  onPair: async (phone) => {
    if (phone.length < 8 || state.status === 'connected' || !sock) return;
    state.pairingCode = await sock.requestPairingCode(phone).catch((e) => {
      state.lastError = e?.message;
      return null;
    });
  },
  // logout() makes WhatsApp close with loggedOut -> session wiped -> fresh QR.
  onUnlink: async () => {
    if (sock && state.status === 'connected') await sock.logout().catch(() => {});
  },
  onDraft: (id, action, text) => (action === 'skip' ? skipDraft(id) : sendDraft(id, text)),
});
console.log(`gemini ${llmEnabled() ? 'on' : 'off'}, memory ${memoryConfigured() ? 'on' : 'off'}`);
start().catch((err) => {
  console.error('startup failed', err);
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); sock?.end?.(); process.exit(0); });
