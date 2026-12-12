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
import { awayMessage, funnyReply, llmEnabled, memoryReply, meReply, refreshStyleProfile } from './brain.mjs';
import { addDraft, closeDraft, getDraft, pendingDrafts } from './drafts.mjs';
import { push } from './push.mjs';
import { handleGame, randomAwayLine, randomMentionLine } from './games.mjs';
import { matchContact, memoryConfigured, projectContext, recentMessages, storeMessage } from './memory.mjs';
import { logReply } from './replies.mjs';
import { settings } from './settings.mjs';
import { asksWhere, currentLocation, whereReply } from './location.mjs';
import { examplesFor, examplesText, noteLine, recordBotOutcome, recordOwnerReply, styleProfile } from './style.mjs';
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

// role: how the line counts in the style context: 'bot' (its own voice) or 'me' (written as Aadarsha).
async function reply(chatId, text, quoted, role = 'bot') {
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
    if (!isMe(chatId)) noteLine(chatId, role, '', text);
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
    convoUntil.delete(k); // he's talking himself now
    for (const map of [away, memoryJobs, whereJobs]) {
      const st = map.get(k);
      if (!st) continue;
      clearTimeout(st.timer);
      st.cancelled = true;
      for (const kk of st.keys) map.delete(kk);
    }
  }
}

// Once the bot has answered someone (as Aadarsha, or with his location), it stays in the
// conversation: follow-ups for the next CONVO_MS are answered at once, without the cooldown.
// His own reply in the chat ends it.
const CONVO_MS = 15 * 60_000;
const convoUntil = new Map(); // chat key -> ms
const inConvo = (keys) => keys.some((k) => (convoUntil.get(k) || 0) > Date.now());
const openConvo = (keys) => keys.forEach((k) => convoUntil.set(k, Date.now() + CONVO_MS));

