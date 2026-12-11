// Funny Nepali replies from Gemini, with built-in lines when there's no key, the hourly
// budget is spent, or the API fails. Chat text is untrusted input: the model has no tools,
// so the worst a prompt injection can do is make the bot say something silly.
// Model, key, prompts and limits come from settings() on every call (dashboard-editable).
import { ApiError, GoogleGenAI, ThinkingLevel } from '@google/genai';
import { settings } from './settings.mjs';

let client = null;
let clientKey = null;
function getClient() {
  const key = settings().geminiApiKey;
  if (!key) return null;
  if (key !== clientKey) {
    client = new GoogleGenAI({ apiKey: key });
    clientKey = key;
  }
  return client;
}

export const llmEnabled = () => Boolean(settings().geminiApiKey);

let windowStart = Date.now();
let usedThisHour = 0;
export const usage = () => ({ usedThisHour, windowStart });

function budgetOk() {
  if (Date.now() - windowStart > 3_600_000) {
    windowStart = Date.now();
    usedThisHour = 0;
  }
  return usedThisHour < settings().maxLlmPerHour;
}

export let lastAiError = null;

// opts: systemInstruction and thinkingLevel override the dashboard defaults for one call.
async function generate(contents, maxOutputTokens, opts = {}) {
  const ai = getClient();
  if (!ai || !budgetOk()) return null;
  usedThisHour++;
  const s = settings();
  try {
    const response = await ai.models.generateContent({
      model: s.geminiModel,
      contents,
      config: {
        systemInstruction: opts.systemInstruction || s.systemPrompt,
        thinkingConfig: { thinkingLevel: ThinkingLevel[opts.thinkingLevel || s.thinkingLevel] || ThinkingLevel.MINIMAL },
        maxOutputTokens, // includes thinking tokens on Gemini 3.x
        abortSignal: AbortSignal.timeout(s.aiTimeoutSec * 1000),
      },
    });
    if (response.promptFeedback?.blockReason) return null;
    // WhatsApp bolds with *one* asterisk; Markdown's ** would show up literally.
    const text = (response.text || '').replace(/\*\*(.+?)\*\*/g, '*$1*').trim();
    lastAiError = null;
    return text || null;
  } catch (err) {
    lastAiError = `${new Date().toISOString()} ${err instanceof ApiError ? `HTTP ${err.status}: ` : ''}${(err?.message || String(err)).slice(0, 200)}`;
    console.error('gemini call failed', lastAiError);
    return null;
  }
}

const transcriptOf = (history) => history.map((h) => `${h.name}: ${h.text}`).join('\n');

// history: [{ name, text }], oldest first, the last entry is the message to answer.
export async function funnyReply({ history }) {
  const text = await generate(`${settings().groupPrompt}\n\n<chat>\n${transcriptOf(history)}\n</chat>`, 2000);
  return text ? text.slice(0, 1000) : null;
}

// Personal chats: a short auto-reply on Aadarsha's behalf. A random scene plus the last few
// lines it sent keep each one new.
const recentAway = [];

export async function awayMessage({ history }) {
  const s = settings();
  const scenes = s.awayScenes.split('\n').map((l) => l.trim()).filter(Boolean);
  const scene = scenes.length ? scenes[Math.floor(Math.random() * scenes.length)] : '';
  const avoid = recentAway.length ? `\nयी पहिले नै भनिसकियो, नदोहोर्याऊ:\n${recentAway.map((l) => `- ${l}`).join('\n')}` : '';
  const text = await generate(
    `${s.awayPrompt}\n${scene ? `\nयस पटकको scene: ${scene}` : ''}${avoid}\n\n<chat>\n${transcriptOf(history.slice(-6)) || '(भ्वाइस/फोटो म्यासेज)'}\n</chat>`,
    1000,
  );
  if (!text) return null;
  recentAway.push(text.slice(0, 300));
  if (recentAway.length > 5) recentAway.shift();
  return text.slice(0, 600);
}

// Dashboard "test" button: one auto-reply for a made-up message, without touching history.
export async function testReply(sample) {
  const started = Date.now();
  const text = await awayMessage({ history: [{ name: 'Test', text: sample || 'k cha dai?' }] });
  return { text, ms: Date.now() - started, error: text ? null : lastAiError };
}

// ---------------------------------------------------------------- replies from memory
// A tagged contact (e.g. a client on Beema365) wrote in a personal chat. The model gets what
// FalkorDB knows about their projects plus the stored conversation, decides whether the last
// message is a project question, and writes Aadarsha's answer. Returns
// { relevant, reply, confident } or null when the AI is unavailable.
// The JSON shape is asked for in the prompt, not with responseJsonSchema: on gemini-3.5-flash
// schema mode sometimes hung until the timeout (2026-12-11), while prompted JSON never did.
const JSON_FORMAT = `Answer with only this JSON object, nothing else:
{"relevant": true or false (is the latest message about one of their projects and needs a real answer?),
 "confident": true or false (true only if the memory, notes or chat actually contain the answer),
 "reply": "the WhatsApp reply, written as Aadarsha; empty when not relevant"}`;

function parseJson(raw) {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object');
  return JSON.parse(raw.slice(start, end + 1));
}

const when = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export async function memoryReply({ contact, projects, facts, messages }) {
  const s = settings();
  const chat = messages.map((m) => `[${when(m.at)}] ${m.fromMe ? 'Aadarsha' : contact.name || m.name || 'Contact'}: ${m.text}`).join('\n');
  const prompt = `${s.memoryPrompt}

<contact name="${contact.name || ''}">
${contact.notes || '(no notes)'}
</contact>
${projects.map((p) => `<project name="${p.name}">\n${p.notes || '(no notes)'}\n</project>`).join('\n')}
<memory>
${facts.map((f) => `- ${f.text}`).join('\n') || '(nothing stored)'}
</memory>
<chat>
${chat}
</chat>

${JSON_FORMAT}`;
  const raw = await generate(prompt, 3000, { systemInstruction: s.memorySystemPrompt, thinkingLevel: s.memoryThinkingLevel });
  if (!raw) return null;
  try {
    const out = parseJson(raw);
    const reply = String(out.reply || '').replace(/\*\*(.+?)\*\*/g, '*$1*').trim().slice(0, 1500);
    return { relevant: Boolean(out.relevant) && Boolean(reply), reply, confident: Boolean(out.confident) };
  } catch {
    lastAiError = `${new Date().toISOString()} memory reply was not JSON: ${raw.slice(0, 120)}`;
    return null;
  }
}
