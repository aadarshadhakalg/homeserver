// The last auto-replies the bot sent, shown on the dashboard. Kept next to settings.json on
// the session volume so the list survives the restart every code push causes.
import fs from 'node:fs';
import path from 'node:path';

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || './data/settings.json'), 'replies.json');
const MAX = 100;
// Per-day counts (Kathmandu days), kept for 60 days, for the dashboard's activity chart.
const DAILY_FILE = path.join(path.dirname(FILE), 'replies-daily.json');
const DAILY_DAYS = 60;
// YYYY-MM-DD in Kathmandu, built from parts: 'en-CA' formatting isn't ISO on every ICU build.
const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kathmandu', year: 'numeric', month: '2-digit', day: '2-digit' });
export const dayKey = (ms) => {
  const p = Object.fromEntries(DAY.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
let daily = {}; // day -> { total, kinds: { kind: n } }
try {
  daily = JSON.parse(fs.readFileSync(DAILY_FILE, 'utf8')) || {};
} catch {}

let list = [];
try {
  list = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (!Array.isArray(list)) list = [];
} catch {}

// entry: { kind: 'personal' | 'group' | 'command', chat, from, incoming, reply }
export function logReply(entry) {
  list.unshift({ at: Date.now(), ...entry, incoming: (entry.incoming || '').slice(0, 300), reply: (entry.reply || '').slice(0, 1000) });
  if (list.length > MAX) list.length = MAX;
  const d = (daily[dayKey(Date.now())] ||= { total: 0, kinds: {} });
  d.total++;
  d.kinds[entry.kind] = (d.kinds[entry.kind] || 0) + 1;
  for (const k of Object.keys(daily).sort().slice(0, -DAILY_DAYS)) delete daily[k];
  try {
    fs.writeFileSync(`${DAILY_FILE}.tmp`, JSON.stringify(daily), { mode: 0o600 });
    fs.renameSync(`${DAILY_FILE}.tmp`, DAILY_FILE);
  } catch {}
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(list), { mode: 0o600 }); // holds chat text
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    console.error('reply log write failed', err?.message || err);
  }
}

export const recentReplies = () => list;

/** The last n days, oldest first: [{ day, total, kinds }]. Days with nothing sent count 0. */
export function dailyReplies(n = 14) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = dayKey(Date.now() - i * 86_400_000);
    out.push({ day, total: daily[day]?.total || 0, kinds: daily[day]?.kinds || {} });
  }
  return out;
}

/** The first day counted, so the chart can say it starts there. */
export const countingSince = () => Object.keys(daily).sort()[0] || null;
