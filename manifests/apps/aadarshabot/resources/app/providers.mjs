// The AI providers the bot can use: Google Gemini, Anthropic Claude, OpenAI and xAI Grok.
// Each saved key is { id, provider, key, model, label, on }; the list order is the preference
// order (brain.mjs tries them top to bottom). Plain HTTPS for all but Gemini, which keeps its SDK
// for thinking levels. Keys only ever go to their own provider.
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

export const PROVIDERS = {
  gemini: { label: 'Google Gemini', prefer: ['gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash'] },
  anthropic: { label: 'Anthropic Claude', prefer: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] },
  openai: { label: 'OpenAI', prefer: ['gpt-5-mini', 'gpt-5', 'gpt-4.1-mini'] },
  xai: { label: 'xAI Grok', prefer: ['grok-4-fast', 'grok-4', 'grok-3-mini'] },
};

export class ProviderError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function http(url, { method = 'GET', headers = {}, body, timeoutMs = 30_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    const msg = json?.error?.message || json?.error?.type || json?.message || text.slice(0, 300);
    throw new ProviderError(res.status, typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 300));
  }
  return json;
}

const OPENAI_LIKE = {
  openai: 'https://api.openai.com/v1',
  xai: 'https://api.x.ai/v1',
};

/** The chat models this key can use, newest-looking first. Also proves the key works. */
export async function listModels(provider, key) {
  if (provider === 'gemini') {
    const j = await http('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key }, timeoutMs: 15_000 });
    return (j.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/.test(m.name) && !/(embed|image|tts|audio|live|vision)/i.test(m.name))
      .map((m) => m.name.replace(/^models\//, ''));
  }
  if (provider === 'anthropic') {
    const j = await http('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, timeoutMs: 15_000 });
    return (j.data || []).map((m) => m.id);
  }
  const base = OPENAI_LIKE[provider];
  if (!base) throw new ProviderError(400, `unknown provider ${provider}`);
  const j = await http(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, timeoutMs: 15_000 });
  const skip = /(audio|realtime|image|tts|transcribe|embedding|search|moderation|dall-e|whisper|davinci|babbage|vision|imagine)/i;
  const want = provider === 'xai' ? /grok/i : /^(gpt|o\d|chatgpt)/i;
  return (j.data || []).map((m) => m.id).filter((id) => want.test(id) && !skip.test(id)).sort().reverse();
}

/** The default model for a new key: the first preferred one the key has, else the first listed. */
export function pickModel(provider, models) {
  return PROVIDERS[provider]?.prefer.find((m) => models.includes(m)) || models[0] || PROVIDERS[provider]?.prefer[0] || '';
}

const gemini = new Map();

/** One completion. Throws ProviderError (with the HTTP status) on failure. */
export async function complete(entry, prompt, { system, maxTokens, thinkingLevel, timeoutMs }) {
  const { provider, key, model } = entry;
  if (provider === 'gemini') {
    if (!gemini.has(key)) gemini.set(key, new GoogleGenAI({ apiKey: key }));
    try {
      const r = await gemini.get(key).models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction: system,
          thinkingConfig: { thinkingLevel: ThinkingLevel[thinkingLevel] || ThinkingLevel.MINIMAL },
          maxOutputTokens: maxTokens, // includes thinking tokens on Gemini 3.x
          abortSignal: AbortSignal.timeout(timeoutMs),
        },
      });
      if (r.promptFeedback?.blockReason) return null;
      return r.text || null;
    } catch (err) {
      throw new ProviderError(err?.status || 0, err?.message || String(err));
    }
  }
  if (provider === 'anthropic') {
    const j = await http('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] },
      timeoutMs,
    });
    return (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('') || null;
  }
  const base = OPENAI_LIKE[provider];
  if (!base) throw new ProviderError(400, `unknown provider ${provider}`);
  const j = await http(`${base}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: {
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      // OpenAI's newer models take max_completion_tokens; xAI takes max_tokens.
      ...(provider === 'openai' ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
    },
    timeoutMs,
  });
  return j.choices?.[0]?.message?.content || null;
}
