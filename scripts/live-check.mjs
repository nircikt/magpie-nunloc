#!/usr/bin/env node
// Smoke test through the production transport and relay. No automatic POST retries.
import { pathToFileURL } from 'node:url'
import { createRelay } from '../src/relay.mjs'
import { createDirectFetch, destroyTransport } from '../src/transport.mjs'
import { credentials } from '../src/auth.mjs'

export function parseSSEEvent(event) {
  const lines = event.split(/\r\n|\r|\n/)
  if (lines.some(line => /^event:\s*error\s*$/i.test(line))) return { kind: 'error' }
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
  if (!data) return { kind: 'empty' }
  if (data.trim() === '[DONE]') return { kind: 'done' }
  let value
  try { value = JSON.parse(data) } catch { return { kind: 'malformed' } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'malformed' }
  if (value.error || value.success === false || value.type === 'error' ||
      (value.code != null && !['0','200','ok','success'].includes(String(value.code).trim().toLowerCase()))) return { kind: 'error' }
  const content = value.choices?.[0]?.delta?.content
  return typeof content === 'string' && content.length ? { kind: 'content', text: content } : { kind: 'other' }
}

export async function verifySSE(body, { signal, maxBytes = 1024 * 1024 } = {}) {
  if (!body?.getReader) return { ok: false, reason: 'missing_body' }
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let carry = '', bytes = 0, frames = 0, chars = 0, visible = false, ended = false, failure
  // Keep a trailing CR until the next chunk disambiguates CRLF from a standalone CR.
  function consume(chunk, eof) {
    const raw = carry + chunk
    const pending = !eof && raw.endsWith('\r') ? '\r' : ''
    const events = raw.slice(0, raw.length - pending.length).replace(/\r\n?/g, '\n').split('\n\n')
    carry = eof ? '' : events.pop() + pending
    for (const event of events) {
      const parsed = parseSSEEvent(event)
      if (parsed.kind === 'empty') continue
      if (parsed.kind === 'error') failure = 'upstream_error'
      else if (ended || parsed.kind === 'malformed') failure ||= 'malformed'
      else if (parsed.kind === 'done') ended = true
      else if (parsed.kind === 'content') {
        frames++
        chars += parsed.text.length
        visible ||= /\S/.test(parsed.text)
      }
    }
  }
  const cancel = () => { reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      if (signal?.aborted) return { ok: false, reason: 'cancelled' }
      const { done, value } = await reader.read()
      if (signal?.aborted) return { ok: false, reason: 'cancelled' }
      bytes += value?.byteLength ?? 0
      if (bytes > maxBytes) return { ok: false, reason: 'too_large' }
      consume(decoder.decode(value, { stream: !done }), done)
      if (done) break
    }
    const reason = failure || (!ended ? 'missing_done' : !visible ? 'empty' : 'ok')
    return { ok: reason === 'ok', reason, frames, chars }
  } catch {
    return { ok: false, reason: signal?.aborted ? 'cancelled' : 'read_error' }
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

async function failedResponse(stage, res) {
  const status = res.status
  let redirect = false
  if (status === 502 && /application\/json/i.test(res.headers.get('content-type'))) {
    const body = await res.json().catch(() => null)
    redirect = ['upstream_blocked', 'upstream_redirect'].includes(body?.error?.code)
  } else res.body?.cancel().catch(() => {})
  return { exit: redirect ? 2 : 1, stage, status, reason: redirect ? 'redirect' : 'unexpected_response' }
}

export async function liveCheck({ key, base, fetchImpl, budgetMs = 60000 } = {}) {
  let auth
  try { auth = credentials({ key, metadata: { baseURL: base } }) }
  catch { return { exit: 3, reason: 'invalid_or_missing_configuration' } }
  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(() => controller.abort(), budgetMs)
  let stage = 'models'
  try {
    const relay = createRelay({ fetchImpl, ...auth, timeoutMs: 20000, idleMs: 30000, maxBytes: 1024 * 1024 })
    const catalog = await relay(`${auth.baseURL}/models`, { signal })
    if (catalog.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(catalog.headers.get('content-type') || '')) return await failedResponse(stage, catalog)
    const list = await catalog.json().catch(() => null)
    const model = 'Apex Atlas'
    if (!Array.isArray(list?.data) || !list.data.some(item => item?.id === model)) return { exit: 1, stage, reason: 'target_missing' }
    stage = 'chat'
    const chat = await relay(`${auth.baseURL}/chat/completions`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'reply with the single word: pong' }] }),
    })
    if (chat.status !== 200 || !/^text\/event-stream(?:\s*;|$)/i.test(chat.headers.get('content-type'))) return await failedResponse(stage, chat)
    const result = await verifySSE(chat.body, { signal })
    return { exit: result.ok ? 0 : 1, stage, models: list.data.length, ...result }
  } catch {
    return { exit: 1, stage, reason: signal.aborted ? 'timeout' : 'transport_error' }
  } finally { clearTimeout(timer) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await liveCheck({ key: process.env.NUNLOC_KEY, base: process.env.NUNLOC_BASE, fetchImpl: createDirectFetch({ timeoutMs: 20000 }) })
    console.log(JSON.stringify(result))
    process.exitCode = result.exit
  } finally { destroyTransport() }
}
