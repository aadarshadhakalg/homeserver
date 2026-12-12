// FalkorDB memory for project-aware replies.
//
// Graph BOT_GRAPH ("aadarshabot", read-write) holds what the dashboard sets up and what the bot
// saw:
//   (:Contact {id, phone, name, mode: 'draft'|'auto', notes})-[:WORKS_ON]->(:Project {name, aliases, notes})
//   (:Message {at, fromMe, text})-[:WITH]->(:Contact)      only for tagged contacts
// Graph MEMORY_GRAPH ("memory", read-only, GRAPH.RO_QUERY) is Aadarsha's own knowledge graph:
//   (:Fact {text, kind, status})-[:ABOUT]->(:Project {name}). A bot project's `aliases` name the
//   memory-graph projects to read (e.g. Beema365 -> beemasamiti, beema-api).
//
// Every call fails soft: with FalkorDB down the bot falls back to its plain away replies.
import { FalkorDB } from 'falkordb';

const BOT_GRAPH = process.env.BOT_GRAPH || 'aadarshabot';
const MEMORY_GRAPH = process.env.MEMORY_GRAPH || 'memory';
const MAX_MESSAGES_PER_CONTACT = 400;

let db = null;
let connecting = null;
export const memoryStatus = { ok: false, error: null };

export const memoryConfigured = () => Boolean(process.env.FALKORDB_HOST);

async function client() {
  if (db) return db;
  if (!memoryConfigured()) throw new Error('FALKORDB_HOST not set');
  connecting ??= FalkorDB.connect({
    socket: {
      host: process.env.FALKORDB_HOST,
      port: Number(process.env.FALKORDB_PORT_NUMBER || 6379),
      connectTimeout: 5000,
      reconnectStrategy: (retries) => Math.min(retries * 500, 10_000),
    },
    password: process.env.FALKORDB_PASSWORD || undefined,
    disableClientInfo: true,
  })
    .then((c) => {
      c.on('error', (err) => {
        memoryStatus.ok = false;
        memoryStatus.error = err?.message || String(err);
      });
      db = c;
      return c;
    })
    .finally(() => {
      connecting = null;
    });
  return connecting;
}

async function run(graph, query, params = {}, { readOnly = false } = {}) {
  try {
    const g = (await client()).selectGraph(graph);
    const res = await (readOnly ? g.roQuery(query, { params, TIMEOUT: 5000 }) : g.query(query, { params, TIMEOUT: 5000 }));
    memoryStatus.ok = true;
    memoryStatus.error = null;
    return res.data || [];
  } catch (err) {
    memoryStatus.ok = false;
    memoryStatus.error = `${new Date().toISOString()} ${(err?.message || String(err)).slice(0, 200)}`;
    console.error('falkordb query failed', memoryStatus.error);
    return null;
  }
}

const bot = (q, p) => run(BOT_GRAPH, q, p);

// ---------------------------------------------------------------- contacts and projects

export const phoneDigits = (s) => String(s || '').replace(/\D/g, '');
const nameKey = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

// A contact is found by phone when we have one (reliable), else by WhatsApp name (anyone can set
// any name, so name-only matches never auto-send: see matchContact's `byName`).
const contactId = ({ phone, name }) => (phoneDigits(phone) ? `p:${phoneDigits(phone)}` : `n:${nameKey(name)}`);

let cache = { at: 0, contacts: [] };
const invalidate = () => {
  cache.at = 0;
};

export async function listContacts() {
  if (Date.now() - cache.at < 60_000) return cache.contacts;
  const rows = await bot(
    `MATCH (c:Contact) OPTIONAL MATCH (c)-[:WORKS_ON]->(p:Project)
     RETURN c.id AS id, c.phone AS phone, c.name AS name, c.mode AS mode, c.notes AS notes, coalesce(c.locationOk, false) AS locationOk, collect(p.name) AS projects
     ORDER BY c.name`,
  );
  if (!rows) return cache.contacts; // keep the last good list while FalkorDB is away
  cache = { at: Date.now(), contacts: rows.map((r) => ({ ...r, mode: r.mode === 'auto' ? 'auto' : 'draft' })) };
  return cache.contacts;
}

export async function listProjects() {
  return (
    (await bot(
      `MATCH (p:Project) OPTIONAL MATCH (c:Contact)-[:WORKS_ON]->(p)
       RETURN p.name AS name, p.aliases AS aliases, p.notes AS notes, count(c) AS contacts ORDER BY p.name`,
    )) || []
  );
}

