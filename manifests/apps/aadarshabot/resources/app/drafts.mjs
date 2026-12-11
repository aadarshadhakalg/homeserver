// Replies the bot wrote from memory for "draft" contacts, waiting for Aadarsha to send, edit or
// skip them (from his "Message yourself" chat or the dashboard). Kept on the session volume next
// to settings.json so a restart doesn't lose them.
import fs from 'node:fs';
import path from 'node:path';

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || './data/settings.json'), 'drafts.json');
const MAX = 50;

let store = { next: 1, list: [] };
try {
  const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (Array.isArray(saved?.list)) store = saved;
} catch {}

function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(store), { mode: 0o600 }); // holds chat text
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    console.error('drafts write failed', err?.message || err);
  }
}

// draft: { chatId, contactId, contactName, incoming, text }
export function addDraft(draft) {
  // Numbers stay short (1-99) so "!send 7" is easy to type; old ones are long gone by the wrap.
  const id = store.next;
  store.next = id >= 99 ? 1 : id + 1;
  store.list = store.list.filter((d) => d.id !== id);
  store.list.unshift({ id, at: Date.now(), status: 'pending', ...draft });
  if (store.list.length > MAX) store.list.length = MAX;
  persist();
  return id;
}

export const getDraft = (id) => store.list.find((d) => d.id === Number(id));
export const pendingDrafts = () => store.list.filter((d) => d.status === 'pending');
export const recentDrafts = () => store.list;

export function closeDraft(id, status, sentText) {
  const d = getDraft(id);
  if (!d) return null;
  d.status = status; // 'sent' | 'skipped'
  d.closedAt = Date.now();
  if (sentText !== undefined) d.sentText = sentText;
  persist();
  return d;
}
