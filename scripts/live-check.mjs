#!/usr/bin/env node
// End-to-end probe that exercises the plugin's own transport + relay code path.
// Usage: NUNLOC_KEY=om-… NUNLOC_BASE=https://api.nun.loc.cc/<prefix>/v1 node scripts/live-check.mjs
// Exit codes: 0 ok · 2 blocked (302 decoy) · 3 no credentials · 1 other failure
import { createRelay } from '../src/relay.mjs'
import { createDirectFetch } from '../src/transport.mjs'

const key = process.env.NUNLOC_KEY || ''
const base = (process.env.NUNLOC_BASE || '').replace(/\/+$/, '')
if (!key || !base) {
  console.error('set NUNLOC_KEY and NUNLOC_BASE')
  process.exit(3)
}
const fetchImpl = createDirectFetch({ timeoutMs: 20000 })
const relay = createRelay({ fetchImpl, baseURL: base, key, timeoutMs: 20000, idleMs: 60000 })
const report = []

async function models() {
  const started = Date.now()
  const res = await relay(`${base}/models`)
  const text = await res.text()
  const ms = Date.now() - started
  if (res.ok) {
    let count = 0
    try { count = (JSON.parse(text).data ?? []).length } catch {}
    report.push(['models', `200 · ${count} model(s) · ${ms} ms`])
    return true
  }
  report.push(['models', `${res.status} · ${text.slice(0, 120)} · ${ms} ms`])
  return res.status !== 502
}

async function chat() {
  const started = Date.now()
  const res = await relay(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'Apex Atlas', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'reply with the single word: pong' }] }),
  })
  if (!res.ok) {
    report.push(['chat', `${res.status} · ${(await res.text()).slice(0, 160)}`])
    return false
  }
  let chunks = 0
  let text = ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      chunks++
      try { text += JSON.parse(payload).choices?.[0]?.delta?.content ?? '' } catch {}
    }
  }
  report.push(['chat', `200 · ${chunks} SSE frame(s) · ${text.trim().slice(0, 60) || '(no text)'} · ${Date.now() - started} ms`])
  return chunks > 0
}

let blocked = false
let ok = true
try { ok = await models() } catch (err) { report.push(['models', `error ${err.message}`]); ok = false }
if (report.some(([, v]) => v.startsWith('502'))) blocked = true
if (!blocked) {
  try { ok = (await chat()) && ok } catch (err) { report.push(['chat', `error ${err.message}`]); ok = false }
}
for (const [name, line] of report) console.log(`${name.padEnd(6)} ${line}`)
if (blocked) {
  console.log('\n站点当前对本机 IP 返回 302 → google.com（反滥用封禁窗口）。停止探测，等 15–30 分钟再验。')
  process.exit(2)
}
process.exit(ok ? 0 : 1)
