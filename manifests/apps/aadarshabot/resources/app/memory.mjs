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
const list = (s) => (Array.isArray(s) ? s : String(s || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
// Numbers as digits, from "977 981..., +977-984..." or an array; duplicates dropped, order kept.
const phoneList = (...xs) => [...new Set(xs.flatMap((x) => (Array.isArray(x) ? x : String(x || '').split(/[,;\n]+/))).map(phoneDigits).filter(Boolean))];
const samePhone = (a, b) => a === b || a.endsWith(b) || b.endsWith(a);

// A contact is found by phone when we have one (reliable), else by WhatsApp name (anyone can set
// any name, so name-only matches never auto-send: see matchContact's `byName`).
const contactId = ({ phone, name }) => (phoneDigits(phone) ? `p:${phoneDigits(phone)}` : `n:${nameKey(name)}`);

let cache = { at: 0, contacts: [], groups: [] };
const invalidate = () => {
  cache.at = 0;
};

// Contacts (with all their numbers and the groups they're in) and groups, cached for a minute.
async function load() {
  if (Date.now() - cache.at < 60_000) return cache;
  const [rows, groups] = await Promise.all([
    bot(
      `MATCH (c:Contact) OPTIONAL MATCH (c)-[:WORKS_ON]->(p:Project)
       WITH c, collect(DISTINCT p.name) AS projects
       OPTIONAL MATCH (c)-[:IN_GROUP]->(g:ContactGroup)
       RETURN c.id AS id, c.phone AS phone, c.phones AS phones, c.name AS name, c.mode AS mode, c.notes AS notes,
              coalesce(c.locationOk, false) AS locationOk, projects, collect(DISTINCT g.name) AS groups,
              c.relation AS relation, c.address AS address, c.register AS register, c.gender AS gender, c.tone AS tone, c.tags AS tags,
              coalesce(c.ring, false) AS ring
       ORDER BY c.name`,
    ),
    bot(
      `MATCH (g:ContactGroup) OPTIONAL MATCH (g)-[:WORKS_ON]->(p:Project)
       WITH g, collect(DISTINCT p.name) AS projects
       OPTIONAL MATCH (c:Contact)-[:IN_GROUP]->(g)
       RETURN g.name AS name, g.notes AS notes, coalesce(g.locationOk, false) AS locationOk, projects, collect(DISTINCT c.id) AS members,
              coalesce(g.phones, []) AS phones, coalesce(g.phoneNames, []) AS phoneNames,
              g.relation AS relation, g.register AS register, g.tone AS tone, coalesce(g.ring, false) AS ring
       ORDER BY g.name`,
    ),
  ]);
  if (!rows || !groups) return cache; // keep the last good lists while FalkorDB is away
  const contacts = rows.map((r) => ({
    ...r, mode: r.mode === 'auto' ? 'auto' : 'draft', phones: phoneList(r.phone, r.phones || []), notes: r.notes || '',
    relation: r.relation || '', address: r.address || '', register: r.register || '', gender: r.gender || '', tone: r.tone || '', tags: r.tags || [],
  }));
  cache = {
    at: Date.now(),
    contacts,
    groups: groups.map(({ phones, phoneNames, ...g }) => ({ ...g, notes: g.notes || '', relation: g.relation || '', register: g.register || '', tone: g.tone || '', numbers: phones.map((phone, i) => ({ phone, name: phoneNames[i] || '' })) })),
  };
  return cache;
}

export const listContacts = async () => (await load()).contacts;
export const listGroups = async () => (await load()).groups;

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
const flag = (v) => (v === undefined || v === null ? null : v === true || v === 'on' || v === 'true');

// How Aadarsha talks to someone. register is which Nepali "you" he uses with them.
export const REGISTERS = ['', 'hajur', 'tapai', 'timi', 'ta'];
export const GENDERS = ['', 'male', 'female', 'other'];
const text = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n));
const choice = (v, options) => (v === undefined || v === null ? null : options.includes(String(v).toLowerCase()) ? String(v).toLowerCase() : '');
function profileParams(p) {
  return {
    relation: text(p.relation, 60), address: text(p.address, 40), register: choice(p.register, REGISTERS),
    gender: choice(p.gender, GENDERS), tone: text(p.tone, 120),
    tags: p.tags === undefined || p.tags === null ? null : list(p.tags).map((t) => t.slice(0, 30)).slice(0, 12),
    ring: flag(p.ring), // decisions from them ring the phone full screen
  };
}
const PROFILE_SET = ['relation', 'address', 'register', 'gender', 'tone', 'tags', 'ring']
  .map((k) => `c.${k} = CASE WHEN $${k} IS NULL THEN c.${k} ELSE $${k} END`).join(', ');

/** Only the profile fields that are given change; the rest stay. */
export async function saveContactProfile(id, profile) {
  const ok = await bot(`MATCH (c:Contact {id: $id}) SET ${PROFILE_SET} RETURN c.id`, { id, ...profileParams(profile) });
  invalidate();
  return ok?.length ? null : 'Contact not found.';
}