export async function saveProject({ name, aliases, notes }) {
  name = String(name || '').trim().slice(0, 80);
  if (!name) return 'Project name is required.';
  const ok = await bot(
    `MERGE (p:Project {name: $name}) SET p.aliases = $aliases, p.notes = $notes RETURN p.name`,
    { name, aliases: list(aliases).map((a) => a.toLowerCase()).join(', '), notes: String(notes || '').slice(0, 8000) },
  );
  invalidate();
  return ok ? null : 'Could not reach FalkorDB.';
}

export async function deleteProject(name) {
  await bot('MATCH (p:Project {name: $name}) DETACH DELETE p', { name });
  invalidate();
}

// locationOk: may this contact be told where Aadarsha is. Left out (undefined) = keep as it was.
export async function saveContact({ phone, name, projects, mode, notes, locationOk }) {
  const c = { phone: phoneDigits(phone), name: String(name || '').trim().slice(0, 80) };
  if (!c.phone && !c.name) return 'Give a phone number or a WhatsApp name.';
  if (c.phone && c.phone.length < 8) return 'Phone: country code + number, e.g. 9779812345678.';
  const id = contactId(c);
  const ok = await bot(
    `MERGE (c:Contact {id: $id})
     SET c.phone = $phone, c.name = $name, c.mode = $mode, c.notes = $notes,
         c.locationOk = CASE WHEN $locationOk IS NULL THEN coalesce(c.locationOk, false) ELSE $locationOk END
     WITH c
     OPTIONAL MATCH (c)-[old:WORKS_ON]->(:Project) DELETE old
     WITH DISTINCT c
     UNWIND $projects AS pname
     MERGE (p:Project {name: pname})
     MERGE (c)-[:WORKS_ON]->(p)
     RETURN count(p)`,
    {
      id, ...c, mode: mode === 'auto' ? 'auto' : 'draft', notes: String(notes || '').slice(0, 4000), projects: list(projects),
      locationOk: locationOk === undefined || locationOk === null ? null : locationOk === true || locationOk === 'on' || locationOk === 'true',
    },
  );
  invalidate();
  return ok ? null : 'Could not reach FalkorDB.';
}

// Removes the contact and every message stored with them.
export async function deleteContact(id) {
  await bot('MATCH (c:Contact {id: $id}) OPTIONAL MATCH (m:Message)-[:WITH]->(c) DETACH DELETE m, c', { id });
  invalidate();
}

// phones: digits of the chat's phone number(s); pushName: the sender's WhatsApp name.
export async function matchContact(phones, pushName) {
  const contacts = await listContacts();
  const byPhone = contacts.find((c) => c.phone && phones.some((p) => p === c.phone || p.endsWith(c.phone) || c.phone.endsWith(p)));
  if (byPhone) return { ...byPhone, byName: false };
  const n = nameKey(pushName);
  const byName = n && contacts.find((c) => !c.phone && nameKey(c.name) === n);
  return byName ? { ...byName, byName: true } : null;
}

// ---------------------------------------------------------------- conversation log

export async function storeMessage(contact, { fromMe, text, name }) {
  if (!text?.trim()) return;
  await bot(
    `MATCH (c:Contact {id: $id})
     CREATE (:Message {at: $at, fromMe: $fromMe, name: $name, text: $text})-[:WITH]->(c)`,
    { id: contact.id, at: Date.now(), fromMe: Boolean(fromMe), name: String(name || '').slice(0, 80), text: text.slice(0, 2000) },
  );
  // Trim now and then rather than on every message.
  if (Math.random() < 0.05) {
    await bot(
      `MATCH (m:Message)-[:WITH]->(:Contact {id: $id}) WITH m ORDER BY m.at DESC SKIP ${MAX_MESSAGES_PER_CONTACT} DETACH DELETE m`,
      { id: contact.id },
    );
  }
}

// Oldest first, like the in-memory chat history.
export async function recentMessages(contactId, limit = 30) {
  const rows = await bot(
    `MATCH (m:Message)-[:WITH]->(:Contact {id: $id}) RETURN m.at AS at, m.fromMe AS fromMe, m.name AS name, m.text AS text
     ORDER BY m.at DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 30))}`,
    { id: contactId },
  );
  return (rows || []).reverse();
}

export async function messageCounts() {
  const rows = await bot('MATCH (m:Message)-[:WITH]->(c:Contact) RETURN c.id AS id, count(m) AS n');
  return Object.fromEntries((rows || []).map((r) => [r.id, r.n]));
}

// ---------------------------------------------------------------- what to tell the model

// Words of 3+ letters (any script), for a cheap relevance score.
const words = (s) => new Set((String(s).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []));

