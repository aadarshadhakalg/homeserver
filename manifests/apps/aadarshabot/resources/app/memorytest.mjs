// Checks memory.mjs and drafts.mjs against a throwaway FalkorDB:
//   docker run -d --rm -p 16379:6379 falkordb/falkordb:6.0.4
//   FALKORDB_HOST=127.0.0.1 FALKORDB_PORT_NUMBER=16379 SETTINGS_FILE=/tmp/bt/settings.json node memorytest.mjs
// Skips (exit 0) without FALKORDB_HOST. Never point it at the real server: it writes test data.
import assert from 'node:assert/strict';
import { FalkorDB } from 'falkordb';

if (!process.env.FALKORDB_HOST || process.env.MEMORYTEST_OK !== '1') {
  console.log('memorytest skipped (set FALKORDB_HOST to a throwaway FalkorDB and MEMORYTEST_OK=1)');
  process.exit(0);
}
process.env.BOT_GRAPH = 'bot_test';
process.env.MEMORY_GRAPH = 'memory_test';

const db = await FalkorDB.connect({ socket: { host: process.env.FALKORDB_HOST, port: Number(process.env.FALKORDB_PORT_NUMBER || 6379) } });
for (const g of ['bot_test', 'memory_test']) await db.selectGraph(g).delete().catch(() => {});
await db.selectGraph('memory_test').query(
  `CREATE (p:Project {name: 'beemasamiti'}), (o:Project {name: 'other'})
   CREATE (:Fact {status: 'active', kind: 'decision', text: 'Beema365 premium reminders go out by SMS every Sunday', updated_at: 2})-[:ABOUT]->(p)
   CREATE (:Fact {status: 'active', kind: 'gotcha', text: 'secret beema-db-password lives in namespace x', updated_at: 3})-[:ABOUT]->(p)
   CREATE (:Fact {status: 'superseded', kind: 'decision', text: 'old plan', updated_at: 1})-[:ABOUT]->(p)
   CREATE (:Fact {status: 'active', kind: 'decision', text: 'unrelated project fact', updated_at: 4})-[:ABOUT]->(o)`,
);

const mem = await import('./memory.mjs');
const drafts = await import('./drafts.mjs');

assert.equal(await mem.saveContact({ phone: '+977 981-2345678', name: 'Pradeep Gurung', projects: 'Beema365, Beemasamiti', mode: 'draft', notes: 'client' }), null);
assert.equal(await mem.saveContact({ name: 'Sita K', projects: 'Beema365', mode: 'auto' }), null);
assert.match(await mem.saveContact({ phone: '12', name: '' }), /Phone/);
assert.equal(await mem.saveProject({ name: 'Beema365', aliases: 'Beemasamiti, beema-api', notes: 'Launch is planned for Magh.' }), null);

// re-saving replaces project links instead of adding to them
assert.equal(await mem.saveContact({ phone: '9779812345678', name: 'Pradeep Gurung', projects: 'Beema365', mode: 'auto' }), null);
const contacts = await mem.listContacts();
const pradeep = contacts.find((c) => c.name === 'Pradeep Gurung');
assert.deepEqual(pradeep.projects, ['Beema365']);
assert.equal(pradeep.mode, 'auto');

const byPhone = await mem.matchContact(['9779812345678'], 'whoever');
assert.equal(byPhone.id, pradeep.id);
assert.equal(byPhone.byName, false);
const byName = await mem.matchContact(['9779800000000'], '  sita   k ');
assert.equal(byName.name, 'Sita K');
assert.equal(byName.byName, true);
assert.equal(await mem.matchContact(['9779800000000'], 'Pradeep Gurung'), null, 'phone contacts are not matched by name');

await mem.storeMessage(pradeep, { fromMe: false, name: 'Pradeep', text: 'dai reminder kahile jancha?' });
await new Promise((r) => setTimeout(r, 5));
await mem.storeMessage(pradeep, { fromMe: true, name: 'Aadarsha', text: 'Sunday' });
const msgs = await mem.recentMessages(pradeep.id);
assert.deepEqual(msgs.map((m) => m.text), ['dai reminder kahile jancha?', 'Sunday']);
assert.equal(msgs[1].fromMe, true);

const ctx = await mem.projectContext(pradeep, 'premium reminders SMS');
assert.deepEqual(ctx.projects.map((p) => p.name), ['Beema365']);
assert.deepEqual(ctx.facts.map((f) => f.text), ['Beema365 premium reminders go out by SMS every Sunday'], 'no gotchas, no superseded, no other projects');

// the memory graph is only ever read
const before = await db.selectGraph('memory_test').roQuery('MATCH (n) RETURN count(n) AS n');
assert.equal(before.data[0].n, 6);

assert.equal((await mem.messageCounts())[pradeep.id], 2);
await mem.deleteContact(pradeep.id);
assert.equal((await mem.recentMessages(pradeep.id)).length, 0, 'messages go with the contact');

const id = drafts.addDraft({ chatId: 'x@s.whatsapp.net', contactId: 'p:1', contactName: 'P', incoming: 'q', text: 'a' });
assert.equal(drafts.getDraft(id).status, 'pending');
drafts.closeDraft(id, 'sent', 'edited');
assert.equal(drafts.getDraft(id).sentText, 'edited');
assert.equal(drafts.pendingDrafts().length, 0);

for (const g of ['bot_test', 'memory_test']) await db.selectGraph(g).delete().catch(() => {});
await db.close();
console.log('memorytest ok');
process.exit(0);