// phone is the main number (it names the contact); phones adds the others (same person, other
// SIMs or WhatsApp Business). groups, when given, replaces the contact's groups by name.
export async function saveContact({ phone, phones, name, projects, mode, notes, locationOk, groups, ...profile }) {
  const all = phoneList(phone, phones);
  const c = { phone: all[0] || '', name: String(name || '').trim().slice(0, 80) };
  if (!c.phone && !c.name) return 'Give a phone number or a WhatsApp name.';
  const short = all.find((p) => p.length < 8);
  if (short) return `Phone ${short}: country code + number, e.g. 9779812345678.`;
  if (all.length > 10) return 'At most 10 numbers per contact.';
  const id = contactId(c);
  invalidate();
  const owners = (await listContacts()).filter((o) => o.id !== id && o.phones.some((p) => all.some((q) => samePhone(p, q))));
  const other = owners.find((o) => nameKey(o.name) !== nameKey(c.name));
  if (other) return `A number here already belongs to ${other.name || `+${other.phone}`}. Remove it there first.`;
  // Same name: the same person saved once per number. Fold them into this contact, keeping their
  // stored messages and groups, so "Aashish Dhakal" x4 becomes one contact with four numbers.
  const absorb = owners.map((o) => o.id);
  const ok = await bot(
    `MERGE (c:Contact {id: $id})
     SET c.phone = $phone, c.phones = $phones, c.name = $name, c.mode = $mode, c.notes = $notes,
         c.locationOk = CASE WHEN $locationOk IS NULL THEN coalesce(c.locationOk, false) ELSE $locationOk END
     WITH c
     OPTIONAL MATCH (c)-[old:WORKS_ON]->(:Project) DELETE old
     WITH DISTINCT c
     UNWIND $projects AS pname
     MERGE (p:Project {name: pname})
     MERGE (c)-[:WORKS_ON]->(p)
     RETURN count(p)`,
    {
      id, ...c, phones: all, mode: mode === 'auto' ? 'auto' : 'draft', notes: String(notes || '').slice(0, 4000), projects: list(projects),
      locationOk: flag(locationOk),
    },
  );
  if (ok && absorb.length) {
    await bot(
      `MATCH (c:Contact {id: $id}), (o:Contact) WHERE o.id IN $absorb
       OPTIONAL MATCH (m:Message)-[w:WITH]->(o)
       FOREACH (_ IN CASE WHEN m IS NULL THEN [] ELSE [1] END | CREATE (m)-[:WITH]->(c))
       RETURN count(m)`,
      { id, absorb },
    );
    await bot(
      `MATCH (c:Contact {id: $id}), (o:Contact)-[:IN_GROUP]->(g:ContactGroup) WHERE o.id IN $absorb MERGE (c)-[:IN_GROUP]->(g) RETURN count(g)`,
      { id, absorb },
    );
    await bot('MATCH (o:Contact) WHERE o.id IN $absorb DETACH DELETE o', { absorb });
  }
  if (ok) await bot(`MATCH (c:Contact {id: $id}) SET ${PROFILE_SET} RETURN c.id`, { id, ...profileParams(profile) });
  if (ok && groups !== undefined && groups !== null) {
    await bot(
      `MATCH (c:Contact {id: $id}) OPTIONAL MATCH (c)-[old:IN_GROUP]->(:ContactGroup) DELETE old
       WITH DISTINCT c UNWIND $groups AS gname MERGE (g:ContactGroup {name: gname}) MERGE (c)-[:IN_GROUP]->(g) RETURN count(g)`,
      { id, groups: list(groups).map((g) => g.slice(0, 60)) },
    );
  }
  invalidate();
  return ok ? null : 'Could not reach FalkorDB.';
}

// Numbers that belong to a group without being contacts: [{ name, phone }] or lines of
// "Name, 9779800000000" / "9779800000000".
function groupNumbers(x) {
  const items = Array.isArray(x) ? x : String(x || '').split('\n').map((line) => {
    const m = line.match(/^(.*?)[,:\t]?\s*(\+?[\d\s-]{8,})\s*$/);
    return m ? { name: m[1].trim(), phone: m[2] } : { name: '', phone: line };
  });
  const seen = new Set();
  return items
    .map((n) => ({ name: String(n?.name || '').trim().slice(0, 60), phone: phoneDigits(n?.phone) }))
    .filter((n) => n.phone && !seen.has(n.phone) && seen.add(n.phone));
}

