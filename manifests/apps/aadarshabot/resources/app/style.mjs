// Learning how Aadarsha texts. Every message he types himself (1:1 chats and groups) is kept with
// the few lines before it, as one example of "this was said, this is how he answered". Drafts he
// sends, edits or skips are kept too: an edit is the strongest signal of all.
//
// The examples do two jobs:
//  1. Now: replies the bot writes as him get his closest real replies as examples, plus a short
//     style summary Gemini rebuilds from them once a day.
//  2. Later: the same file is the training set for a small model of his own (see exportPath()).
//
// Stored as JSON lines on the session volume (style/pairs.jsonl), capped at MAX_BYTES. Chat ids
// are stored only as salted hashes, so the file alone doesn't list phone numbers; display names
// and message text are kept because the style depends on them (he answers "bhai" differently
// from a client).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.join(path.dirname(process.env.SETTINGS_FILE || './data/settings.json'), 'style');
const PAIRS = path.join(DIR, 'pairs.jsonl');
const PROFILE = path.join(DIR, 'profile.json');
const SALT_FILE = path.join(DIR, 'salt');
const MAX_BYTES = 200 * 1024 * 1024;
const KEEP_IN_MEMORY = 20_000;
const CONTEXT_LINES = 6;
const CONTEXT_MAX_AGE = 6 * 3600_000;

fs.mkdirSync(DIR, { recursive: true });
let salt;
try {
  salt = fs.readFileSync(SALT_FILE, 'utf8').trim();
} catch {
  salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(SALT_FILE, salt, { mode: 0o600 });
}
export const chatHash = (chatId) => crypto.createHash('sha256').update(`${salt}:${chatId}`).digest('hex').slice(0, 16);

// ---------------------------------------------------------------- what was said before

// chat hash -> [{ r: 'them' | 'me' | 'bot', n, t, at }], newest last
const recent = new Map();

/** Every live message, so a reply can be stored with what it answered. role: them | me | bot. */
export function noteLine(chatId, role, name, text) {
  const h = chatHash(chatId);
  const lines = recent.get(h) || [];
  lines.push({ r: role, n: role === 'them' ? String(name || '').slice(0, 40) : undefined, t: String(text).slice(0, 500), at: Date.now() });
  while (lines.length > CONTEXT_LINES + 2) lines.shift();
  recent.set(h, lines);
  if (recent.size > 5000) recent.delete(recent.keys().next().value);
}

function contextFor(h) {
  const cutoff = Date.now() - CONTEXT_MAX_AGE;
  return (recent.get(h) || []).filter((l) => l.at >= cutoff).slice(-CONTEXT_LINES).map(({ r, n, t }) => (n ? { r, n, t } : { r, t }));
}

// ---------------------------------------------------------------- the dataset

let pairs = []; // newest last, at most KEEP_IN_MEMORY
let bytes = 0;
let counts = {};
try {
  const raw = fs.readFileSync(PAIRS, 'utf8');
  bytes = Buffer.byteLength(raw);
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const p = JSON.parse(line);
      counts[p.src] = (counts[p.src] || 0) + 1;
      pairs.push(p);
    } catch {}
  }
  pairs = pairs.slice(-KEEP_IN_MEMORY);
} catch {}

function append(rec) {
  if (bytes >= MAX_BYTES) return false;
  const line = `${JSON.stringify(rec)}\n`;
  try {
    fs.appendFileSync(PAIRS, line, { mode: 0o600 });
  } catch (err) {
    console.error('style: could not save', err?.message || err);
    return false;
  }
  bytes += Buffer.byteLength(line);
  counts[rec.src] = (counts[rec.src] || 0) + 1;
  pairs.push(rec);
  if (pairs.length > KEEP_IN_MEMORY) pairs.shift();
  return true;
}

/**
 * Aadarsha typed this himself. Stored with the lines before it, then added to the context, so
 * a burst of his messages each see the previous ones.
 */
export function recordOwnerReply({ chatId, group, chatName, text }) {
  const t = String(text || '').trim();
  if (!t || t.startsWith('!')) return;
  const h = chatHash(chatId);
  const ctx = contextFor(h);
  append({ v: 1, at: Date.now(), chat: h, group: Boolean(group), with: String(chatName || '').slice(0, 60), ctx, reply: t.slice(0, 1500), src: 'me' });
  noteLine(chatId, 'me', '', t);
}

/**
 * What happened to a reply the bot proposed. outcome: sent (as written), edited (he rewrote it:
 * `text` is his version, `bot` the rejected one), skipped (rejected), auto (sent as him without
 * review). Only "edited" is his own writing; the rest teach what he accepts or refuses.
 */
