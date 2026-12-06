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

async function generate(contents, maxOutputTokens) {
  const ai = getClient();
  if (!ai || !budgetOk()) return null;
  usedThisHour++;
  const s = settings();
  try {
    const response = await ai.models.generateContent({
      model: s.geminiModel,
      contents,
      config: {
        systemInstruction: s.systemPrompt,
        thinkingConfig: { thinkingLevel: ThinkingLevel[s.thinkingLevel] || ThinkingLevel.MINIMAL },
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
