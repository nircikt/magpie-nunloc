import { createHash } from 'node:crypto';
import { SDK, UNCONFIGURED, credentials } from './auth.mjs';
import { createRelay } from './relay.mjs';

const TYPES = ['text', 'image', 'audio', 'video', 'pdf'];
// Both live models are kept when /models is briefly unavailable; dropping the second
// model used to make it disappear from Magpie until the next catalog refresh.
const FALLBACKS = [
  { id: 'Apex Atlas', name: 'Apex Atlas', supports_vision: true, supports_reasoning: true, supports_function_calling: true, modalities: { input: ['text', 'image'], output: ['text'] } },
  { id: 'Prime Sirius', name: 'Prime Sirius', supports_vision: false, supports_reasoning: true, supports_function_calling: true, modalities: { input: ['text'], output: ['text'] } },
];
const plain = x => x && typeof x === 'object' && !Array.isArray(x);
export function modelEntry(raw, baseURL = UNCONFIGURED, dynamic = false, opts = {}) {
  if (!plain(raw) || typeof raw.id !== 'string' || !raw.id.trim() || ['__proto__', 'prototype', 'constructor'].includes(raw.id)) return null;
  const caps = plain(raw.capabilities) ? raw.capabilities : {};
  const inputs = raw.modalities?.input ?? raw.input_modalities;
  const outputs = raw.modalities?.output ?? raw.output_modalities;
  const input = Object.fromEntries(TYPES.map(t => [t, Array.isArray(inputs) ? inputs.includes(t) : t === 'text' || (t === 'image' && (raw.supports_vision === true || caps.image_input === true))]));
  const output = Object.fromEntries(TYPES.map(t => [t, Array.isArray(outputs) ? outputs.includes(t) : t === 'text']));
  const reasoning = raw.supports_reasoning === true || caps.reasoning === true;
  const toolcall = raw.supports_function_calling === true || caps.function_calling === true || caps.tool_calls === true;
  const attachment = TYPES.some(t => t !== 'text' && input[t]);
  const entry = {
    id: raw.id, name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : raw.id,
    api: { id: raw.id, url: baseURL, npm: SDK }, status: 'active',
    [dynamic ? 'toolcall' : 'tool_call']: toolcall, reasoning, attachment,
    capabilities: { reasoning, attachment, toolcall, input, output },
    modalities: { input: TYPES.filter(t => input[t]), output: TYPES.filter(t => output[t]) },
  };
  // Only vendor-declared finite limits; no guessed context/output/prices/free flags.
  const context = raw.context_length ?? raw.limit?.context;
  const maxOutput = raw.max_output_tokens ?? raw.limit?.output;
  if (Number.isFinite(context) && context > 0) entry.limit = { context };
  if (Number.isFinite(maxOutput) && maxOutput > 0) entry.limit = { ...entry.limit, output: maxOutput };
  // Opt-in only: the vendor does not declare a context window, so never invent one by default.
  const configuredContext = Number.isFinite(opts?.contextLimit) && opts.contextLimit > 0 ? opts.contextLimit : 0;
  if (!entry.limit?.context && configuredContext > 0) entry.limit = { ...entry.limit, context: configuredContext };
  return entry;
}
export function fallbackModels(baseURL = UNCONFIGURED, dynamic = false, opts = {}) {
  return Object.fromEntries(FALLBACKS.map(model => [model.id, modelEntry(model, baseURL, dynamic, opts)]));
}
function fallbackResult(baseURL = UNCONFIGURED, opts = {}) {
  const models = fallbackModels(baseURL, true, opts);
  models[Symbol.for('magpie.fellBack')] = true;
  return models;
}
export function createCatalog(fetchImpl, options = {}) {
  const cache = new Map();
  const pending = new Map();
  return async function models(auth, request = {}) {
    let c;
    try { c = credentials(auth, options); } catch { return fallbackResult(UNCONFIGURED, options); }
    const key = createHash('sha256').update(`${c.baseURL}\0${c.key}`).digest('hex');
    const old = cache.get(key);
    const refresh = request?.refresh === true || request?.asked === true;
    const copy = v => { const x = structuredClone(v.models); if (v.failed) x[Symbol.for('magpie.fellBack')] = true; return x; };
    if (!refresh && old && old.until > Date.now()) return copy(old);
    if (!pending.has(key)) {
      const job = (async () => {
        let value;
        try {
          const relay = createRelay({ fetchImpl, ...c, timeoutMs: 15000, idleMs: 15000 });
          const r = await relay(`${c.baseURL}/models`);
          if (!r.ok) { await r.body?.cancel(); throw new Error('catalog_http'); }
          const data = await r.json();
          if (!Array.isArray(data?.data)) throw new Error('catalog_shape');
          const entries = data.data.map(row => modelEntry(row, c.baseURL, true, options)).filter(Boolean);
          if (!entries.length) throw new Error('catalog_empty');
          value = { models: Object.fromEntries(entries.map(m => [m.id, m])), until: Date.now() + 600000, failed: false };
        } catch {
          value = { models: old?.models ?? fallbackModels(c.baseURL, true, options), until: Date.now() + 30000, failed: true };
        }
        if (cache.size >= 128 && !cache.has(key)) cache.delete(cache.keys().next().value);
        cache.set(key, value);
        return value;
      })().finally(() => pending.delete(key));
      pending.set(key, job);
    }
    return copy(await pending.get(key));
  };
}