function rank(facts, query, keep) {
  const q = words(query);
  return facts
    .map((f, i) => {
      let score = 0;
      for (const w of words(f.text)) if (q.has(w)) score++;
      return { f, score, i };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, keep)
    .map((x) => x.f);
}

// Everything known about the contact's projects, ranked against the incoming text.
// 'gotcha' facts are debugging notes about code and servers: never useful to a contact, so
// they are left out of what the model sees.
export async function projectContext(contact, incoming) {
  const projects =
    (await bot(
      `MATCH (:Contact {id: $id})-[:WORKS_ON]->(p:Project) RETURN p.name AS name, p.aliases AS aliases, p.notes AS notes`,
      { id: contact.id },
    )) || [];
  const aliases = [...new Set(projects.flatMap((p) => [p.name.toLowerCase(), ...list(p.aliases)]))];
  let facts = [];
  if (aliases.length) {
    const rows = await run(
      MEMORY_GRAPH,
      `MATCH (f:Fact {status: 'active'})-[:ABOUT]->(p:Project)
       WHERE p.name IN $aliases AND f.kind <> 'gotcha'
       RETURN DISTINCT f.text AS text, f.kind AS kind, f.updated_at AS updated
       ORDER BY updated DESC LIMIT 60`,
      { aliases },
      { readOnly: true },
    );
    facts = rank(rows || [], incoming, 12);
  }
  return { projects, facts };
}

// Projects in Aadarsha's memory graph, for the app's project picker: name, how many facts the
// bot would get (active, not gotchas), and whether a bot project already reads it. "global" is
// left out: it holds machine-wide notes, not a project anyone works on.
export async function memoryProjects() {
  const rows = await run(
    MEMORY_GRAPH,
    `MATCH (p:Project) WHERE p.name <> 'global'
     OPTIONAL MATCH (f:Fact {status: 'active'})-[:ABOUT]->(p)
     WITH p, sum(CASE WHEN f IS NOT NULL AND f.kind <> 'gotcha' THEN 1 ELSE 0 END) AS facts, count(f) AS total
     RETURN p.name AS name, facts, total ORDER BY facts DESC, name`,
    {},
    { readOnly: true },
  );
  return rows || [];
}

// ---------------------------------------------------------------- facts from the phone app
// Aadarsha confirms a fact in the app (typed or spoken, tidied by the on-device LLM) and it is
// written to his memory graph with the same schema Claude uses:
//   (:Fact {key, kind, text, source, status, created_at, updated_at})-[:ABOUT]->(:Project {name})
// key is "<project>/<slug>"; source is 'user' because he said it. This is the only write the bot
// makes to the memory graph, and only from the signed-in app.
export const FACT_KINDS = ['decision', 'gotcha', 'preference', 'reference'];

export const projectSlug = (s) =>
  String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);

// clientId: set by the phone for facts queued offline, so a retry after a lost response saves once.
// createdAt: when it was recorded on the phone (ms); used if it's within the last 60 days.
export async function saveFact({ project, text, kind, clientId, createdAt }) {
  const name = projectSlug(project);
  const body = String(text || '').trim();
  if (!name) return { error: 'Pick a project.' };
  if (name === 'global') return { error: '"global" is for machine-wide notes; pick a project.' };
  if (body.length < 5) return { error: 'The fact is too short.' };
  if (body.length > 1500) return { error: 'Keep a fact under 1500 characters.' };
  const k = FACT_KINDS.includes(kind) ? kind : 'reference';
  const words = projectSlug(body.split(/\s+/).slice(0, 6).join(' ')).slice(0, 40) || 'note';
  const cid = /^[a-z0-9]{6,32}$/.test(String(clientId || '')) ? String(clientId) : null;
  const now = Date.now();
  const at = Number(createdAt);
  const created = Number.isFinite(at) && at <= now && at > now - 60 * 864e5 ? Math.floor(at) : now;
  const key = `${name}/${words}-${cid || now.toString(36)}`;
  // A clientId is looked up first: if that fact exists already (an earlier try got through), return it.
  if (cid) {
    const seen = await run(MEMORY_GRAPH, `MATCH (f:Fact) WHERE f.key ENDS WITH $suffix RETURN f.key AS key LIMIT 1`, { suffix: `-${cid}` }, { readOnly: true });
    if (seen?.length) return { key: seen[0].key, project: seen[0].key.split('/')[0], duplicate: true };
  }
  const rows = await run(
    MEMORY_GRAPH,
    `MERGE (p:Project {name: $project})
     MERGE (f:Fact {key: $key})
     ON CREATE SET f.kind = $kind, f.text = $text, f.source = 'user', f.status = 'active', f.created_at = $created, f.updated_at = timestamp()
     MERGE (f)-[:ABOUT]->(p)
     RETURN f.key AS key`,
    { project: name, key, kind: k, text: body, created },
  );
  return rows?.length ? { key: rows[0].key, project: name } : { error: 'Could not reach FalkorDB.', retry: true };
}
