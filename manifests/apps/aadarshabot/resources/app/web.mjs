// Dashboard: sign-in, WhatsApp linking (QR / pairing code), live settings, AI test.
// Anyone signed in here can link their own WhatsApp or read the reply prompts, so every page
// except /login and /healthz needs a session, and every POST must come from this site.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import { lastAiError, llmEnabled, testReply, usage } from './brain.mjs';
import { recentReplies } from './replies.mjs';
import {
  FIELDS, checkPassword, clearApiKey, loginConfigured, passwordFingerprint, setPassword, settings, updateFromForm,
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
};

let lastTest = null;

const KIND = { personal: 'personal chat', group: 'group', command: 'command' };
const when = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function repliesCard() {
  const list = recentReplies();
  if (!list.length) return '<p class="muted">No auto replies yet.</p>';
  return `<p class="muted">Last ${list.length} replies, newest first. <a href="/">Refresh</a></p><div class="replies">${list.map((r) => `<div class="reply">
<div class="meta">${esc(when(r.at))} · <span class="pill">${esc(KIND[r.kind] || r.kind)}</span> · <b>${esc(r.chat)}</b>${r.from && r.kind !== 'personal' ? ` · ${esc(r.from)}` : ''}</div>
<p class="in">↘ ${esc(r.incoming)}</p><p class="out">🤖 ${esc(r.reply)}</p></div>`).join('')}</div>`;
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

function dashboard(state, flash, errors) {
  const s = settings();
  const groups = [...new Set(FIELDS.map((f) => f.group))];
  const u = usage();
  const [kind, text] = FLASH[flash] || [];
  const body = `<div class="top"><h1>🤖 आदर्शको बोट</h1><form method="post" action="/logout"><button class="ghost">Sign out</button></form></div>
${text ? `<div class="msg ${kind}">${esc(text)}</div>` : ''}
${errors?.length ? `<div class="msg err">${errors.map(esc).join('<br>')}</div>` : ''}
<section class="card"><h2>WhatsApp</h2><div id="status">${statusCard(state)}</div></section>
<section class="card"><h2>Auto replies</h2>${repliesCard()}</section>
<section class="card"><h2>AI</h2>
<p>Gemini: ${llmEnabled() ? '<span class="pill on">on</span>' : '<span class="pill off">off, using built-in lines</span>'} · ${u.usedThisHour}/${s.maxLlmPerHour} replies this hour</p>
${lastAiError ? `<p class="muted">Last AI error: ${esc(lastAiError)}</p>` : ''}
<form method="post" action="/test" class="row"><input name="sample" type="text" value="${esc(lastTest?.sample || 'k cha dai?')}"><button class="ghost">Test an auto-reply</button></form>
${lastTest ? `<pre>${lastTest.text ? esc(lastTest.text) : `No AI reply${lastTest.error ? `: ${esc(lastTest.error)}` : ' (no key or hourly limit reached)'}`}</pre><p class="muted">${lastTest.ms} ms with the settings saved at the time</p>` : ''}
${s.geminiApiKey ? '<form method="post" action="/clear-key" class="row"><button class="danger">Remove API key</button></form>' : ''}</section>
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

export function startWeb({ port, publicHost, state, onPair, onUnlink }) {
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

      if (req.method === 'GET' && url.pathname === '/') return send(200, dashboard(await withQr(), url.searchParams.get('m')));
      if (req.method === 'GET' && url.pathname === '/status') return send(200, statusCard(await withQr()));
      if (req.method !== 'POST') return send(404, 'not found');

      const form = await readBody(req);
      switch (url.pathname) {
        case '/logout':
          return redirect('/login', { 'set-cookie': cookieHeader('', 0) });
        case '/settings': {
          const errors = updateFromForm(form);
          return errors.length ? send(400, dashboard(await withQr(), null, errors)) : redirect('/?m=saved');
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
