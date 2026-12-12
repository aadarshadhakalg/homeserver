// Dashboard: sign-in, WhatsApp linking (QR / pairing code), live settings, AI test.
// Anyone signed in here can link their own WhatsApp or read the reply prompts, so every page
// except /login and /healthz needs a session, and every POST must come from this site.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import { keyState, keyStatus, lastAiError, lastAiModel, llmEnabled, refreshStyleProfile, suggestProfile, testReply, usage, wakeKey } from './brain.mjs';
import { PROVIDERS, listModels, pickModel } from './providers.mjs';
import { push, pushStatus, registerDevice } from './push.mjs';
import { getDraft, recentDrafts } from './drafts.mjs';
import {
  deleteContact, deleteGroup, deleteProject, recentMessages, saveContactProfile, listContacts, listGroups, listProjects, saveGroup, memoryConfigured, memoryProjects, memoryStatus, messageCounts, saveContact, saveFact, saveProject,
} from './memory.mjs';
import { countingSince, dailyReplies, recentReplies } from './replies.mjs';
import { exportPath, pairsForChats, styleProfile, styleStats } from './style.mjs';
import { clearLocation, lastLocation, setLocation } from './location.mjs';
import {
  FIELDS, aiKeys, checkPassword, clearApiKey, setAiKeys, loginConfigured, passwordFingerprint, setPassword, setSwitch, settings, updateFromForm,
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
:root{--bg:#0a0a0a;--panel:#141414;--panel2:#1b1b1b;--line:#262626;--line2:#333;--text:#ededed;--sub:#a1a1a1;--faint:#6b6b6b;
--accent:#22c55e;--accentInk:#04210f;--bar:#338ced;--red:#ef4444;--amber:#f59e0b;--radius:14px}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
h1{font-size:1.35rem;margin:0;font-weight:650;letter-spacing:-.01em}h2{font-size:.95rem;margin:0 0 .9rem;font-weight:600}
h3{font-size:.8rem;margin:1.2rem 0 .5rem;color:var(--sub);text-transform:uppercase;letter-spacing:.06em;font-weight:600}
p{margin:.4rem 0}p,pre,.reply,label,td{overflow-wrap:anywhere}
.app{display:grid;grid-template-columns:232px 1fr;min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:.2rem;padding:1.2rem .8rem;border-right:1px solid var(--line);background:#0d0d0d}
.brand{display:flex;align-items:center;gap:.6rem;padding:.2rem .6rem 1.2rem;font-weight:650}
.brand .dot{width:30px;height:30px;border-radius:9px;background:var(--panel2);display:grid;place-items:center;border:1px solid var(--line2)}
.nav a{display:flex;align-items:center;gap:.65rem;padding:.5rem .65rem;border-radius:9px;color:var(--sub);font-weight:500}
.nav a:hover{background:var(--panel);color:var(--text);text-decoration:none}.nav a.on{background:var(--panel2);color:var(--text)}
.nav .ic{width:1.1rem;text-align:center;opacity:.9}.nav .badge{margin-left:auto;font-size:.72rem;background:var(--line2);color:var(--text);border-radius:99px;padding:0 .45rem;min-width:1.3rem;text-align:center}
.nav .badge.hot{background:var(--accent);color:var(--accentInk);font-weight:700}
.side .foot{margin-top:auto;padding:.6rem;border-top:1px solid var(--line)}
.content{min-width:0;padding:1.4rem 2rem 3rem;max-width:1280px}
.bar{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin:0 0 1.2rem;flex-wrap:wrap}
.chips{display:flex;gap:.45rem;flex-wrap:wrap}
.chip{display:inline-flex;align-items:center;gap:.4rem;font-size:.78rem;padding:.25rem .65rem;border-radius:99px;background:var(--panel);border:1px solid var(--line);color:var(--sub)}
.chip i{width:7px;height:7px;border-radius:50%;background:var(--faint);display:inline-block}.chip.ok i{background:var(--accent)}.chip.bad i{background:var(--red)}.chip.warn i{background:var(--amber)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:1.15rem 1.2rem;margin:0 0 1rem;min-width:0}
.card .head{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;margin:0 0 .8rem}.card .head h2{margin:0}
.grid{display:grid;gap:1rem}.g2{grid-template-columns:repeat(2,minmax(0,1fr))}.g3{grid-template-columns:repeat(3,minmax(0,1fr))}.g21{grid-template-columns:minmax(0,2fr) minmax(0,1fr)}.grid>.card{margin:0}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1rem;margin:0 0 1rem}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:1rem 1.1rem;color:var(--text);display:block}
a.kpi:hover{border-color:var(--line2);text-decoration:none}
.kpi .k{font-size:.78rem;color:var(--sub);display:flex;justify-content:space-between}.kpi .v{font-size:1.9rem;font-weight:650;letter-spacing:-.02em;margin:.2rem 0 .1rem;font-variant-numeric:tabular-nums;line-height:1.15}
.kpi .v.s{font-size:1.15rem;line-height:1.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kpi .d{font-size:.78rem;color:var(--faint)}
.chart{position:relative}.chart svg{display:block;width:100%;height:auto;overflow:visible}
.chart .gl{stroke:var(--line);stroke-width:1}.chart .ax{fill:var(--faint);font-size:11px}.chart .lbl{fill:var(--text);font-size:11px;font-weight:600}
.chart .b{fill:var(--bar)}.chart .hit{fill:transparent;cursor:default}.chart .hit:hover+.b,.chart g:hover .b{opacity:.85}
.tip{position:absolute;pointer-events:none;background:#000;border:1px solid var(--line2);border-radius:9px;padding:.45rem .6rem;font-size:.78rem;white-space:nowrap;transform:translate(-50%,-100%);display:none;z-index:2}
.tip b{display:block;font-size:.85rem}
details.tbl summary{cursor:pointer;color:var(--sub);font-size:.8rem;margin-top:.6rem}
table{width:100%;border-collapse:collapse;font-size:.85rem}th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--line)}th{color:var(--sub);font-weight:500}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
label{display:block;font-size:.83rem;margin:.9rem 0 .3rem;color:#cfcfcf}.help{font-size:.78rem;color:var(--faint);margin:.25rem 0 0}
input[type=text],input[type=password],input[type=number],select,textarea{width:100%;background:var(--bg);color:var(--text);border:1px solid var(--line2);border-radius:9px;padding:.55rem .7rem;font:inherit}
textarea{min-height:9rem;font-size:.85rem;line-height:1.45}textarea.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem}
::placeholder{color:#555}
input:focus,textarea:focus,select:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
.check{display:flex;gap:.6rem;align-items:flex-start;margin:.9rem 0 0;padding:.65rem .75rem;border:1px solid var(--line);border-radius:10px;background:var(--bg)}
.check input{width:1.05rem;height:1.05rem;margin:.15rem 0 0;accent-color:var(--accent)}.check label{margin:0;color:var(--text)}.check+.help{margin:.3rem .2rem 0}
button{font:inherit;font-weight:600;border:0;border-radius:9px;padding:.55rem 1rem;cursor:pointer;background:var(--accent);color:var(--accentInk)}
button:hover{filter:brightness(1.08)}button.ghost{background:var(--panel2);color:var(--text);border:1px solid var(--line2)}
button.danger{background:transparent;color:#fca5a5;border:1px solid #4c1d1d}button.danger:hover{background:#2a0f0f}button.sm{padding:.3rem .65rem;font-size:.8rem}
.row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-top:1rem}.row input{flex:1;min-width:0}
.msg{padding:.7rem 1rem;border-radius:10px;margin:0 0 1rem;border:1px solid}.ok{background:#052e16;color:#bbf7d0;border-color:#14532d}.err{background:#2a0a0a;color:#fecaca;border-color:#5b1616}
.qr{width:100%;max-width:260px;background:#fff;border-radius:12px;padding:8px;display:block}.muted{color:var(--faint);font-size:.83rem}
code.pair{font-size:1.7rem;letter-spacing:.3rem;color:#facc15}
.pill{display:inline-block;padding:.08rem .55rem;border-radius:99px;font-size:.74rem;background:var(--panel2);border:1px solid var(--line2);color:var(--sub);vertical-align:1px}
.pill.on{background:#052e16;border-color:#14532d;color:#86efac}.pill.off{background:#2a0a0a;border-color:#5b1616;color:#fca5a5}
pre{white-space:pre-wrap;margin:.5rem 0 0;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:.7rem .8rem;font-size:.83rem}
.reply{border-top:1px solid var(--line);padding:.75rem 0}.reply:first-child{border-top:0;padding-top:0}.reply .meta{font-size:.78rem;color:var(--faint)}.reply .meta b{color:var(--text);font-weight:600}
.reply .in{color:var(--sub);margin:.3rem 0 0}.reply .out{margin:.2rem 0 0}.replies{max-height:34rem;overflow-y:auto;padding-right:.3rem}
.reply .row{margin-top:.55rem}.person{display:flex;gap:.75rem;align-items:flex-start}.av{flex:none;width:34px;height:34px;border-radius:50%;background:var(--panel2);border:1px solid var(--line2);display:grid;place-items:center;font-weight:650;font-size:.85rem;color:var(--sub)}
.person .body{flex:1;min-width:0}.empty{color:var(--faint);padding:1.2rem 0;text-align:center}
.keyrow{display:flex;gap:.8rem}.keyrow .kn{flex:none;width:26px;height:26px;border-radius:8px;background:var(--panel2);border:1px solid var(--line2);display:grid;place-items:center;font-size:.8rem;color:var(--sub)}.keyrow .body{flex:1;min-width:0}button:disabled{opacity:.35;cursor:default}
.members{display:flex;flex-wrap:wrap;gap:.4rem}.mem{display:inline-flex;align-items:center;gap:.4rem;margin:0;padding:.35rem .65rem;border:1px solid var(--line2);border-radius:99px;background:var(--bg);font-size:.82rem;cursor:pointer}.mem input{accent-color:var(--accent);margin:0}
.save{position:sticky;bottom:0;padding:.8rem 0;background:linear-gradient(transparent,var(--bg) 35%);display:flex;justify-content:flex-end;gap:.6rem;align-items:center}
.login{max-width:380px;margin:14vh auto 0;padding:0 1rem}.login h1{margin:0 0 1rem}
.js .view{display:none}.js .view.on{display:block}
@media (max-width:1100px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.g3{grid-template-columns:1fr 1fr}}
@media (max-width:820px){
.app{display:block}.side{position:sticky;z-index:5;height:auto;flex-direction:row;align-items:center;padding:.5rem;border-right:0;border-bottom:1px solid var(--line);overflow-x:auto}
.brand{padding:0 .4rem 0 .2rem}.brand span{display:none}.nav{display:flex;gap:.15rem}.nav a{white-space:nowrap;padding:.45rem .6rem}.side .foot{margin:0 0 0 auto;border:0;padding:0 .2rem}
.content{padding:1rem .75rem 2.5rem}.g2,.g3,.g21{grid-template-columns:1fr}.card{padding:1rem .9rem}
input[type=text],input[type=password],input[type=number],select,textarea{font-size:16px}.replies{max-height:none}}
@media (max-width:480px){.kpis{gap:.6rem}.kpi{padding:.8rem}.kpi .v{font-size:1.5rem}.nav .lbl{display:none}.nav a.on .lbl{display:inline}}`;

const page = (title, body, script = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="dark">
<title>${esc(title)}</title><script>document.documentElement.classList.add('js')</script><style>${CSS}</style></head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;

const loginPage = (error) => page('Sign in · Aadarsha bot', `<div class="login"><h1>🤖 आदर्शको बोट</h1>
${error ? `<div class="msg err">${esc(error)}</div>` : ''}
<form class="card" method="post" action="/login">
<label for="u">Username</label><input id="u" name="user" type="text" autocomplete="username" required autofocus>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button style="width:100%">Sign in</button></div></form></div>`);

const FLASH = {
  saved: ['ok', 'Settings saved. They apply right away.'],
  password: ['ok', 'Password changed. Other devices are signed out.'],
  keycleared: ['ok', 'All AI keys removed. The bot now uses built-in lines.'],
  keyadded: ['ok', 'Key added and checked. It is tried after the ones above it.'],
  keyupdated: ['ok', 'AI keys updated.'],
  unlinked: ['ok', 'WhatsApp unlinked. Scan the new QR to link again.'],
  paired: ['ok', 'Pairing code requested. It appears in the WhatsApp card.'],
  pwshort: ['err', 'New password must be at least 10 characters, and both boxes must match.'],
  pwwrong: ['err', 'Current password is wrong.'],
  contact: ['ok', 'Contact saved.'],
  contactdel: ['ok', 'Contact and their stored messages deleted.'],
  group: ['ok', 'Group saved.'],
  pushed: ['ok', 'Test alert sent to your phone.'],
  suggested: ['ok', 'Profile guessed from the chat. Check it under the contact and apply it if it is right.'],
  groupdel: ['ok', 'Group deleted. Its members are still contacts.'],
  project: ['ok', 'Project saved.'],
  projectdel: ['ok', 'Project deleted.'],
  style: ['ok', 'Style summary rebuilt from your latest replies.'],
  stylefail: ['err', 'Could not rebuild the summary: it needs 10+ of your replies and a working Gemini key.'],
};

let lastTest = null;
const suggestions = new Map(); // contact id -> last profile guess, shown until applied or replaced

// Guesses a contact's profile from the stored chat (FalkorDB) or, failing that, his replies in
// the style dataset for their numbers.
async function learnProfile(id) {
  const c = (await listContacts()).find((x) => x.id === id);
  if (!c) return { error: 'Contact not found.' };
  let lines = (await recentMessages(c.id, 80)).map((m) => ({ fromMe: m.fromMe, text: m.text }));
  if (lines.filter((l) => l.fromMe).length < 3) {
    lines = pairsForChats(c.phones.map((p) => `${p}@s.whatsapp.net`), 40).flatMap((p) => [
      ...(p.ctx || []).map((x) => ({ fromMe: x.r !== 'them', text: x.t })),
      { fromMe: true, text: p.reply },
    ]);
  }
  const out = await suggestProfile({ name: c.name, lines });
  if (!out.error) suggestions.set(id, out);
  return out;
}
const REGISTER_LABEL = { hajur: 'hajur', tapai: 'tapai', timi: 'timi', ta: 'ta' };
let lastDraftResult = null;

const KIND = { personal: 'personal chat', group: 'group', command: 'command', memory: 'from memory', me: 'as you' };
const when = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
};
const initial = (name) => esc((String(name || '?').trim()[0] || '?').toUpperCase());
const card = (title, inner, extra = '') => `<section class="card"><div class="head"><h2>${title}</h2>${extra}</div>${inner}</section>`;

// 14 days of auto replies as thin bars. One series, so no legend; hover shows the day and the
// split by kind, the max and today are labelled, and the same numbers sit in a table below.
function activityChart() {
  const days = dailyReplies(14);
  const W = 720, H = 200, top = 22, bottom = 26, left = 30;
  const max = Math.max(...days.map((d) => d.total));
  const step = max <= 4 ? 1 : max <= 10 ? 2 : Math.ceil(max / 4 / 5) * 5;
  const yMax = Math.max(step * 2, step * Math.ceil(max / step));
  const plotH = H - top - bottom;
  const slot = (W - left) / days.length;
  const bw = Math.min(28, slot - 8);
  const y = (v) => top + plotH - (v / yMax) * plotH;
  const ticks = [];
  for (let v = 0; v <= yMax; v += step) ticks.push(v);
  const label = (d) => new Date(`${d.day}T00:00:00+05:45`).toLocaleDateString('en-GB', { timeZone: 'Asia/Kathmandu', day: 'numeric', month: 'short' });
  const maxIdx = max ? days.findIndex((d) => d.total === max) : -1;
  const bars = days.map((d, i) => {
    const x = left + i * slot + (slot - bw) / 2;
    const h = (d.total / yMax) * plotH;
    const r = Math.min(4, h / 2, bw / 2);
    // Rounded at the data end only, square on the baseline.
    const path = h > 0 ? `M${x},${top + plotH}V${top + plotH - h + r}Q${x},${top + plotH - h} ${x + r},${top + plotH - h}H${x + bw - r}Q${x + bw},${top + plotH - h} ${x + bw},${top + plotH - h + r}V${top + plotH}Z` : '';
    const split = Object.entries(d.kinds).map(([k, n]) => `${KIND[k] || k}: ${n}`).join(' · ');
    const showLabel = d.total > 0 && (i === maxIdx || i === days.length - 1);
    return `<g data-tip="${esc(label(d))}|${d.total} repl${d.total === 1 ? 'y' : 'ies'}|${esc(split)}">
<rect class="hit" x="${left + i * slot}" y="${top}" width="${slot}" height="${plotH}"></rect>${path ? `<path class="b" d="${path}"></path>` : ''}
${showLabel ? `<text class="lbl" x="${x + bw / 2}" y="${top + plotH - h - 6}" text-anchor="middle">${d.total}</text>` : ''}
${(days.length - 1 - i) % 2 === 0 ? `<text class="ax" x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${i === days.length - 1 ? 'Today' : esc(label(d))}</text>` : ''}</g>`;
  }).join('');
  const grid = ticks.map((v) => `<line class="gl" x1="${left}" x2="${W}" y1="${y(v)}" y2="${y(v)}"></line><text class="ax" x="${left - 8}" y="${y(v) + 4}" text-anchor="end">${v}</text>`).join('');
  const since = countingSince();
  const table = `<details class="tbl"><summary>Show as table</summary><table><tr><th>Day</th><th class="n">Replies</th><th>By kind</th></tr>${days.slice().reverse().map((d) => `<tr><td>${esc(d.day)}</td><td class="n">${d.total}</td><td class="muted">${esc(Object.entries(d.kinds).map(([k, n]) => `${KIND[k] || k} ${n}`).join(', '))}</td></tr>`).join('')}</table></details>`;
  return `<div class="chart" id="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Auto replies per day, last 14 days">${grid}${bars}</svg><div class="tip" id="tip"></div></div>
${since ? `<p class="muted">Counting since ${esc(since)}.</p>` : '<p class="muted">Counting starts with the next reply the bot sends.</p>'}${table}`;
}

function styleCard() {
  const st = styleStats();
  const p = styleProfile();
  const by = st.bySource;
  const mb = (st.bytes / 1048576).toFixed(1);
  const tiles = `<div class="kpis">
<div class="kpi"><div class="k">Your replies learned</div><div class="v">${st.replies}</div><div class="d">${by['draft-edited'] || 0} from edited drafts</div></div>
<div class="kpi"><div class="k">Sent as you</div><div class="v">${by['bot-auto'] || 0}</div><div class="d">by "Reply as me"</div></div>
<div class="kpi"><div class="k">Drafts skipped</div><div class="v">${by['draft-skipped'] || 0}</div><div class="d">counted as "not like me"</div></div>
<div class="kpi"><div class="k">Dataset</div><div class="v">${mb}<span class="muted"> MB</span></div><div class="d">${st.full ? 'full, no longer collecting' : 'of 200 MB'}</div></div></div>`;
  return `${tiles}<div class="grid g2">
${card('Learned summary', p.text ? `<p class="muted">${esc(when(p.at))} · from ${p.basedOn} replies</p><pre>${esc(p.text)}</pre>` : '<p class="empty">Built once 20+ of your replies are collected.</p>',
    '<form method="post" action="/style-rebuild"><button class="ghost sm">Rebuild now</button></form>')}
${card('How it learns', `<p class="muted">Every message you type, in personal chats and groups, is kept with the few lines before it. Chat ids are hashed; no phone numbers are stored. Until your own model is trained, the closest examples go into the prompt, with your notes from Settings › Sound like me on top.</p>
<div class="row"><a href="/style-export"><button class="ghost" type="button">Download dataset (JSONL)</button></a></div>`)}</div>`;
}

function repliesCard(limit) {
  const list = limit ? recentReplies().slice(0, limit) : recentReplies();
  if (!list.length) return '<p class="empty">No auto replies yet.</p>';
  return `<div class="replies">${list.map((r) => `<div class="reply">
<div class="meta">${esc(when(r.at))} · <span class="pill">${esc(KIND[r.kind] || r.kind)}</span> · <b>${esc(r.chat)}</b>${r.from && r.kind !== 'personal' ? ` · ${esc(r.from)}` : ''}</div>
<p class="in">↘ ${esc(r.incoming)}</p><p class="out">🤖 ${esc(r.reply)}</p></div>`).join('')}</div>`;
}

function draftsCard(onlyPending) {
  const list = (onlyPending ? recentDrafts().filter((d) => d.status === 'pending') : recentDrafts()).slice(0, 15);
  if (!list.length) return `<p class="empty">${onlyPending ? 'Nothing waiting for you.' : 'No drafts yet. They also arrive in your WhatsApp "Message yourself" chat.'}</p>`;
  return `<div class="replies">${list.map((d) => `<div class="reply">
<div class="meta">#${d.id} · ${esc(when(d.at))} · <b>${esc(d.contactName)}</b>${d.projects ? ` · ${esc(d.projects)}` : ''} · <span class="pill ${d.status === 'pending' ? 'on' : ''}">${esc(d.status)}</span></div>
<p class="in">↘ ${esc(d.incoming)}</p>
${d.status === 'pending'
    ? `<form method="post" action="/draft"><input type="hidden" name="id" value="${d.id}"><textarea name="text" style="min-height:5rem">${esc(d.text)}</textarea>
<div class="row"><button name="action" value="send">Send</button><button name="action" value="skip" class="ghost">Skip</button></div></form>`
    : `<p class="out">🤖 ${esc(d.sentText || d.text)}</p>`}</div>`).join('')}</div>`;
}

async function people() {
  const none = { contacts: [], projects: [], groups: [], counts: {} };
  if (!memoryConfigured()) return { ...none, error: 'FalkorDB is not configured (FALKORDB_HOST).' };
  try {
    const [contacts, projects, counts, groups] = await Promise.all([listContacts(), listProjects(), messageCounts(), listGroups()]);
    // Location permission can come from the contact or from any of their groups.
    const viaGroup = new Set(groups.filter((g) => g.locationOk).flatMap((g) => g.members));
    for (const c of contacts) c.seesLocation = c.locationOk || viaGroup.has(c.id);
    return { contacts, projects, counts, groups };
  } catch (err) {
    return { ...none, error: err?.message || String(err) };
  }
}

function contactsView(pp) {
  const status = pp.error ? `<div class="msg err">FalkorDB: ${esc(pp.error)}</div>`
    : memoryStatus.ok ? '' : `<div class="msg err">FalkorDB unreachable ${esc(memoryStatus.error || '')}</div>`;
  const contactRows = pp.contacts.map((c) => `<div class="reply person"><div class="av">${initial(c.name)}</div><div class="body">
<div><b>${esc(c.name || '(no name)')}</b> <span class="muted">${c.phones.length ? c.phones.map((p) => `+${esc(p)}`).join(', ') : 'matched by WhatsApp name'}</span></div>
<div class="meta"><span class="pill ${c.mode === 'auto' ? 'on' : ''}">${c.mode === 'auto' ? 'auto-send' : 'draft for me'}</span>${c.seesLocation ? ' <span class="pill on">📍 sees location</span>' : ''}${c.groups.map((g) => ` <span class="pill">👥 ${esc(g)}</span>`).join('')} · ${pp.counts[c.id] || 0} messages stored</div>
${c.relation || c.address || c.register || c.tone || c.gender || c.tags.length ? `<div class="meta" style="margin-top:.3rem">${[c.relation && `<b>${esc(c.relation)}</b>`, c.address && `you call them “${esc(c.address)}”`, c.register && `${esc(REGISTER_LABEL[c.register])}`, c.gender && esc(c.gender), c.tone && esc(c.tone), ...c.tags.map((t) => `#${esc(t)}`)].filter(Boolean).join(' · ')}</div>` : ''}
<p class="in">${esc(c.projects.join(', ') || 'No projects')}${c.notes ? ` · ${esc(c.notes)}` : ''}</p>
${(() => {
    const sg = suggestions.get(c.id);
    if (!sg) return '';
    return `<form method="post" action="/contact-profile" class="msg ok" style="margin:.6rem 0 0"><input type="hidden" name="id" value="${esc(c.id)}">
<b>Guessed from the chat</b> <span class="muted">(${Math.round(sg.confidence * 100)}% sure)</span><br>
${[sg.relation && `relation: ${esc(sg.relation)}`, sg.address && `you call them “${esc(sg.address)}”`, sg.register && `you say ${esc(sg.register)}`, sg.gender && esc(sg.gender), sg.tone && `tone: ${esc(sg.tone)}`].filter(Boolean).join(' · ') || 'nothing clear'}
${sg.why ? `<br><span class="muted">${esc(sg.why)}</span>` : ''}
${['relation', 'address', 'register', 'gender', 'tone'].map((k) => `<input type="hidden" name="${k}" value="${esc(sg[k] || c[k] || '')}">`).join('')}
<div class="row" style="margin-top:.5rem"><button class="sm">Apply</button></div></form>`;
  })()}
<div class="row"><button type="button" class="ghost sm" data-edit-contact="${esc(JSON.stringify({ phone: c.phone, phones: c.phones.slice(1).join(', '), name: c.name, projects: c.projects.join(', '), mode: c.mode, notes: c.notes, locationOk: c.locationOk, groups: c.groups.join(', '), relation: c.relation, address: c.address, register: c.register, gender: c.gender, tone: c.tone, tags: c.tags.join(', '), ring: c.ring }))}">Edit</button>
<form method="post" action="/contact-suggest" style="margin:0"><input type="hidden" name="id" value="${esc(c.id)}"><button class="ghost sm">Learn from chat</button></form>
<form method="post" action="/contact-delete" style="margin:0"><input type="hidden" name="id" value="${esc(c.id)}"><button class="danger sm">Delete contact and messages</button></form></div></div></div>`).join('');
  const groupRows = pp.groups.map((g) => {
    const members = pp.contacts.filter((c) => g.members.includes(c.id));
    return `<div class="reply person"><div class="av">👥</div><div class="body">
<div><b>${esc(g.name)}</b> <span class="muted">· ${members.length + g.numbers.length} ${members.length + g.numbers.length === 1 ? 'person' : 'people'}</span></div>
<div class="meta">${g.locationOk ? '<span class="pill on">📍 sees location</span> · ' : ''}${esc([...members.map((c) => c.name || `+${c.phone}`), ...g.numbers.map((n) => n.name || `+${n.phone}`)].join(', ') || 'No members yet')}</div>
${g.projects.length || g.notes ? `<p class="in">${esc(g.projects.join(', '))}${g.projects.length && g.notes ? ' · ' : ''}${esc(g.notes)}</p>` : ''}
<div class="row"><button type="button" class="ghost sm" data-edit-group="${esc(JSON.stringify({ name: g.name, projects: g.projects.join(', '), notes: g.notes, locationOk: g.locationOk, members: g.members, relation: g.relation, register: g.register, tone: g.tone, ring: g.ring, numbers: g.numbers.map((n) => (n.name ? `${n.name}, ${n.phone}` : n.phone)).join('\n') }))}">Edit</button>
<form method="post" action="/group-delete" style="margin:0"><input type="hidden" name="name" value="${esc(g.name)}"><button class="danger sm">Delete group</button></form></div></div></div>`;
  }).join('');
  const projectRows = pp.projects.map((p) => `<div class="reply">
<div><b>${esc(p.name)}</b> <span class="muted">· ${p.contacts} contact${p.contacts === 1 ? '' : 's'}</span></div>
<div class="meta">Reads memory projects: ${esc(p.aliases || p.name.toLowerCase())}</div>
${p.notes ? `<p class="in">${esc(p.notes)}</p>` : ''}
<form method="post" action="/project-delete" class="row"><input type="hidden" name="name" value="${esc(p.name)}"><button class="danger sm">Delete project</button></form></div>`).join('');
  return `${status}<div class="grid g2">
${card(`Contacts <span class="muted">${pp.contacts.length}</span>`, `<div class="replies">${contactRows || '<p class="empty">No contacts yet.</p>'}</div>`)}
${card('Add or update a contact', `<form method="post" action="/contact">
<label for="c_phone">Main phone (country code + number)</label><input id="c_phone" name="phone" type="text" inputmode="numeric" placeholder="9779812345678">
<label for="c_phones">Other numbers (comma separated)</label><input id="c_phones" name="phones" type="text" inputmode="tel" placeholder="9779841234567, 9779801234567">
<p class="help">Every number of the same person: messages from any of them go to this one contact.</p>
<label for="c_name">Name (if no phone: their WhatsApp name, exactly)</label><input id="c_name" name="name" type="text" placeholder="Pradeep Gurung">
<label for="c_projects">Projects (comma separated)</label><input id="c_projects" name="projects" type="text" placeholder="Beema365, Beemasamiti">
<label for="c_mode">When they ask about a project</label><select id="c_mode" name="mode"><option value="draft">Send me a draft to approve</option><option value="auto">Auto-send the reply</option></select>
<p class="help">Auto-send only works for contacts with a phone number, and only when the answer is in memory; otherwise you get a draft.</p>
<h3>How you talk to them</h3><div class="grid g2">
<div><label for="c_relation">Relationship</label><input id="c_relation" name="relation" type="text" placeholder="brother, mother, client…"></div>
<div><label for="c_address">You call them</label><input id="c_address" name="address" type="text" placeholder="dai, bhai, mamu, sir…"></div>
<div><label for="c_register">You say "you" as</label><select id="c_register" name="register"><option value="">Let the AI judge</option><option value="hajur">hajur (most respectful)</option><option value="tapai">tapai (polite)</option><option value="timi">timi (familiar)</option><option value="ta">ta (very close)</option></select></div>
<div><label for="c_gender">Gender</label><select id="c_gender" name="gender"><option value="">Not set</option><option value="male">Male</option><option value="female">Female</option><option value="other">Other</option></select></div></div>
<label for="c_tone">Tone</label><input id="c_tone" name="tone" type="text" placeholder="short and playful, teasing / formal and brief">
<label for="c_tags">Tags (comma separated)</label><input id="c_tags" name="tags" type="text" placeholder="family, elder, close">
<label for="c_groups">Groups (comma separated)</label><input id="c_groups" name="groups" type="text" list="groupnames" placeholder="Family">
<datalist id="groupnames">${pp.groups.map((g) => `<option value="${esc(g.name)}">`).join('')}</datalist>
<p class="help">A new name creates the group. Members get the group's projects, notes and location permission too.</p>
<div class="check"><input type="checkbox" id="c_ring" name="ring"><label for="c_ring">Ring me for their decisions<span class="help" style="display:block">When they ask something only you can decide, the phone app rings full screen with reply options.</span></label></div>
<div class="check"><input type="checkbox" id="c_loc" name="locationOk"><label for="c_loc">Can see my location<span class="help" style="display:block">The bot tells them the place when they ask where you are.</span></label></div>
<label for="c_notes">Notes about this contact (the AI sees these)</label><textarea id="c_notes" name="notes" style="min-height:5rem" placeholder="Client contact at ... Prefers Roman Nepali."></textarea>
<div class="row"><button>Save contact</button></div></form>`)}
${card(`Groups <span class="muted">${pp.groups.length}</span>`, `<div class="replies">${groupRows || '<p class="empty">No groups yet. Make one like "Family" and add people to it.</p>'}</div>`)}
${card('Add or update a group', `<form method="post" action="/group">
<label for="g_name">Group name</label><input id="g_name" name="name" type="text" placeholder="Family" required>
<label>Members</label>${pp.contacts.length ? `<div class="members">${pp.contacts.map((c) => `<label class="mem"><input type="checkbox" name="members" value="${esc(c.id)}"> ${esc(c.name || `+${c.phone}`)}</label>`).join('')}</div>` : '<p class="muted">Add contacts first, then pick them here.</p>'}
<label for="g_numbers">Numbers not saved as contacts (one per line: name, number)</label><textarea id="g_numbers" name="numbers" style="min-height:5rem" placeholder="Mamu, 9779800000000&#10;Buwa, 9779811111111"></textarea>
<p class="help">They get the group's settings too, without being contacts of their own.</p>
<div class="grid g3"><div><label for="g_relation">Relationship</label><input id="g_relation" name="relation" type="text" placeholder="family"></div>
<div><label for="g_register">You say "you" as</label><select id="g_register" name="register"><option value="">Let the AI judge</option><option value="hajur">hajur</option><option value="tapai">tapai</option><option value="timi">timi</option><option value="ta">ta</option></select></div>
<div><label for="g_tone">Tone</label><input id="g_tone" name="tone" type="text" placeholder="casual, warm"></div></div>
<p class="help">A person's own settings win; the group fills in what they don't have.</p>
<label for="g_projects">Projects for everyone in it (comma separated)</label><input id="g_projects" name="projects" type="text" placeholder="">
<div class="check"><input type="checkbox" id="g_ring" name="ring"><label for="g_ring">Ring me for their decisions</label></div>
<div class="check"><input type="checkbox" id="g_loc" name="locationOk"><label for="g_loc">Everyone in it can see my location</label></div>
<label for="g_notes">Notes the AI sees for everyone in it</label><textarea id="g_notes" name="notes" style="min-height:5rem" placeholder="My family. Reply casually in Nepali."></textarea>
<div class="row"><button>Save group</button></div></form>`)}
${card(`Projects <span class="muted">${pp.projects.length}</span>`, `<div class="replies">${projectRows || '<p class="empty">No projects yet.</p>'}</div>`)}
${card('Add or update a project', `<form method="post" action="/project">
<label for="p_name">Project name</label><input id="p_name" name="name" type="text" placeholder="Beema365" required>
<label for="p_aliases">Memory graph projects to read (comma separated)</label><input id="p_aliases" name="aliases" type="text" placeholder="beemasamiti, beema-api">
<p class="help">Names of Project nodes in your FalkorDB "memory" graph. Their active facts (except debugging gotchas) are given to the AI.</p>
<label for="p_notes">What the bot may tell contacts about it</label><textarea id="p_notes" name="notes" style="min-height:7rem" placeholder="Status, timelines, prices you've already agreed, who to contact..."></textarea>
<div class="row"><button>Save project</button></div></form>`)}</div>`;
}

function statusCard(state) {
  if (state.status === 'connected') {
    return `<p><span class="pill on">connected</span> as <b>+${esc((state.me || '').split('@')[0])}</b></p>
<form method="post" action="/unlink" class="row"><button class="danger">Unlink WhatsApp</button></form>`;
  }
  return `<p><span class="pill off">${esc(state.status)}</span></p>
${state.qrImg ? `<p>WhatsApp Business → Settings → <b>Linked devices</b> → <b>Link a device</b>, then scan:</p><img class="qr" src="${state.qrImg}" alt="WhatsApp QR code">` : ''}
${state.pairingCode ? `<p>Or enter this code on your phone (Link with phone number instead):</p><code class="pair">${esc(state.pairingCode)}</code>` : ''}
<form method="post" action="/pair" class="row"><input name="phone" type="text" inputmode="numeric" placeholder="9779812345678" required><button class="ghost">Get pairing code</button></form>
<p class="muted">Pairing code: country code + number, digits only. This card refreshes itself.</p>`;
}

function field(f, s) {
  const v = s[f.key];
  const help = f.help ? `<p class="help">${esc(f.help)}</p>` : '';
  const id = `f_${f.key}`;
  switch (f.type) {
    case 'bool':
      return `<div class="check"><input type="checkbox" id="${id}" name="${f.key}" ${v ? 'checked' : ''}><label for="${id}">${esc(f.label)}${f.help ? `<span class="help" style="display:block">${esc(f.help)}</span>` : ''}</label></div>`;
    case 'secret':
      return `<label for="${id}">${esc(f.label)} ${v ? `<span class="pill on">set · …${esc(String(v).slice(-4))}</span>` : '<span class="pill off">not set</span>'}</label>
<input id="${id}" name="${f.key}" type="password" autocomplete="off" placeholder="${v ? 'Leave empty to keep the current key' : 'Paste a key'}">${help}`;
    case 'select':
      return `<label for="${id}">${esc(f.label)}</label><select id="${id}" name="${f.key}">${f.options.map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>${help}`;
    case 'number':
      return `<label for="${id}">${esc(f.label)}</label><input id="${id}" name="${f.key}" type="number" min="${f.min}" max="${f.max}" value="${esc(v)}" required>${help}`;
    case 'prompt':
      return `<label for="${id}">${esc(f.label)}</label><textarea class="mono" id="${id}" name="${f.key}" spellcheck="false">${esc(v)}</textarea>${help || '<p class="help">Clear the box to restore the default.</p>'}`;
    default:
      return `<label for="${id}">${esc(f.label)}</label><input id="${id}" name="${f.key}" type="text" value="${esc(v)}">${help}`;
  }
}

const VIEWS = [
  ['overview', '◫', 'Overview'],
  ['drafts', '✎', 'Drafts'],
  ['replies', '↩', 'Replies'],
  ['contacts', '☺', 'Contacts'],
  ['style', '✦', 'Your style'],
  ['location', '⌖', 'Location'],
  ['ai', '◇', 'AI'],
  ['whatsapp', '◉', 'WhatsApp'],
  ['settings', '⚙', 'Settings'],
];

async function dashboard(state, flash, errors) {
  const s = settings();
  const groups = [...new Set(FIELDS.filter((f) => !f.hidden).map((f) => f.group))];
  const u = usage();
  const k = keyStatus();
  const pp = await people();
  const pending = recentDrafts().filter((d) => d.status === 'pending').length;
  const days = dailyReplies(14);
  const today = days.at(-1).total;
  const week = days.slice(-7).reduce((a, d) => a + d.total, 0);
  const lastWeek = days.slice(0, 7).reduce((a, d) => a + d.total, 0);
  const st = styleStats();
  const loc = lastLocation();
  const connected = state.status === 'connected';
  const [kind, text] = flash === 'draft' && lastDraftResult ? [lastDraftResult.startsWith('✅') || lastDraftResult.startsWith('🗑') ? 'ok' : 'err', lastDraftResult] : FLASH[flash] || [];
  const badge = { drafts: pending ? `<span class="badge hot">${pending}</span>` : '', contacts: pp.contacts.length ? `<span class="badge">${pp.contacts.length}</span>` : '' };

  const aiChip = !llmEnabled() ? '<span class="chip bad"><i></i>AI off</span>'
    : k.resting === k.total ? '<span class="chip bad"><i></i>All AI keys resting</span>'
      : lastAiError ? '<span class="chip warn"><i></i>AI: last call failed</span>' : '<span class="chip ok"><i></i>AI ready</span>';
  const chips = `<div class="chips"><span class="chip ${connected ? 'ok' : 'bad'}"><i></i>WhatsApp ${connected ? 'connected' : esc(state.status)}</span>
${aiChip}<span class="chip ${pp.error || !memoryStatus.ok ? 'bad' : 'ok'}"><i></i>FalkorDB</span></div>`;

  const delta = week - lastWeek;
  const overview = `<div class="kpis">
<a class="kpi" href="#replies"><div class="k">Auto replies today</div><div class="v">${today}</div><div class="d">${week} in 7 days${lastWeek || week ? ` · ${delta >= 0 ? '+' : '−'}${Math.abs(delta)} vs the week before` : ''}</div></a>
<a class="kpi" href="#drafts"><div class="k">Drafts waiting</div><div class="v">${pending}</div><div class="d">${pending ? 'need your OK' : 'all clear'}</div></a>
<a class="kpi" href="#ai"><div class="k">AI calls this hour</div><div class="v">${u.usedThisHour}<span class="muted"> / ${s.maxLlmPerHour}</span></div><div class="d">${k.total} key${k.total === 1 ? '' : 's'}${k.resting ? `, ${k.resting} resting` : ''}</div></a>
<a class="kpi" href="#location"><div class="k">Where you are</div><div class="v s">${loc ? `📍 ${esc(loc.place)}` : '—'}</div><div class="d">${loc ? esc(ago(loc.at)) : 'turn on in the phone app'}</div></a></div>
<div class="grid g21">
${card('Auto replies, last 14 days', activityChart())}
${card('At a glance', `<table>
<tr><td>Contacts</td><td class="n">${pp.contacts.length}</td></tr>
<tr><td>Can see your location</td><td class="n">${pp.contacts.filter((c) => c.seesLocation).length + new Set(pp.groups.filter((g) => g.locationOk).flatMap((g) => g.numbers.map((n) => n.phone))).size}</td></tr>
<tr><td>Groups</td><td class="n">${pp.groups.length}</td></tr>
<tr><td>Projects</td><td class="n">${pp.projects.length}</td></tr>
<tr><td>Your replies learned</td><td class="n">${st.replies}</td></tr>
<tr><td>Reply as me</td><td class="n">${s.meReplies ? '<span class="pill on">on</span>' : '<span class="pill">off</span>'}</td></tr>
<tr><td>Away replies</td><td class="n">${s.dmAway ? '<span class="pill on">on</span>' : '<span class="pill">off</span>'}</td></tr>
<tr><td>Location replies</td><td class="n">${s.locationReplies ? '<span class="pill on">on</span>' : '<span class="pill">off</span>'}</td></tr>
</table>`)}</div>
<div class="grid g2">
${card('Waiting for you', draftsCard(true), '<a href="#drafts">All drafts</a>')}
${card('Latest replies', repliesCard(6), '<a href="#replies">All replies</a>')}</div>`;

  const keys = aiKeys();
  const keyRows = keys.map((key, i) => {
    const st = keyState(key.id);
    const prov = PROVIDERS[key.provider]?.label || key.provider;
    const models = [...new Set([key.model, ...(key.models || []), ...(PROVIDERS[key.provider]?.prefer || [])].filter(Boolean))];
    const state = key.on === false ? '<span class="pill">off</span>'
      : st.restingUntil ? `<span class="pill off">resting until ${esc(when(st.restingUntil))}</span>`
        : st.lastOk ? '<span class="pill on">working</span>' : '<span class="pill">not used yet</span>';
    return `<div class="reply keyrow"><div class="kn">${i + 1}</div><div class="body">
<div><b>${esc(prov)}</b> <span class="muted">…${esc(key.key.slice(-4))}${key.label ? ` · ${esc(key.label)}` : ''}</span> ${state} <span class="muted">· ${st.ok}/${st.calls} calls ok</span></div>
<form method="post" action="/ai-key" class="row" style="margin-top:.5rem"><input type="hidden" name="id" value="${esc(key.id)}">
<select name="model" style="flex:1;min-width:12rem">${models.map((m) => `<option ${m === key.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>
<button class="ghost sm" name="action" value="model">Use model</button>
<button class="ghost sm" name="action" value="up" ${i === 0 ? 'disabled' : ''} title="Try earlier">↑</button>
<button class="ghost sm" name="action" value="down" ${i === keys.length - 1 ? 'disabled' : ''} title="Try later">↓</button>
<button class="ghost sm" name="action" value="toggle">${key.on === false ? 'Turn on' : 'Turn off'}</button>
<button class="ghost sm" name="action" value="refresh" title="Reload the model list from the provider">⟳</button>
<button class="danger sm" name="action" value="remove">Remove</button></form>
${st.lastError ? `<p class="muted" style="margin-top:.4rem">Last error: ${esc(st.lastError)}</p>` : ''}</div></div>`;
  }).join('');
  const ai = `${card(`AI keys <span class="muted">${keys.length}</span>`, `<p class="muted" style="margin-top:0">Tried top to bottom. When one fails (out of quota, bad key, down) the same message goes straight to the next. Mix providers freely.</p>
<div>${keyRows || '<p class="empty">No keys yet. Add one below; without any, the bot uses its built-in lines.</p>'}</div>
<form method="post" action="/ai-key-add"><h3>Add a key</h3><div class="grid g3">
<div><label for="k_p">Provider</label><select id="k_p" name="provider">${Object.entries(PROVIDERS).map(([id, p]) => `<option value="${id}">${esc(p.label)}</option>`).join('')}</select></div>
<div><label for="k_k">API key</label><input id="k_k" name="key" type="password" autocomplete="off" required placeholder="Paste the key"></div>
<div><label for="k_l">Label (optional)</label><input id="k_l" name="label" type="text" placeholder="personal, work…"></div></div>
<p class="help">The key is checked by listing its models; the best fast one is picked and you can change it after. Keys stay in the bot's settings file and are only sent to their own provider.</p>
<div class="row"><button>Add key</button>${keys.length ? '<button class="danger" formaction="/clear-key" formnovalidate>Remove all keys</button>' : ''}</div></form>`)}
<div class="grid g2">
${card('Usage', `<table>
<tr><td>Status</td><td class="n">${llmEnabled() ? '<span class="pill on">on</span>' : '<span class="pill off">off, using built-in lines</span>'}</td></tr>
<tr><td>Keys in use</td><td class="n">${k.total}${k.resting ? ` <span class="pill off">${k.resting} resting</span>` : ''}</td></tr>
<tr><td>Calls this hour</td><td class="n">${u.usedThisHour} / ${s.maxLlmPerHour}</td></tr>
<tr><td>Last answered by</td><td class="n">${esc(lastAiModel || '—')}</td></tr></table>
${lastAiError ? `<p class="muted" style="margin-top:.8rem">Last error: ${esc(lastAiError)}</p>` : ''}
<p class="muted" style="margin-top:.8rem">Hourly limit, timeout and thinking level (Gemini only) are in <a href="#settings">Settings › AI</a>.</p>`)}
${card('Phone alerts', (() => {
    const ps = pushStatus();
    return `<table><tr><td>Push</td><td class="n">${ps.configured ? '<span class="pill on">set up</span>' : '<span class="pill off">no Firebase key yet</span>'}</td></tr>
<tr><td>Phones registered</td><td class="n">${ps.devices}</td></tr></table>
${ps.lastError ? `<p class="muted" style="margin-top:.6rem">Last error: ${esc(ps.lastError)}</p>` : ''}
<p class="muted" style="margin-top:.6rem">When someone you saved asks something only you can decide, the app alerts you with reply options. Family and people marked "ring me" ring full screen.</p>
<form method="post" action="/push-test" class="row"><button class="ghost sm" name="ring" value="1">Test full-screen ring</button><button class="ghost sm" name="ring" value="0">Test quiet alert</button></form>`;
  })())}
${card('Try a reply', `<form method="post" action="/test" class="row" style="margin-top:0"><input name="sample" type="text" value="${esc(lastTest?.sample || 'k cha dai?')}"><button class="ghost">Test</button></form>
${lastTest ? `<pre>${lastTest.text ? esc(lastTest.text) : `No AI reply${lastTest.error ? `: ${esc(lastTest.error)}` : ' (no key or hourly limit reached)'}`}</pre><p class="muted">${lastTest.ms} ms${lastTest.model ? ` · ${esc(lastTest.model)}` : ''}</p>` : '<p class="muted">Sends a sample message through the away-reply prompt, using the first working key.</p>'}`)}</div>`;

  const location = `<div class="grid g2">
${card('Last place', loc ? `<div class="kpi" style="border:0;padding:0"><div class="v">📍 ${esc(loc.place)}</div><div class="d">${loc.area ? `${esc(loc.area)} · ` : ''}${esc(when(loc.at))} (${esc(ago(loc.at))})</div></div>
<p class="muted" style="margin-top:.8rem">${Date.now() - loc.at > s.locationMaxAgeMin * 60_000 ? `Older than ${s.locationMaxAgeMin} min, so the bot won't share it until the phone sends a new one.` : 'Fresh: the bot will share this when asked.'}</p>` : '<p class="empty">No location yet. Turn on Location in the phone app.</p>')}
${card('Who can see it', `${pp.contacts.filter((c) => c.seesLocation).map((c) => `<div class="reply person"><div class="av">${initial(c.name)}</div><div class="body"><b>${esc(c.name || '(no name)')}</b><div class="meta">${c.locationOk ? 'allowed directly' : `via ${esc(pp.groups.filter((g) => g.locationOk && g.members.includes(c.id)).map((g) => g.name).join(', '))}`}${c.phones.length ? ` · ${c.phones.length} number${c.phones.length === 1 ? '' : 's'}` : ''}</div></div></div>`).join('') + pp.groups.filter((g) => g.locationOk).flatMap((g) => g.numbers.map((n) => `<div class="reply person"><div class="av">${initial(n.name || '#')}</div><div class="body"><b>${esc(n.name || `+${n.phone}`)}</b><div class="meta">via ${esc(g.name)} · +${esc(n.phone)}</div></div></div>`)).join('') || '<p class="empty">Nobody yet. Turn on "Can see my location" for a contact.</p>'}
<p class="muted" style="margin-top:.6rem">Only the place name is kept, never coordinates. The bot answers "kaha xau?" from these contacts after ${s.locationAfterSec} s if you haven't replied.</p>`)}</div>`;

  const settingsView = `<form method="post" action="/settings"><div class="grid g2">
${groups.map((g) => card(esc(g), FIELDS.filter((f) => f.group === g && !f.hidden).map((f) => field(f, s)).join('') + (g === 'AI' ? '<p class="help" style="margin-top:1rem">Keys, providers and models are on the <a href="#ai">AI</a> page.</p>' : ''))).join('')}
${card('Password', '<p class="muted">Changing it signs out every other device and the phone app.</p><div class="row"><a href="#password"><button class="ghost" type="button">Change password</button></a></div>')}</div>
<div class="save"><span class="muted">Changes apply right away.</span><button>Save settings</button></div></form>
<section class="card" id="password" style="max-width:520px"><h2>Change password</h2><form method="post" action="/password">
<label for="cp">Current password</label><input id="cp" name="current" type="password" autocomplete="current-password" required>
<label for="np">New password (10+ characters)</label><input id="np" name="next" type="password" autocomplete="new-password" minlength="10" required>
<label for="np2">New password again</label><input id="np2" name="again" type="password" autocomplete="new-password" minlength="10" required>
<div class="row"><button class="ghost">Change password</button></div></form></section>`;

  const views = {
    overview,
    drafts: card('Drafts from memory', draftsCard(false)),
    replies: card(`Auto replies <span class="muted">${recentReplies().length}</span>`, repliesCard()),
    contacts: contactsView(pp),
    style: styleCard(),
    location,
    ai,
    whatsapp: `<div style="max-width:560px">${card('WhatsApp', `<div id="status">${statusCard(state)}</div>`)}</div>`,
    settings: settingsView,
  };

  const body = `<div class="app"><aside class="side"><div class="brand"><div class="dot">🤖</div><span>आदर्शको बोट</span></div>
<nav class="nav">${VIEWS.map(([id, ic, name]) => `<a href="#${id}" data-v="${id}"><span class="ic">${ic}</span><span class="lbl">${name}</span>${badge[id] || ''}</a>`).join('')}</nav>
<div class="foot"><form method="post" action="/logout"><button class="ghost sm">Sign out</button></form></div></aside>
<div class="content"><div class="bar"><h1 id="title">Overview</h1>${chips}</div>
${text ? `<div class="msg ${kind}">${esc(text)}</div>` : ''}
${errors?.length ? `<div class="msg err">${errors.map(esc).join('<br>')}</div>` : ''}
${VIEWS.map(([id, , name]) => `<div class="view" id="v-${id}" data-name="${name}">${views[id]}</div>`).join('')}</div></div>`;

  // Views by URL hash; forms keep the hash so you land back on the same view after saving.
  // The chart tooltip follows the hovered bar. The WhatsApp card refreshes while not linked.
  const script = `const ids=${JSON.stringify(VIEWS.map((v) => v[0]))};
function show(){let h=location.hash.slice(1);let v=ids.includes(h)?h:(h==='password'?'settings':'overview');
document.querySelectorAll('.view').forEach(e=>e.classList.toggle('on',e.id==='v-'+v));
document.querySelectorAll('.nav a').forEach(a=>a.classList.toggle('on',a.dataset.v===v));
document.getElementById('title').textContent=document.getElementById('v-'+v).dataset.name;
if(h==='password')document.getElementById('password').scrollIntoView();else window.scrollTo(0,0);}
addEventListener('hashchange',show);show();
document.addEventListener('submit',e=>{const f=e.target;if(location.hash&&f.action&&!f.action.includes('/logout'))f.action=f.action.split('#')[0]+location.hash;});
document.addEventListener('click',e=>{const b=e.target.closest('[data-edit-contact],[data-edit-group]');if(!b)return;
if(b.dataset.editContact){const c=JSON.parse(b.dataset.editContact);for(const k of['phone','phones','name','projects','notes','groups','relation','address','register','gender','tone','tags'])document.getElementById('c_'+k).value=c[k]||'';
document.getElementById('c_mode').value=c.mode;document.getElementById('c_loc').checked=!!c.locationOk;document.getElementById('c_ring').checked=!!c.ring;document.getElementById('c_phone').scrollIntoView({block:'center'});}
else{const g=JSON.parse(b.dataset.editGroup);document.getElementById('g_name').value=g.name;document.getElementById('g_projects').value=g.projects;document.getElementById('g_notes').value=g.notes;
document.getElementById('g_loc').checked=!!g.locationOk;document.getElementById('g_numbers').value=g.numbers||'';for(const k of['relation','register','tone'])document.getElementById('g_'+k).value=g[k]||'';document.getElementById('g_ring').checked=!!g.ring;document.querySelectorAll('input[name=members]').forEach(i=>i.checked=g.members.includes(i.value));document.getElementById('g_name').scrollIntoView({block:'center'});}});
const tip=document.getElementById('tip'),chart=document.getElementById('chart');
if(chart)chart.querySelectorAll('g[data-tip]').forEach(g=>{g.addEventListener('mouseenter',()=>{const[d,n,s]=g.dataset.tip.split('|');
tip.innerHTML='';const b=document.createElement('b');b.textContent=n;tip.append(b,d+(s?' · '+s:''));
const r=g.querySelector('rect').getBoundingClientRect(),c=chart.getBoundingClientRect();tip.style.left=(r.left-c.left+r.width/2)+'px';tip.style.top=(r.top-c.top+8)+'px';tip.style.display='block';});
g.addEventListener('mouseleave',()=>{tip.style.display='none';});});
${connected ? '' : "setInterval(async()=>{try{const r=await fetch('/status',{cache:'no-store'});if(r.ok)document.getElementById('status').innerHTML=await r.text();}catch{}},5000);"}`;
  return page('Aadarsha bot', body, script);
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
      const [contacts, projects, counts, memory, groups] = await Promise.all([listContacts(), listProjects(), messageCounts(), memoryProjects(), listGroups()]);
      return json(200, { memoryOk: memoryStatus.ok, contacts: contacts.map((c) => ({ ...c, messages: counts[c.id] || 0 })), projects, memoryProjects: memory, groups });
    }
    if (route === 'POST /api/groups') {
      const err = await saveGroup(await body());
      return err ? json(400, { error: err }) : json(200, { ok: true });
    }
    if (route === 'POST /api/contacts/suggest') {
      const out = await learnProfile(String((await body()).id || ''));
      return json(out.error ? 422 : 200, out);
    }
    if (route === 'POST /api/contacts/delete') {
      await deleteContact(String((await body()).id || ''));
      return json(200, { ok: true });
    }
    if (route === 'POST /api/groups/delete') {
      await deleteGroup((await body()).name);
      return json(200, { ok: true });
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
    if (route === 'POST /api/push/register') {
      const b = await body();
      const err = registerDevice(b.token, b.name);
      return err ? json(400, { error: err }) : json(200, { ok: true });
    }
    if (route === 'POST /api/push/test') {
      const ring = (await body()).ring ? '1' : '0';
      const sent = await push({ type: 'test', id: '0', who: 'Test', relation: '', text: 'This is how a decision alert looks.', ring });
      return sent ? json(200, { ok: true, sent }) : json(503, { error: pushStatus().configured ? `No phone got it. ${pushStatus().lastError || ''}` : 'Push is not set up on the bot yet.' });
    }
    const one = /^\/api\/drafts\/(\d+)$/.exec(url.pathname);
    if (one && req.method === 'GET') {
      const d = getDraft(Number(one[1]));
      return d ? json(200, d) : json(404, { error: 'No such draft.' });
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
          const err = await saveContact({ ...Object.fromEntries(['phone', 'phones', 'name', 'projects', 'mode', 'notes', 'groups', 'relation', 'address', 'register', 'gender', 'tone', 'tags'].map((k) => [k, form.get(k) || ''])), locationOk: form.get('locationOk') === 'on', ring: form.get('ring') === 'on' });
          return err ? send(400, await dashboard(await withQr(), null, [err])) : redirect('/?m=contact');
        }
        case '/group': {
          const err = await saveGroup({ name: form.get('name'), projects: form.get('projects'), notes: form.get('notes'), locationOk: form.get('locationOk') === 'on', members: form.getAll('members'), numbers: form.get('numbers') || '', relation: form.get('relation') || '', register: form.get('register') || '', tone: form.get('tone') || '', ring: form.get('ring') === 'on' });
          return err ? send(400, await dashboard(await withQr(), null, [err])) : redirect('/?m=group');
        }
        case '/push-test': {
          const sent = await push({ type: 'test', id: '0', who: 'Test', relation: '', text: 'This is how a decision alert looks.', ring: form.get('ring') === '1' ? '1' : '0' });
          return sent ? redirect('/?m=pushed') : send(400, await dashboard(await withQr(), null, [pushStatus().configured ? `No phone got the test. ${pushStatus().lastError || 'Open the AI app once so it registers.'}` : 'Push is not set up yet: the Firebase key Secret is missing.']));
        }
        case '/ai-key-add': {
          const provider = form.get('provider');
          const key = (form.get('key') || '').trim();
          if (!PROVIDERS[provider] || !key) return send(400, await dashboard(await withQr(), null, ['Pick a provider and paste a key.']));
          if (aiKeys().some((x) => x.key === key)) return send(400, await dashboard(await withQr(), null, ['That key is already in the list.']));
          let models;
          try {
            models = await listModels(provider, key);
          } catch (err) {
            return send(400, await dashboard(await withQr(), null, [`${PROVIDERS[provider].label} refused the key: ${err?.status ? `HTTP ${err.status} ` : ''}${String(err?.message || err).slice(0, 200)}`]));
          }
          const entry = { id: crypto.randomBytes(6).toString('hex'), provider, key, model: pickModel(provider, models), label: (form.get('label') || '').trim().slice(0, 40), on: true, models: models.slice(0, 80) };
          setAiKeys([...aiKeys(), entry]);
          return redirect('/?m=keyadded');
        }
        case '/ai-key': {
          const list = aiKeys().map((x) => ({ ...x }));
          const i = list.findIndex((x) => x.id === form.get('id'));
          if (i < 0) return redirect('/?m=keyupdated');
          const action = form.get('action');
          if (action === 'remove') list.splice(i, 1);
          else if (action === 'up' && i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
          else if (action === 'down' && i < list.length - 1) [list[i + 1], list[i]] = [list[i], list[i + 1]];
          else if (action === 'toggle') list[i].on = list[i].on === false;
          else if (action === 'model') {
            const m = (form.get('model') || '').trim();
            if (!/^[\w.:\-/]{1,100}$/.test(m)) return send(400, await dashboard(await withQr(), null, ['That model name looks wrong.']));
            list[i].model = m;
          } else if (action === 'refresh') {
            try {
              list[i].models = (await listModels(list[i].provider, list[i].key)).slice(0, 80);
            } catch (err) {
              return send(400, await dashboard(await withQr(), null, [`Could not list models: ${String(err?.message || err).slice(0, 200)}`]));
            }
          }
          wakeKey(list[i]?.id || '');
          setAiKeys(list);
          return redirect('/?m=keyupdated');
        }
        case '/group-delete':
          await deleteGroup(form.get('name') || '');
          return redirect('/?m=groupdel');
        case '/contact-suggest': {
          const out = await learnProfile(form.get('id') || '');
          return out.error ? send(400, await dashboard(await withQr(), null, [`Learn from chat: ${out.error}`])) : redirect('/?m=suggested');
        }
        case '/contact-profile': {
          const err = await saveContactProfile(form.get('id') || '', Object.fromEntries(['relation', 'address', 'register', 'gender', 'tone'].map((k) => [k, form.get(k) || ''])));
          suggestions.delete(form.get('id'));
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
