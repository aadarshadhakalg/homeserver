// Dashboard: sign-in, WhatsApp linking (QR / pairing code), live settings, AI test.
// Anyone signed in here can link their own WhatsApp or read the reply prompts, so every page
// except /login and /healthz needs a session, and every POST must come from this site.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import { keyStatus, lastAiError, llmEnabled, refreshStyleProfile, testReply, usage } from './brain.mjs';
import { recentDrafts } from './drafts.mjs';
import {
  deleteContact, deleteProject, listContacts, listProjects, memoryConfigured, memoryProjects, memoryStatus, messageCounts, saveContact, saveFact, saveProject,
} from './memory.mjs';
import { recentReplies } from './replies.mjs';
import { exportPath, styleProfile, styleStats } from './style.mjs';
import { clearLocation, lastLocation, setLocation } from './location.mjs';
import {
  FIELDS, checkPassword, clearApiKey, loginConfigured, passwordFingerprint, setPassword, setSwitch, settings, updateFromForm,
} from './settings.mjs';

const SESSION_DAYS = 7;
const COOKIE = 'bot_session';

// Signing key for session cookies, kept on the volume so sign-ins survive restarts.
function sessionKey() {
  const file = process.env.SESSION_KEY_FILE || './data/session.key';
  try {
    return fs.readFileSync(file);
  } catch {
    const key = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  }
}
const KEY = sessionKey();
const sign = (exp) => crypto.createHmac('sha256', KEY).update(`${exp}.${passwordFingerprint()}`).digest('base64url');

