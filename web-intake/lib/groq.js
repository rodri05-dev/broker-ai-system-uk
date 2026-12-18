const { recordUsage, checkBudget } = require('./aiusage');

const GROQ_BASE = 'https://api.groq.com/openai/v1';

// All overridable by env var, so a future deprecation is a Vercel setting change, not a deploy.
const STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';
const TTS_MODEL = process.env.GROQ_TTS_MODEL || 'canopylabs/orpheus-v1-english';
const TTS_VOICE = process.env.GROQ_TTS_VOICE || 'hannah'; // autumn, diana, hannah, austin, daniel, troy

// The main model first, then the backups. Model names change a few times a year:
// set GROQ_CHAT_MODEL and MODEL_FALLBACKS (a comma-separated list) in Vercel instead of editing code.
function modelList(env = process.env) {
  const main = (env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b').trim();
  const fallbacks = (env.MODEL_FALLBACKS || 'openai/gpt-oss-20b').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([main, ...fallbacks])];
}
const CHAT_MODEL = modelList()[0];

let sleepImpl = ms => new Promise(r => setTimeout(r, ms));   // the tests swap this so they do not really wait
const setSleep = f => { sleepImpl = f; };

// Bookkeeping (usage log, budget check) may never slow down or break a reply.
function quiet(promise, ms = 2500) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(r => { timer = setTimeout(r, ms); })
  ]).finally(() => clearTimeout(timer));
}

class GroqError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// One model, with the retry rule: 429 (busy) and 5xx (Groq problem) answers are retried after a short pause.
// A clear refusal (for example "model not found") is NOT retried: it moves on to the next model straight away.
async function callModel(model, messages, { json, retries, maxTokens, temperature, deadlineAt }) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (Date.now() > deadlineAt) throw lastError || new GroqError('Out of time', 504);
    try {
      const res = await fetch(`${GROQ_BASE}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, messages, temperature, max_tokens: maxTokens,
          ...(json ? { response_format: { type: 'json_object' } } : {})
        }),
        signal: AbortSignal.timeout(Math.max(1000, Math.min(15000, deadlineAt - Date.now())))   // a stuck call must not hold the whole reply
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleepImpl(900 * (attempt + 1)); continue; }
      if (!res.ok) throw new GroqError(`Groq ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
      const data = await res.json();
      return { content: data.choices[0].message.content || '', tokens: (data.usage && data.usage.total_tokens) || 0 };
    } catch (e) {
      lastError = e;
      if (e.status && e.status !== 429 && e.status < 500) throw e;   // a clear "no": retrying will not change it
      if (attempt === retries) throw e;
      await sleepImpl(600);
    }
  }
  throw lastError;
}

// feature = what the call is for. It is only used for the usage log.
async function groqChat(messages, { json = false, retries = 2, maxTokens = 700, temperature = 0.4, feature = 'agent' } = {}) {
  const models = modelList();
  const deadlineAt = Date.now() + 22000;                 // the whole reply must finish inside Vercel's time limit
  const problems = [];
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const r = await callModel(model, messages, { json, retries, maxTokens, temperature, deadlineAt });
      await quiet(recordUsage({ feature, model, totalTokens: r.tokens, ok: true }));
      await quiet(checkBudget());                                  // never throws
      return r.content;
    } catch (e) {
      await quiet(recordUsage({ feature, model, totalTokens: 0, ok: false }));
      problems.push(`${model}: ${String(e.message).slice(0, 160)}`);
      if (e.status === 401 || e.status === 403) throw e;          // a wrong key: another model will not help
      if (i < models.length - 1) console.warn(`Groq model ${model} failed, trying ${models[i + 1]}:`, e.message);
    }
  }
  throw new Error(`Every AI model failed. ${problems.join(' | ')}`);
}

// The agent is told to reply in JSON, but models occasionally wrap it in prose or a
// code fence. Never let that kill a live conversation.
function parseAgentJson(raw) {
  const attempt = str => { try { return JSON.parse(str); } catch { return null; } };
  let parsed = attempt(raw);
  if (!parsed) {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) parsed = attempt(fenced[1]);
  }
  if (!parsed) {
    const braces = raw.match(/\{[\s\S]*\}/);
    if (braces) parsed = attempt(braces[0]);
  }
  if (!parsed || typeof parsed.reply !== 'string') {
    return {
      reply: typeof raw === 'string' ? raw.slice(0, 500) : "Sorry, could you say that another way?",
      intent: 'general',
      collected_data: {},
      ready_to_act: false
    };
  }
  return {
    reply: parsed.reply,
    intent: parsed.intent || 'general',
    collected_data: parsed.collected_data || {},
    ready_to_act: parsed.ready_to_act === true,
    urgent: typeof parsed.urgent === 'string' ? parsed.urgent : ''
  };
}

async function groqTranscribe(audioBuffer, filename = 'audio.webm') {
  const form = new FormData();
  form.append('file', new Blob([audioBuffer]), filename);
  form.append('model', STT_MODEL);
  form.append('language', 'en');
  form.append('temperature', '0');
  const res = await fetch(`${GROQ_BASE}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: form
  });
  if (!res.ok) throw new Error(`Groq transcribe ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.text || '';
}

async function groqSpeak(text, voice = TTS_VOICE) {
  const res = await fetch(`${GROQ_BASE}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ model: TTS_MODEL, input: text, voice, response_format: 'wav' })
  });
  if (!res.ok) throw new Error(`Groq TTS ${res.status}: ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

module.exports = { groqChat, parseAgentJson, groqTranscribe, groqSpeak, modelList, CHAT_MODEL, setSleep };