function startAwayTimer(m, chatId, text) {
  const keys = chatKeys(m.key);
  const s = settings();
  const asMe = s.meReplies && llmEnabled();
  const followUp = asMe && inConvo(keys);
  const existing = keys.map((k) => away.get(k)).find(Boolean);
  if (existing?.timer && !followUp) return;
  if (existing && !followUp && Date.now() - existing.sentAt < s.awayCooldownMin * 60_000) return;
  if (existing?.timer) {
    // A newer message in the same conversation replaces the pending answer.
    clearTimeout(existing.timer);
    existing.cancelled = true;
  }
  const st = { keys, sentAt: existing?.sentAt || 0, timer: null };
  st.timer = setTimeout(async () => {
    st.timer = null;
    // Who this is (relationship, "timi" or "tapai", tone), if Aadarsha saved them or their group.
    const contact = memoryConfigured() ? await matchContact(await phonesFor(m.key), m.pushName).catch(() => null) : null;
    // First choice: answer the way Aadarsha would, if it's something simple ("bhai", "k cha").
    // "Where are you?" is only ever answered from his real location (maybeWhere), never made up.
    if (asMe && text && !asksWhere(text)) {
      const me = await meReply({ history: (history.get(chatId) || []).slice(-8), style: styleFor(chatId, text), contact });
      if (st.cancelled) return; // he answered while the model was thinking
      if (me?.safe && (await reply(chatId, me.reply, undefined, 'me'))) {
        st.sentAt = Date.now();
        openConvo(keys);
        pushHistory(chatId, 'आदर्श', me.reply);
        recordBotOutcome({ chatId, chatName: m.pushName, incoming: text, bot: me.reply, outcome: 'auto' });
        return logged('me', m, text, me.reply);
      }
      // Something only he can decide ("chautari for tea?"): from people he saved, send it to
      // him as a draft with a suggested answer instead of staying silent.
      if (me && !me.safe && contact && !contact.byName) {
        const label = contactLabel(contact);
        const options = [...new Set([me.suggest, ...(me.options || [])].filter(Boolean))].slice(0, 4);
        const context = (history.get(chatId) || []).slice(-8).map((h) => ({ me: h.name === 'आदर्श' || h.name === 'बोट', text: String(h.text).slice(0, 300) }));
        const id = addDraft({
          chatId, contactId: contact.id, contactName: label, projects: '', incoming: text.slice(0, 600), text: me.suggest || '',
          decision: true, options, context, who: contact.name || label, relation: contact.relation || '', ring: Boolean(contact.ring),
        });
        // Ring the phone app (full screen for Family and people marked "ring me").
        push({ type: 'decision', id, who: contact.name || label, relation: contact.relation || '', text: text.slice(0, 300), ring: contact.ring ? '1' : '0' })
          .catch(() => {});
        await reply(
          selfChat(),
          `💬 *${label}* needs you${contact.relation ? ` (${contact.relation})` : ''}:\n${text.slice(0, 600)}\n\n` +
            (me.suggest ? `Suggested reply:\n${me.suggest}\n\n!send ${id} · !edit ${id} <your text> · !skip ${id}` : `!edit ${id} <your reply> · !skip ${id}`),
        );
        return;
      }
    }
    if (!settings().dmAway) return; // nothing sent, so no cooldown either
    if (followUp && Date.now() - st.sentAt < s.awayCooldownMin * 60_000) return; // no away-line spam in a conversation
    st.sentAt = Date.now();
    const out = (await awayMessage({ history: history.get(chatId) || [], contact })) || randomAwayLine();
    pushHistory(chatId, 'बोट', out);
    await reply(chatId, out);
    await logged('personal', m, text || '(voice/photo/sticker)', out);
  }, (followUp ? 0 : asMe ? s.meAfterSec : s.awayAfterSec) * 1000);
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

// Chats often arrive under a hidden LID with no phone number alongside (2026-12-12: Aashish's
// "kaha ho" came as 161839…@lid, so Family's numbers didn't match). Baileys keeps the LID ->
// number mapping in the session store; ask it when the message itself carries no number.
const lidPhones = new Map();
async function phonesFor(key) {
  const direct = phonesOf(key);
  if (direct.length) return direct;
  const lids = [key.remoteJid, key.remoteJidAlt, key.participant].filter((j) => j?.endsWith('@lid'));
  const out = [];
  for (const lid of lids) {
    if (!lidPhones.has(lid)) {
      const pn = await Promise.resolve(sock?.signalRepository?.lidMapping?.getPNForLID?.(lid)).catch(() => null);
      if (pn) lidPhones.set(lid, pn.split('@')[0].split(':')[0]);
    }
    if (lidPhones.has(lid)) out.push(lidPhones.get(lid));
  }
  return out;
}

async function taggedContact(m) {
  if (!memoryConfigured() || !settings().memoryReplies) return null;
  const keys = chatKeys(m.key);
  const found = await matchContact(await phonesFor(m.key), m.key.fromMe ? '' : m.pushName);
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
  const out = await memoryReply({ contact, projects, facts, messages, style: styleFor(chatId, incoming) });
  if (job.cancelled) return; // Aadarsha answered while the model was thinking
  if (!out?.relevant) {
    done();
    return personalReplyOn() ? startAwayTimer(m, chatId, incoming) : undefined;
  }

  // Auto-send only to contacts matched by phone number (a WhatsApp name can be faked), and
  // only when the model found the answer in memory; anything else becomes a draft.
  if (contact.mode === 'auto' && !contact.byName && out.confident) {
    job.timer = setTimeout(async () => {
      job.timer = null;
      done();
      if (job.cancelled) return;
      if (await reply(chatId, out.reply, undefined, 'me')) {
        pushHistory(chatId, 'आदर्श', out.reply);
        recordBotOutcome({ chatId, chatName: contact.name, incoming, bot: out.reply, outcome: 'auto' });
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
  if (!(await reply(d.chatId, body, undefined, 'me'))) return `Could not send #${id}: WhatsApp is ${state.status}.`;
  closeDraft(id, 'sent', body);
  const edited = text != null && body !== String(d.text).trim();
  recordBotOutcome({ chatId: d.chatId, chatName: d.contactName, incoming: d.incoming, bot: d.text, text: body, outcome: edited ? 'edited' : 'sent' });
  pushHistory(d.chatId, 'आदर्श', body);
  await storeMessage({ id: d.contactId }, { fromMe: true, name: 'Aadarsha', text: body });
  logReply({ kind: 'memory', chat: d.contactName, from: 'you', incoming: d.incoming, reply: body });
  return `✅ Sent #${id} to ${d.contactName}.`;
}

export function skipDraft(id) {
  const d = getDraft(id);
  if (!d || d.status !== 'pending') return `Draft #${id} is not waiting to be sent.`;
  closeDraft(id, 'skipped');
  recordBotOutcome({ chatId: d.chatId, chatName: d.contactName, incoming: d.incoming, bot: d.text, outcome: 'skipped' });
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

// ---------------------------------------------------------------- "kaha xau?"
// A contact Aadarsha allowed (matched by phone number, never by name) asks where he is: after a
// short wait, unless he answers first, the bot replies with the place his phone last reported.
const whereJobs = new Map(); // chat key -> { keys, timer, cancelled }

async function maybeWhere(m, chatId, text) {
  const s = settings();
  if (!s.locationReplies || !memoryConfigured() || !asksWhere(text)) return false;
  const loc = currentLocation(s.locationMaxAgeMin);
  if (!loc) return false;
  const c = await matchContact(await phonesFor(m.key), '');
  if (!c?.locationOk || c.byName) return false;
  const keys = chatKeys(m.key);
  if (keys.some((k) => whereJobs.has(k))) return true; // already answering this chat
  const job = { keys, timer: null, cancelled: false };
  job.timer = setTimeout(async () => {
    for (const k of keys) whereJobs.delete(k);
    if (job.cancelled) return;
    const fresh = currentLocation(settings().locationMaxAgeMin);
    if (!fresh) return;
    const out = whereReply(text, fresh);
    if (await reply(chatId, out, undefined, 'me')) {
      openConvo(keys); // "kina?" invites an answer: take the follow-up straight away
      pushHistory(chatId, 'आदर्श', out);
      recordBotOutcome({ chatId, chatName: c.name, incoming: text, bot: out, outcome: 'auto' });
      await logged('me', m, text, out);
    }
  }, s.locationAfterSec * 1000);
  for (const k of keys) whereJobs.set(k, job);
  return true;
}

// ---------------------------------------------------------------- learning his style
const personalReplyOn = () => settings().dmAway || (settings().meReplies && llmEnabled());

// His closest real replies plus the style summary, for prompts that write as him.
function styleFor(chatId, incoming) {
  const examples = examplesText(examplesFor(chatId, incoming, 8));
  const profile = styleProfile().text;
  return examples || profile ? { examples, profile } : null;
}

const MEDIA = { imageMessage: 'photo', audioMessage: 'voice message', stickerMessage: 'sticker', videoMessage: 'video', documentMessage: 'file', locationMessage: 'location', contactMessage: 'contact' };
const lastSender = new Map(); // personal chat -> the other person's WhatsApp name

// What they said goes into the context; what Aadarsha typed is stored with it as an example.
async function learn(m, chatId, isGroup, text) {
  if (m.key.fromMe) {
    if (!text.trim() || text.trim().startsWith('!')) return; // voice notes and commands aren't style examples
    const chatName = isGroup ? await chatLabel(m.key) : lastSender.get(chatId) || '';
    return recordOwnerReply({ chatId, group: isGroup, chatName, text });
  }
  if (!isGroup && m.pushName) lastSender.set(chatId, m.pushName);
  const kind = Object.keys(normalizeMessageContent(m.message) || {}).find((k) => MEDIA[k]);
  const line = text.trim() || (kind ? `(${MEDIA[kind]})` : '');
  if (line) noteLine(chatId, 'them', m.pushName, line);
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
  if (!isMe(chatId) && settings().styleLearning) await learn(m, chatId, isGroup, text);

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
    if (text.trim() && (await maybeWhere(m, chatId, text))) return;
    // Project questions only make sense for people with projects (not e.g. Family).
    if (contact?.projects?.length && text.trim() && llmEnabled()) return scheduleMemoryReply(m, chatId, contact);
    return personalReplyOn() ? startAwayTimer(m, chatId, text) : undefined;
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
// Once an hour: rebuild the style summary if a day has passed and he has written 30+ new replies.
setInterval(() => {
  if (settings().styleLearning && llmEnabled()) refreshStyleProfile().catch((e) => console.error('style profile failed', e?.message || e));
}, 3600_000).unref();
start().catch((err) => {
  console.error('startup failed', err);
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); sock?.end?.(); process.exit(0); });
