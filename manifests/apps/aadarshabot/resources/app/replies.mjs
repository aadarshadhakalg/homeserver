// The last auto-replies the bot sent, shown on the dashboard. Kept next to settings.json on
// the session volume so the list survives the restart every code push causes.
import fs from 'node:fs';
import path from 'node:path';

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || './data/settings.json'), 'replies.json');
const MAX = 100;

let list = [];
try {
  list = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (!Array.isArray(list)) list = [];
} catch {}

// entry: { kind: 'personal' | 'group' | 'command', chat, from, incoming, reply }
export function logReply(entry) {
  list.unshift({ at: Date.now(), ...entry, incoming: (entry.incoming || '').slice(0, 300), reply: (entry.reply || '').slice(0, 1000) });
  if (list.length > MAX) list.length = MAX;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(list), { mode: 0o600 }); // holds chat text
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    console.error('reply log write failed', err?.message || err);
  }
}

export const recentReplies = () => list;