// The phone app's bearer tokens: same key and password fingerprint as cookies (a password
// change signs the app out too), but a different signed prefix so a token can't be used as a
// cookie or the other way round.
const TOKEN_DAYS = 90;
const signToken = (exp) => crypto.createHmac('sha256', KEY).update(`api.${exp}.${passwordFingerprint()}`).digest('base64url');
const makeToken = () => {
  const exp = Date.now() + TOKEN_DAYS * 86_400_000;
  return { token: `${exp}.${signToken(exp)}`, expiresAt: exp };
};
function tokenOk(req) {
  const m = /^Bearer (\d+)\.([\w-]+)$/.exec(req.headers.authorization || '');
  if (!m || Number(m[1]) < Date.now()) return false;
  const want = Buffer.from(signToken(m[1]));
  const got = Buffer.from(m[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function makeSession() {
  const exp = Date.now() + SESSION_DAYS * 86_400_000;
  return `${exp}.${sign(exp)}`;
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2));
}

function signedIn(req) {
  const [exp, sig] = (cookies(req)[COOKIE] || '').split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = Buffer.from(sign(exp));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

const cookieHeader = (value, maxAge) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${process.env.COOKIE_INSECURE === '1' ? '' : '; Secure'}`;

// Failed sign-ins per client IP: 5 per 15 minutes, then locked out for the rest of the window.
const failures = new Map();
const clientIp = (req) => req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
function lockedOut(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > 15 * 60_000) {
    failures.delete(ip);
    return false;
  }
  return f.count >= 5;
}
function recordFailure(ip) {
  const f = failures.get(ip) || { count: 0, first: Date.now() };
  f.count++;
  failures.set(ip, f);
  if (failures.size > 10_000) failures.delete(failures.keys().next().value);
}

// Refuse POSTs made by other sites. Browsers set Sec-Fetch-Site themselves (pages can't forge
// it), so trust it first: Chrome sends "Origin: null" on form posts from no-referrer pages,
// which an Origin-only check wrongly refused (2026-12-06). Origin covers older clients.
function sameOrigin(req, publicHost) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || (publicHost && host === publicHost);
  } catch {
    return false;
  }
}

function readBody(req, limit = 64_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(new URLSearchParams(data)));
    req.on('error', reject);
  });
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CSS = `
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#e2e8f0;margin:0;padding:1.5rem 1rem}
main{max-width:760px;margin:0 auto}h1{font-size:1.4rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:0 0 .8rem;color:#f8fafc}
.top{display:flex;justify-content:space-between;align-items:center;gap:1rem}
.card{background:#111a2e;border:1px solid #1e2b45;border-radius:14px;padding:1.2rem;margin:0 0 1rem}
label{display:block;font-size:.9rem;margin:.9rem 0 .3rem;color:#cbd5e1}.help{font-size:.8rem;color:#7c8aa5;margin:.25rem 0 0}
input[type=text],input[type=password],input[type=number],select,textarea{width:100%;background:#0b1324;color:#e2e8f0;border:1px solid #2a3a5c;border-radius:9px;padding:.6rem .7rem;font:inherit}
textarea{min-height:9rem;font-size:.85rem;line-height:1.45}input:focus,textarea:focus,select:focus{outline:2px solid #22c55e;border-color:transparent}
.check{display:flex;gap:.55rem;align-items:center;margin:.9rem 0 0}.check input{width:1.1rem;height:1.1rem}.check label{margin:0}
button{font:inherit;font-weight:600;border:0;border-radius:9px;padding:.6rem 1rem;cursor:pointer;background:#22c55e;color:#04210f}
button.ghost{background:#1e2b45;color:#e2e8f0}button.danger{background:#ef4444;color:#fff}.row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-top:1rem}
.msg{padding:.7rem 1rem;border-radius:10px;margin:0 0 1rem}.ok{background:#052e16;color:#bbf7d0}.err{background:#450a0a;color:#fecaca}
.qr{width:100%;max-width:280px;background:#fff;border-radius:12px;padding:8px}.muted{color:#7c8aa5;font-size:.85rem}
code.pair{font-size:1.8rem;letter-spacing:.3rem;color:#facc15}.pill{display:inline-block;padding:.15rem .6rem;border-radius:99px;font-size:.8rem;background:#1e2b45}
.pill.on{background:#14532d;color:#bbf7d0}.pill.off{background:#4c0519;color:#fecdd3}pre{white-space:pre-wrap;margin:.5rem 0 0}
.login{max-width:360px;margin:12vh auto 0}
.reply{border-top:1px solid #1e2b45;padding:.7rem 0}.reply:first-of-type{border-top:0}.reply .meta{font-size:.8rem;color:#7c8aa5}
.reply .in{color:#94a3b8;margin:.3rem 0 0}.reply .out{margin:.2rem 0 0}.replies{max-height:28rem;overflow-y:auto}
.row input{flex:1;min-width:0}.phone{max-width:220px}a{color:#22c55e}img.qr{display:block}
p,pre,.reply,label{overflow-wrap:anywhere}
@media (max-width:560px){
body{padding:1rem .6rem}h1{font-size:1.2rem}.card{padding:1rem .85rem;border-radius:12px}
input[type=text],input[type=password],input[type=number],select,textarea{font-size:16px}
.row{flex-direction:column;align-items:stretch}.row button,.row input,.phone{width:100%;max-width:none}
.top button{padding:.5rem .8rem}.qr{max-width:100%}code.pair{font-size:1.4rem;letter-spacing:.15rem}
.replies{max-height:none}.login{margin-top:6vh}}`;

const page = (title, body, script = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main>${script ? `<script>${script}</script>` : ''}</body></html>`;

const loginPage = (error) => page('Sign in · Aadarsha bot', `<div class="login"><h1>🤖 आदर्शको बोट</h1>
${error ? `<div class="msg err">${esc(error)}</div>` : ''}
<form class="card" method="post" action="/login">
<label for="u">Username</label><input id="u" name="user" type="text" autocomplete="username" required autofocus>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button>Sign in</button></div></form></div>`);

const FLASH = {
  saved: ['ok', 'Settings saved. They apply right away.'],
  password: ['ok', 'Password changed. Other devices are signed out.'],
  keycleared: ['ok', 'API key removed. The bot now uses built-in lines.'],
  unlinked: ['ok', 'WhatsApp unlinked. Scan the new QR to link again.'],
  paired: ['ok', 'Pairing code requested. It appears in the WhatsApp card.'],
  pwshort: ['err', 'New password must be at least 10 characters, and both boxes must match.'],
  pwwrong: ['err', 'Current password is wrong.'],
  contact: ['ok', 'Contact saved.'],
  contactdel: ['ok', 'Contact and their stored messages deleted.'],
  project: ['ok', 'Project saved.'],
  projectdel: ['ok', 'Project deleted.'],
  style: ['ok', 'Style summary rebuilt from your latest replies.'],
  stylefail: ['err', 'Could not rebuild the summary: it needs 10+ of your replies and a working Gemini key.'],
};

function styleCard() {
  const st = styleStats();
  const p = styleProfile();
  const by = st.bySource;
  const mb = (st.bytes / 1048576).toFixed(1);
  return `<p>${st.replies} of your replies learned${by['draft-edited'] ? ` (${by['draft-edited']} draft edits)` : ''} · ${by['bot-auto'] || 0} sent as you · ${by['draft-skipped'] || 0} drafts skipped · ${mb} MB${st.full ? ' · <span class="pill off">full, no longer collecting</span>' : ''}</p>
<p class="muted">Every message you type (personal chats and groups) is kept with the few lines before it. Your own model can be trained on this later; until then it's used as examples in the prompts, with your notes in "Sound like me" below.</p>
${p.text ? `<p><b>Learned summary</b> <span class="muted">(${esc(when(p.at))}, from ${p.basedOn} replies)</span></p><pre>${esc(p.text)}</pre>` : '<p class="muted">No learned summary yet; it is built once 20+ replies are collected.</p>'}
<div class="row"><form method="post" action="/style-rebuild"><button class="ghost">Rebuild summary now</button></form><a href="/style-export">Download the dataset (JSONL)</a></div>`;
}

let lastTest = null;
let lastDraftResult = null;

const KIND = { personal: 'personal chat', group: 'group', command: 'command', memory: 'from memory', me: 'as you' };
const when = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function repliesCard() {
  const list = recentReplies();
  if (!list.length) return '<p class="muted">No auto replies yet.</p>';
  return `<p class="muted">Last ${list.length} replies, newest first. <a href="/">Refresh</a></p><div class="replies">${list.map((r) => `<div class="reply">
<div class="meta">${esc(when(r.at))} · <span class="pill">${esc(KIND[r.kind] || r.kind)}</span> · <b>${esc(r.chat)}</b>${r.from && r.kind !== 'personal' ? ` · ${esc(r.from)}` : ''}</div>
<p class="in">↘ ${esc(r.incoming)}</p><p class="out">🤖 ${esc(r.reply)}</p></div>`).join('')}</div>`;
}

function draftsCard() {
  const list = recentDrafts().slice(0, 15);
  if (!list.length) return '<p class="muted">No drafts yet. Drafts for tagged contacts also arrive in your WhatsApp "Message yourself" chat.</p>';
  return `<div class="replies">${list.map((d) => `<div class="reply">
<div class="meta">#${d.id} · ${esc(when(d.at))} · <b>${esc(d.contactName)}</b>${d.projects ? ` · ${esc(d.projects)}` : ''} · <span class="pill ${d.status === 'pending' ? 'on' : ''}">${esc(d.status)}</span></div>
<p class="in">↘ ${esc(d.incoming)}</p>
${d.status === 'pending'
    ? `<form method="post" action="/draft"><input type="hidden" name="id" value="${d.id}"><textarea name="text" style="min-height:5rem">${esc(d.text)}</textarea>
<div class="row"><button name="action" value="send">Send</button><button name="action" value="skip" class="ghost">Skip</button></div></form>`
    : `<p class="out">🤖 ${esc(d.sentText || d.text)}</p>`}</div>`).join('')}</div>`;
}

async function contactsCard() {
  if (!memoryConfigured()) return '<p class="muted">FalkorDB is not configured (FALKORDB_HOST).</p>';
  const [contacts, projects, counts] = await Promise.all([listContacts(), listProjects(), messageCounts()]);
  const status = memoryStatus.ok ? '<span class="pill on">FalkorDB connected</span>' : `<span class="pill off">FalkorDB unreachable</span> <span class="muted">${esc(memoryStatus.error || '')}</span>`;
  const contactRows = contacts.map((c) => `<div class="reply">
<div class="meta"><b>${esc(c.name || '(no name)')}</b>${c.phone ? ` · +${esc(c.phone)}` : ' · matched by WhatsApp name'} · <span class="pill ${c.mode === 'auto' ? 'on' : ''}">${c.mode === 'auto' ? 'auto-send' : 'draft for me'}</span>${c.locationOk ? ' · <span class="pill on">📍 sees location</span>' : ''} · ${counts[c.id] || 0} messages stored</div>
<p class="in">Projects: ${esc(c.projects.join(', ') || 'none')}${c.notes ? ` · ${esc(c.notes)}` : ''}</p>
<form method="post" action="/contact-delete" class="row"><input type="hidden" name="id" value="${esc(c.id)}"><button class="danger">Delete contact and messages</button></form></div>`).join('');
  const projectRows = projects.map((p) => `<div class="reply">
<div class="meta"><b>${esc(p.name)}</b> · reads memory projects: ${esc(p.aliases || p.name.toLowerCase())} · ${p.contacts} contacts</div>
${p.notes ? `<p class="in">${esc(p.notes)}</p>` : ''}
<form method="post" action="/project-delete" class="row"><input type="hidden" name="name" value="${esc(p.name)}"><button class="danger">Delete project</button></form></div>`).join('');
  return `<p>${status}</p>
<h2 style="margin-top:1rem">Contacts</h2>${contactRows || '<p class="muted">No contacts yet.</p>'}
<form method="post" action="/contact"><h2 style="margin-top:1rem">Add or update a contact</h2>
<label for="c_phone">Phone (country code + number)</label><input id="c_phone" name="phone" type="text" inputmode="numeric" placeholder="9779812345678">
<label for="c_name">Name (if no phone: their WhatsApp name, exactly)</label><input id="c_name" name="name" type="text" placeholder="Pradeep Gurung">
<label for="c_projects">Projects (comma separated)</label><input id="c_projects" name="projects" type="text" placeholder="Beema365, Beemasamiti">
<label for="c_mode">When they ask about a project</label><select id="c_mode" name="mode"><option value="draft">Send me a draft to approve</option><option value="auto">Auto-send the reply</option></select>
<p class="help">Auto-send only works for contacts with a phone number, and only when the answer is in memory; otherwise you get a draft.</p>
<label><input type="checkbox" name="locationOk" style="width:auto;margin-right:.5rem">Can see my location (the bot tells them the place when they ask where I am)</label>
<label for="c_notes">Notes about this contact (the AI sees these)</label><textarea id="c_notes" name="notes" style="min-height:5rem" placeholder="Client contact at ... Prefers Roman Nepali."></textarea>
<div class="row"><button>Save contact</button></div></form>
<h2 style="margin-top:1.4rem">Projects</h2>${projectRows || '<p class="muted">No projects yet.</p>'}
<form method="post" action="/project"><h2 style="margin-top:1rem">Add or update a project</h2>
<label for="p_name">Project name</label><input id="p_name" name="name" type="text" placeholder="Beema365" required>
<label for="p_aliases">Memory graph projects to read (comma separated)</label><input id="p_aliases" name="aliases" type="text" placeholder="beemasamiti, beema-api">
<p class="help">Names of Project nodes in your FalkorDB "memory" graph. Their active facts (except debugging gotchas) are given to the AI.</p>
<label for="p_notes">What the bot may tell contacts about it</label><textarea id="p_notes" name="notes" style="min-height:7rem" placeholder="Status, timelines, prices you've already agreed, who to contact..."></textarea>
<div class="row"><button>Save project</button></div></form>`;
}

function statusCard(state) {
  if (state.status === 'connected') {
    return `<p><span class="pill on">connected</span> as <b>+${esc((state.me || '').split('@')[0])}</b></p>
<form method="post" action="/unlink"><button class="danger">Unlink WhatsApp</button></form>`;
  }
  return `<p><span class="pill off">${esc(state.status)}</span></p>
${state.qrImg ? `<p>WhatsApp Business → Settings → <b>Linked devices</b> → <b>Link a device</b>, then scan:</p><img class="qr" src="${state.qrImg}" alt="WhatsApp QR code">` : ''}
${state.pairingCode ? `<p>Or enter this code on your phone (Link with phone number instead):</p><code class="pair">${esc(state.pairingCode)}</code>` : ''}
<form method="post" action="/pair" class="row"><input name="phone" type="text" inputmode="numeric" placeholder="9779812345678" class="phone" required><button class="ghost">Get pairing code</button></form>
<p class="muted">Pairing code: country code + number, digits only. This card refreshes itself.</p>`;
}

function field(f, s) {
  const v = s[f.key];
  const help = f.help ? `<p class="help">${esc(f.help)}</p>` : '';
  const id = `f_${f.key}`;
  switch (f.type) {
    case 'bool':
      return `<div class="check"><input type="checkbox" id="${id}" name="${f.key}" ${v ? 'checked' : ''}><label for="${id}">${esc(f.label)}</label></div>${help}`;
    case 'secret':
      return `<label for="${id}">${esc(f.label)} ${v ? `<span class="pill on">set · …${esc(String(v).slice(-4))}</span>` : '<span class="pill off">not set</span>'}</label>
<input id="${id}" name="${f.key}" type="password" autocomplete="off" placeholder="${v ? 'Leave empty to keep the current key' : 'Paste a key'}">${help}`;
    case 'select':
      return `<label for="${id}">${esc(f.label)}</label><select id="${id}" name="${f.key}">${f.options.map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>${help}`;
    case 'number':
      return `<label for="${id}">${esc(f.label)}</label><input id="${id}" name="${f.key}" type="number" min="${f.min}" max="${f.max}" value="${esc(v)}" required>${help}`;
    case 'prompt':
      return `<label for="${id}">${esc(f.label)}</label><textarea id="${id}" name="${f.key}" spellcheck="false">${esc(v)}</textarea>${help || '<p class="help">Clear the box to restore the default.</p>'}`;
    default:
      return `<label for="${id}">${esc(f.label)}</label><input id="${id}" name="${f.key}" type="text" value="${esc(v)}">${help}`;
  }
}

async function dashboard(state, flash, errors) {
  const s = settings();
  const groups = [...new Set(FIELDS.map((f) => f.group))];
  const u = usage();
  const [kind, text] = flash === 'draft' && lastDraftResult ? [lastDraftResult.startsWith('✅') || lastDraftResult.startsWith('🗑') ? 'ok' : 'err', lastDraftResult] : FLASH[flash] || [];
  const body = `<div class="top"><h1>🤖 आदर्शको बोट</h1><form method="post" action="/logout"><button class="ghost">Sign out</button></form></div>
${text ? `<div class="msg ${kind}">${esc(text)}</div>` : ''}
${errors?.length ? `<div class="msg err">${errors.map(esc).join('<br>')}</div>` : ''}
<section class="card"><h2>WhatsApp</h2><div id="status">${statusCard(state)}</div></section>
<section class="card"><h2>Drafts from memory</h2>${draftsCard()}</section>
<section class="card"><h2>Auto replies</h2>${repliesCard()}</section>
<section class="card"><h2>Contacts &amp; projects</h2>${await contactsCard()}</section>
<section class="card"><h2>Your style</h2>${styleCard()}</section>
<section class="card"><h2>Location</h2>${(() => { const l = lastLocation(); return l ? `<p>📍 <b>${esc(l.place)}</b>${l.area ? `, ${esc(l.area)}` : ''} <span class="muted">· ${esc(when(l.at))}</span></p>` : '<p class="muted">No location yet. Turn on location sharing in the phone app.</p>'; })()}<p class="muted">Only the place name is kept, never coordinates. Contacts marked "can see my location" get it when they ask where you are.</p></section>
<section class="card"><h2>AI</h2>
<p>Gemini: ${llmEnabled() ? '<span class="pill on">on</span>' : '<span class="pill off">off, using built-in lines</span>'} · ${(() => { const k = keyStatus(); return `${k.total} key${k.total === 1 ? '' : 's'}${k.resting ? `, ${k.resting} resting after quota errors` : ''}`; })()} · ${u.usedThisHour}/${s.maxLlmPerHour} replies this hour</p>
${lastAiError ? `<p class="muted">Last AI error: ${esc(lastAiError)}</p>` : ''}
<form method="post" action="/test" class="row"><input name="sample" type="text" value="${esc(lastTest?.sample || 'k cha dai?')}"><button class="ghost">Test an auto-reply</button></form>
${lastTest ? `<pre>${lastTest.text ? esc(lastTest.text) : `No AI reply${lastTest.error ? `: ${esc(lastTest.error)}` : ' (no key or hourly limit reached)'}`}</pre><p class="muted">${lastTest.ms} ms with the settings saved at the time</p>` : ''}
${s.geminiApiKey ? '<form method="post" action="/clear-key" class="row"><button class="danger">Remove all API keys</button></form>' : ''}</section>
<form method="post" action="/settings">
${groups.map((g) => `<section class="card"><h2>${esc(g)}</h2>${FIELDS.filter((f) => f.group === g).map((f) => field(f, s)).join('')}</section>`).join('')}
<div class="row" style="margin-bottom:1rem"><button>Save settings</button></div></form>
<section class="card"><h2>Change password</h2><form method="post" action="/password">
<label for="cp">Current password</label><input id="cp" name="current" type="password" autocomplete="current-password" required>
<label for="np">New password (10+ characters)</label><input id="np" name="next" type="password" autocomplete="new-password" minlength="10" required>
<label for="np2">New password again</label><input id="np2" name="again" type="password" autocomplete="new-password" minlength="10" required>
<div class="row"><button class="ghost">Change password</button></div></form></section>`;
  // Refresh only the WhatsApp card, so the settings form isn't reset while you type.
  const script = `setInterval(async()=>{try{const r=await fetch('/status',{cache:'no-store'});if(r.ok)document.getElementById('status').innerHTML=await r.text();}catch{}},5000);`;
  return page('Aadarsha bot', body, state.status === 'connected' ? '' : script);
}

// ---------------------------------------------------------------- JSON API for the phone app
// Bearer-token only, never cookies, so a browser on another site can't drive it: it can't set
// Authorization or a JSON content type without a CORS preflight, and no CORS headers are sent.
const SWITCHES = ['dmAway', 'groupReplies', 'memoryReplies', 'meReplies', 'styleLearning', 'locationReplies'];

// The style dataset as a download (dashboard cookie or app token), for training on the Mac.
function sendExport(res) {
  const file = exportPath();
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('No replies collected yet.');
  }
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'content-disposition': `attachment; filename="aadarsha-style-${new Date().toISOString().slice(0, 10)}.jsonl"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(file).pipe(res);
}

async function handleApi(req, res, url, { state, onDraft }) {
  const json = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(body));
  };
  const body = async () => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('JSON body required'), { code: 415 });
    let data = '';
    for await (const c of req) {
      data += c;
      if (data.length > 16_000) throw Object.assign(new Error('body too large'), { code: 413 });
    }
    return data ? JSON.parse(data) : {};
  };
  try {
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (lockedOut(ip)) return json(429, { error: 'Too many failed attempts. Try again in 15 minutes.' });
      if (!loginConfigured()) return json(503, { error: 'No admin password is configured.' });
      const b = await body();
      if (checkPassword(b.user, b.password)) {
        failures.delete(ip);
        return json(200, makeToken());
      }
      recordFailure(ip);
      await new Promise((r) => setTimeout(r, 800));
      return json(401, { error: 'Wrong username or password.' });
    }
    if (!tokenOk(req)) return json(401, { error: 'Sign in again.' });

    const s = settings();
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/overview') {
      const u = usage();
      const contacts = memoryConfigured() ? await listContacts() : [];
      return json(200, {
        whatsapp: { status: state.status, me: state.me ? `+${state.me.split('@')[0]}` : null, lastError: state.lastError },
        gemini: { on: llmEnabled(), usedThisHour: u.usedThisHour, maxPerHour: s.maxLlmPerHour, lastError: lastAiError },
        memory: { configured: memoryConfigured(), ok: memoryStatus.ok, error: memoryStatus.error, contacts: contacts.length },
        switches: Object.fromEntries(SWITCHES.map((k) => [k, Boolean(s[k])])),
        drafts: recentDrafts().slice(0, 30),
        replies: recentReplies().slice(0, 30),
      });
    }
    if (route === 'GET /api/contacts') {
      const [contacts, projects, counts, memory] = await Promise.all([listContacts(), listProjects(), messageCounts(), memoryProjects()]);
      return json(200, { memoryOk: memoryStatus.ok, contacts: contacts.map((c) => ({ ...c, messages: counts[c.id] || 0 })), projects, memoryProjects: memory });
    }
    if (route === 'POST /api/contacts') {
      const err = await saveContact(await body());
      return err ? json(400, { error: err }) : json(200, { ok: true });
    }
    if (route === 'POST /api/projects') {
      const err = await saveProject(await body());
      return err ? json(400, { error: err }) : json(200, { ok: true });
    }
    if (route === 'GET /api/memory/projects') {
      return json(200, { projects: await memoryProjects() });
    }
    if (route === 'POST /api/facts') {
      const out = await saveFact(await body());
      return out.error ? json(out.retry ? 503 : 400, out) : json(200, out);
    }
    if (route === 'POST /api/location') {
      const err = setLocation(await body());
      return err ? json(400, { error: err }) : json(200, { ok: true });
    }
    if (route === 'DELETE /api/location') {
      clearLocation();
      return json(200, { ok: true });
    }
    if (route === 'GET /api/location') return json(200, { location: lastLocation() });
    if (route === 'GET /api/style') return json(200, { ...styleStats(), profile: styleProfile() });
    if (route === 'GET /api/style/export') return sendExport(res);
    if (route === 'POST /api/style/rebuild') {
      const p = await refreshStyleProfile(true).catch(() => null);
      return p ? json(200, { profile: p }) : json(503, { error: 'Needs 10+ of your replies and a working Gemini key.' });
    }
    if (route === 'POST /api/switch') {
      const b = await body();
      if (!SWITCHES.includes(b.key) || !setSwitch(b.key, b.value)) return json(400, { error: 'Unknown switch.' });
      return json(200, { ok: true });
    }
    const draft = /^\/api\/drafts\/(\d+)\/(send|skip)$/.exec(url.pathname);
    if (draft && req.method === 'POST') {
      const b = await body();
      const msg = await onDraft(Number(draft[1]), draft[2], typeof b.text === 'string' && b.text.trim() ? b.text.slice(0, 4000) : undefined);
      const ok = msg.startsWith('✅') || msg.startsWith('🗑');
      return json(ok ? 200 : 409, ok ? { ok, message: msg } : { error: msg });
    }
    return json(404, { error: 'not found' });
  } catch (err) {
    return json(err.code || 400, { error: err.message || 'bad request' });
  }
}

export function startWeb({ port, publicHost, state, onPair, onUnlink, onDraft }) {
  const withQr = async () => ({ ...state, qrImg: state.qr ? await QRCode.toDataURL(state.qr, { margin: 1, width: 280 }) : null });

  const server = http.createServer(async (req, res) => {
    const send = (code, body, headers = {}) => {
      res.writeHead(code, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
        ...headers,
      });
      res.end(body);
    };
    const redirect = (to, headers = {}) => send(303, '', { location: to, ...headers });

    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/healthz') return send(200, state.status, { 'content-type': 'text/plain' });
      if (url.pathname.startsWith('/api/')) return handleApi(req, res, url, { state, onDraft });

      if (req.method === 'POST' && !sameOrigin(req, publicHost)) return send(403, 'forbidden');

      if (url.pathname === '/login') {
        if (req.method === 'GET') return signedIn(req) ? redirect('/') : send(200, loginPage());
        if (req.method === 'POST') {
          const ip = clientIp(req);
          if (lockedOut(ip)) return send(429, loginPage('Too many failed attempts. Try again in 15 minutes.'));
          if (!loginConfigured()) return send(503, loginPage('No admin password is configured (ADMIN_PASSWORD).'));
          const form = await readBody(req, 4096);
          if (checkPassword(form.get('user'), form.get('password'))) {
            failures.delete(ip);
            return redirect('/', { 'set-cookie': cookieHeader(makeSession(), SESSION_DAYS * 86_400) });
          }
          recordFailure(ip);
          await new Promise((r) => setTimeout(r, 800)); // slows guessing further
          return send(401, loginPage('Wrong username or password.'));
        }
      }

      if (!signedIn(req)) return req.method === 'GET' && url.pathname === '/' ? redirect('/login') : send(401, 'sign in first');

      if (req.method === 'GET' && url.pathname === '/') return send(200, await dashboard(await withQr(), url.searchParams.get('m')));
      if (req.method === 'GET' && url.pathname === '/status') return send(200, statusCard(await withQr()));
      if (req.method === 'GET' && url.pathname === '/style-export') return sendExport(res);
      if (req.method !== 'POST') return send(404, 'not found');

      const form = await readBody(req);
      switch (url.pathname) {
        case '/logout':
          return redirect('/login', { 'set-cookie': cookieHeader('', 0) });
        case '/settings': {
          const errors = updateFromForm(form);
          return errors.length ? send(400, await dashboard(await withQr(), null, errors)) : redirect('/?m=saved');
        }
        case '/clear-key':
          clearApiKey();
          return redirect('/?m=keycleared');
        case '/test': {
          const sample = (form.get('sample') || '').slice(0, 300);
          lastTest = { sample, ...(await testReply(sample)) };
          return redirect('/');
        }
        case '/password': {
          const next = form.get('next') || '';
          if (!checkPassword(process.env.ADMIN_USER || 'aadarsha', form.get('current'))) return redirect('/?m=pwwrong');
          if (next.length < 10 || next !== form.get('again')) return redirect('/?m=pwshort');
          setPassword(next);
          return redirect('/?m=password', { 'set-cookie': cookieHeader(makeSession(), SESSION_DAYS * 86_400) });
        }
        case '/pair':
          await onPair((form.get('phone') || '').replace(/\D/g, ''));
          return redirect('/?m=paired');
        case '/unlink':
          await onUnlink();
          return redirect('/?m=unlinked');
        case '/contact': {
          const err = await saveContact({ ...Object.fromEntries(['phone', 'name', 'projects', 'mode', 'notes'].map((k) => [k, form.get(k) || ''])), locationOk: form.get('locationOk') === 'on' });
          return err ? send(400, await dashboard(await withQr(), null, [err])) : redirect('/?m=contact');
        }
        case '/contact-delete':
          await deleteContact(form.get('id') || '');
          return redirect('/?m=contactdel');
        case '/project': {
          const err = await saveProject({ name: form.get('name'), aliases: form.get('aliases'), notes: form.get('notes') });
          return err ? send(400, await dashboard(await withQr(), null, [err])) : redirect('/?m=project');
        }
        case '/project-delete':
          await deleteProject(form.get('name') || '');
          return redirect('/?m=projectdel');
        case '/style-rebuild':
          return redirect((await refreshStyleProfile(true).catch(() => null)) ? '/?m=style' : '/?m=stylefail');
        case '/draft': {
          const out = await onDraft(Number(form.get('id')), form.get('action'), (form.get('text') || '').replace(/\r\n/g, '\n'));
          lastDraftResult = out;
          return redirect('/?m=draft');
        }
        default:
          return send(404, 'not found');
      }
    } catch (err) {
      console.error('http error', err?.message || err);
      if (!res.headersSent) send(500, 'error');
    }
  });
  server.listen(port, () => console.log(`dashboard on :${port}`));
  return server;
}