export function recordBotOutcome({ chatId, chatName, incoming, bot, text, outcome }) {
  const h = chatHash(chatId);
  const ctx = contextFor(h);
  if (!ctx.length && incoming) ctx.push({ r: 'them', t: String(incoming).slice(0, 500) });
  const src = { sent: 'draft-sent', edited: 'draft-edited', skipped: 'draft-skipped', auto: 'bot-auto' }[outcome];
  if (!src) return;
  append({
    v: 1, at: Date.now(), chat: h, group: false, with: String(chatName || '').slice(0, 60), ctx,
    reply: String(outcome === 'skipped' ? '' : text || bot || '').slice(0, 1500), bot: String(bot || '').slice(0, 1500), src,
  });
  if (outcome !== 'skipped') noteLine(chatId, outcome === 'auto' ? 'bot' : 'me', '', text || bot);
}

// ---------------------------------------------------------------- examples for a prompt

const words = (s) => new Set(String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
const ownWriting = (p) => p.src === 'me' || p.src === 'draft-edited';
const lastThem = (p) => [...p.ctx].reverse().find((l) => l.r === 'them')?.t || '';

/**
 * Up to k of his real replies to show the model: the latest ones in this chat first (how he talks
 * to this person), then the ones whose incoming message is most like this one.
 */
export function examplesFor(chatId, incoming, k = 8) {
  const h = chatHash(chatId);
  const mine = pairs.filter((p) => ownWriting(p) && p.ctx.length);
  const sameChat = mine.filter((p) => p.chat === h).slice(-Math.ceil(k / 2));
  const want = words(incoming);
  const taken = new Set(sameChat);
  const similar = mine
    .filter((p) => !taken.has(p))
    .map((p) => {
      const w = words(lastThem(p));
      let overlap = 0;
      for (const x of want) if (w.has(x)) overlap++;
      const score = want.size && w.size ? overlap / (want.size + w.size - overlap) : 0;
      return { p, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.p.at - a.p.at)
    .slice(0, k - sameChat.length)
    .map((x) => x.p);
  // Not enough look-alikes yet: pad with his most recent short replies, which still carry his voice.
  const need = k - sameChat.length - similar.length;
  const pad = need > 0 ? mine.filter((p) => !taken.has(p) && !similar.includes(p) && p.reply.length <= 80).slice(-need) : [];
  return [...similar, ...pad, ...sameChat].slice(0, k);
}

/** The examples as prompt text. */
export function examplesText(examples) {
  return examples
    .map((p) => {
      const lines = p.ctx.slice(-3).map((l) => `${l.r === 'them' ? l.n || 'them' : l.r === 'me' ? 'Aadarsha' : 'bot'}: ${l.t}`);
      return `${p.group ? '(group) ' : ''}${lines.join('\n')}\nAadarsha: ${p.reply}`;
    })
    .join('\n---\n');
}

// ---------------------------------------------------------------- style summary

let profile = { text: '', at: 0, basedOn: 0 };
try {
  profile = { ...profile, ...JSON.parse(fs.readFileSync(PROFILE, 'utf8')) };
} catch {}
export const styleProfile = () => profile;

/** Recent replies to summarise, most recent first, short context only. */
export function profileSamples(n = 150) {
  return pairs.filter(ownWriting).slice(-n).reverse();
}

export function saveProfile(text, basedOn) {
  profile = { text: String(text || '').trim().slice(0, 3000), at: Date.now(), basedOn };
  fs.writeFileSync(PROFILE, JSON.stringify(profile), { mode: 0o600 });
  return profile;
}

/** Whether the summary is worth rebuilding: none yet, or a day old with 30+ new replies. */
export function profileStale() {
  const mine = (counts.me || 0) + (counts['draft-edited'] || 0);
  if (mine < 20) return false;
  if (!profile.text) return true;
  return Date.now() - profile.at > 24 * 3600_000 && mine - profile.basedOn >= 30;
}

// ---------------------------------------------------------------- stats and export

export function styleStats() {
  return {
    replies: (counts.me || 0) + (counts['draft-edited'] || 0),
    bySource: { ...counts },
    bytes,
    full: bytes >= MAX_BYTES,
    profileAt: profile.at,
  };
}

export const exportPath = () => PAIRS;

/** Aadarsha's recent replies in these chats, with the lines before them: for learning a profile. */
export function pairsForChats(chatIds, n = 40) {
  const hs = new Set(chatIds.map(chatHash));
  return pairs.filter((p) => hs.has(p.chat) && (p.src === 'me' || p.src === 'draft-edited')).slice(-n);
}