// A group shares its projects, notes and location permission with every member, on top of
// their own. members, when given, are contact ids and replace the member list. numbers, when
// given, replaces the group's own numbers: people in the group who aren't saved as contacts.
export async function saveGroup({ name, notes, projects, locationOk, members, rename, numbers, relation, register, tone, ring }) {
  name = String(name || '').trim().slice(0, 60);
  if (!name) return 'Group name is required.';
  const from = String(rename || '').trim() || name;
  const nums = numbers === undefined || numbers === null ? null : groupNumbers(numbers);
  const short = nums?.find((n) => n.phone.length < 8);
  if (short) return `Number ${short.phone}: country code + number, e.g. 9779812345678.`;
  if (nums && nums.length > 50) return 'At most 50 numbers per group.';
  const ok = await bot(
    `MERGE (g:ContactGroup {name: $from})
     SET g.name = $name, g.notes = $notes,
         g.phones = CASE WHEN $phones IS NULL THEN coalesce(g.phones, []) ELSE $phones END,
         g.relation = CASE WHEN $relation IS NULL THEN g.relation ELSE $relation END,
         g.register = CASE WHEN $register IS NULL THEN g.register ELSE $register END,
         g.tone = CASE WHEN $tone IS NULL THEN g.tone ELSE $tone END,
         g.ring = CASE WHEN $ring IS NULL THEN coalesce(g.ring, false) ELSE $ring END,
         g.phoneNames = CASE WHEN $phoneNames IS NULL THEN coalesce(g.phoneNames, []) ELSE $phoneNames END,
         g.locationOk = CASE WHEN $locationOk IS NULL THEN coalesce(g.locationOk, false) ELSE $locationOk END
     WITH g OPTIONAL MATCH (g)-[old:WORKS_ON]->(:Project) DELETE old
     WITH DISTINCT g UNWIND $projects AS pname MERGE (p:Project {name: pname}) MERGE (g)-[:WORKS_ON]->(p)
     RETURN count(p)`,
    {
      from, name, notes: String(notes || '').slice(0, 4000), projects: list(projects), locationOk: flag(locationOk),
      phones: nums ? nums.map((n) => n.phone) : null, phoneNames: nums ? nums.map((n) => n.name) : null,
      relation: text(relation, 60), register: choice(register, REGISTERS), tone: text(tone, 120), ring: flag(ring),
    },
  );
  if (ok && members !== undefined && members !== null) {
    await bot(
      `MATCH (g:ContactGroup {name: $name}) OPTIONAL MATCH (:Contact)-[old:IN_GROUP]->(g) DELETE old
       WITH DISTINCT g UNWIND $members AS mid MATCH (c:Contact {id: mid}) MERGE (c)-[:IN_GROUP]->(g) RETURN count(c)`,
      { name, members: list(members) },
    );
  }
  invalidate();
  return ok ? null : 'Could not reach FalkorDB.';
}

// Removes the group only; its members stay as contacts.
export async function deleteGroup(name) {
  await bot('MATCH (g:ContactGroup {name: $name}) DETACH DELETE g', { name: String(name || '') });
  invalidate();
}

// Removes the contact and every message stored with them.
export async function deleteContact(id) {
  await bot('MATCH (c:Contact {id: $id}) OPTIONAL MATCH (m:Message)-[:WITH]->(c) DETACH DELETE m, c', { id });
  invalidate();
}

// phones: digits of the chat's phone number(s); pushName: the sender's WhatsApp name.
// Any of a contact's numbers matches. The result carries what their groups add: projects,
// notes and location permission (so "Family" can see where you are without ticking each person).
export async function matchContact(phones, pushName) {
  const { contacts, groups } = await load();
  const withGroups = (c) => {
    const gs = groups.filter((g) => c.groups.includes(g.name));
    return {
      ...c,
      projects: [...new Set([...c.projects, ...gs.flatMap((g) => g.projects)])],
      notes: [c.notes, ...gs.filter((g) => g.notes).map((g) => `(${g.name} group) ${g.notes}`)].filter(Boolean).join('\n'),
      locationOk: c.locationOk || gs.some((g) => g.locationOk),
      // The person's own profile wins; a group fills what's missing (Family: timi, casual).
      relation: c.relation || gs.find((g) => g.relation)?.relation || '',
      register: c.register || gs.find((g) => g.register)?.register || '',
      tone: c.tone || gs.find((g) => g.tone)?.tone || '',
      ring: Boolean(c.ring || gs.some((g) => g.ring)),
    };
  };
  const byPhone = contacts.find((c) => c.phones.length && phones.some((p) => c.phones.some((q) => samePhone(p, q))));
  if (byPhone) return { ...withGroups(byPhone), byName: false };
  // Someone who is only in a group (e.g. a cousin's number in Family): a contact made up from
  // the group. Nothing is stored for them (no Contact node), but group settings apply.
  const inGroups = groups.filter((g) => g.numbers.some((n) => phones.some((p) => samePhone(p, n.phone))));
  if (inGroups.length) {
    const n = inGroups.flatMap((g) => g.numbers).find((x) => phones.some((p) => samePhone(p, x.phone)));
    return {
      ...withGroups({
        id: `g:${n.phone}`, phone: n.phone, phones: [n.phone], name: n.name, mode: 'draft', notes: '', projects: [],
        locationOk: false, groups: inGroups.map((g) => g.name), relation: '', address: '', register: '', gender: '', tone: '', tags: [], ring: false,
      }),
      byName: false,
      groupOnly: true,
    };
  }
  const n = nameKey(pushName);
  const byName = n && contacts.find((c) => !c.phones.length && nameKey(c.name) === n);
  return byName ? { ...withGroups(byName), byName: true } : null;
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
      `MATCH (p:Project) WHERE p.name IN $names RETURN p.name AS name, p.aliases AS aliases, p.notes AS notes`,
      { names: contact.projects || [] },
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
