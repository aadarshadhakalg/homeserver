// Where Aadarsha is, as a place name only ("Kupondole, Lalitpur"), sent by his phone app. No
// coordinates are stored. Contacts he allowed get it when they ask where he is.
import fs from 'node:fs';
import path from 'node:path';

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || './data/settings.json'), 'location.json');

let current = null; // { place, area, at }
try {
  current = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch {}

const clean = (s, n) => String(s || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

/** From the phone: place = the most specific name (e.g. Kupondole), area = the wider one (Lalitpur). */
export function setLocation({ place, area, at }) {
  const p = clean(place, 80);
  if (!p) return 'No place name.';
  const now = Date.now();
  const t = Number(at);
  current = { place: p, area: clean(area, 80), at: Number.isFinite(t) && t <= now + 60_000 && t > now - 86_400_000 ? Math.min(t, now) : now };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(current), { mode: 0o600 });
  fs.renameSync(`${FILE}.tmp`, FILE);
  return null;
}

export function clearLocation() {
  current = null;
  fs.rmSync(FILE, { force: true });
}

/** The last place, or null if it's older than maxAgeMin. */
export function currentLocation(maxAgeMin) {
  if (!current) return null;
  return Date.now() - current.at <= maxAgeMin * 60_000 ? current : null;
}

export const lastLocation = () => current;

// "kaha xau", "kata ho", "where are you", "कहाँ छौ" ... asked of Aadarsha himself.
const ROMAN = /\b(kaha|kahan|kata|katai|kaa)\b[^?.!\n]{0,20}\b(x+a?u|chau|chhau|ho|hunuhunx?(h)?a|hunuhuncha|pugeu|pugyau|pugnubhayo)\b|\b(kaha|kata)\s*(ho|xau|chau)?\s*\??$/i;
const ENGLISH = /\bwhere\b[^?.!\n]{0,15}\b(are|r)\s*(you|u|ya)\b|\bwhere\s+(you|u)\s+at\b|\bur\s+location\b|\byour\s+location\b/i;
const DEVANAGARI = /(कहाँ|कता|कहा)\s*(छौ|छौं|हुनुहुन्छ|हो|पुग्यौ|पुग्नुभयो)/;

export const asksWhere = (text) => ROMAN.test(text) || ENGLISH.test(text) || DEVANAGARI.test(text);

/** A short reply in the asker's script: "Kupondole ma, kina?" */
export function whereReply(text, loc) {
  const place = loc.place;
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  if (/[ऀ-ॿ]/.test(text)) return pick([`${place} मा, किन?`, `${place} तिर छु, किन र?`, `${place} मा छु, किन?`]);
  if (/\bwhere\b/i.test(text)) return pick([`At ${place}, why?`, `${place}, why?`, `Around ${place}. Why?`]);
  return pick([`${place} ma, kina?`, `${place} tira chu, kina ra?`, `${place}, kina?`, `${place} ma chu, kina?`]);
}
