// Push to Aadarsha's phone app through Firebase Cloud Messaging (HTTP v1). The service account
// key comes from a mounted Secret (FCM_SERVICE_ACCOUNT_FILE); the app registers its device token
// with /api/push/register. Data-only, high-priority messages: the app decides how loudly to show
// them (a full-screen ring for decisions from Family and people marked "ring me").
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEVICES = path.join(path.dirname(process.env.SETTINGS_FILE || './data/settings.json'), 'push-devices.json');
const KEY_FILE = process.env.FCM_SERVICE_ACCOUNT_FILE || '/secrets/fcm/service-account.json';

let devices = [];
try {
  devices = JSON.parse(fs.readFileSync(DEVICES, 'utf8'));
  if (!Array.isArray(devices)) devices = [];
} catch {}

function saveDevices() {
  fs.mkdirSync(path.dirname(DEVICES), { recursive: true });
  fs.writeFileSync(`${DEVICES}.tmp`, JSON.stringify(devices), { mode: 0o600 });
  fs.renameSync(`${DEVICES}.tmp`, DEVICES);
}

/** The phone app's FCM token; newest first, at most 5 devices. */
export function registerDevice(token, name) {
  token = String(token || '').trim();
  if (!/^[\w:\-.]{20,4096}$/.test(token)) return 'Invalid device token.';
  devices = [{ token, name: String(name || '').slice(0, 60), at: Date.now() }, ...devices.filter((d) => d.token !== token)].slice(0, 5);
  saveDevices();
  return null;
}

function account() {
  try {
    return JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export const pushStatus = () => ({ configured: Boolean(account()), devices: devices.length, lastError });
export let lastError = null;

let token = null; // { value, exp }
async function accessToken(sa) {
  if (token && token.exp - 60_000 > Date.now()) return token.value;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const jwt = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url')}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`token: ${j.error_description || j.error || res.status}`);
  token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return token.value;
}

/** Sends a data message (string values only) to every registered device. Returns how many got it. */
export async function push(data) {
  const sa = account();
  if (!sa || !devices.length) return 0;
  let sent = 0;
  try {
    const bearer = await accessToken(sa);
    for (const d of [...devices]) {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: d.token,
            data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? '')])),
            android: { priority: 'HIGH', ttl: '600s' },
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        sent++;
        continue;
      }
      const j = await res.json().catch(() => ({}));
      lastError = `${new Date().toISOString()} HTTP ${res.status} ${j.error?.message || ''}`.slice(0, 300);
      // The app was uninstalled or its token replaced: forget the device.
      if (res.status === 404 || j.error?.details?.some((x) => x.errorCode === 'UNREGISTERED')) {
        devices = devices.filter((x) => x.token !== d.token);
        saveDevices();
      }
    }
  } catch (err) {
    lastError = `${new Date().toISOString()} ${err?.message || err}`.slice(0, 300);
  }
  return sent;
}
