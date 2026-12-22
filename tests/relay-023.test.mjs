import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelay } from '../src/relay.mjs'
import { withStatus } from '../src/status.mjs'

const base = 'https://api.nun.loc.cc/abcdef0123456789/v1'
const key = 'fixture-key'
const state = () => ({ cooldowns: new Map(), lastError: null, lastSuccessAt: 0, lastRequest: null })
const make = (impl, extra = {}) => createRelay({ fetchImpl: impl, baseURL: base, key, timeoutMs: 2000, idleMs: 2000, ...extra })
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

test('HTTP 429 keeps free_usage_limit_reached and cools the whole pool', async () => {
  const s = state()
  const relay = make(async () => json({ error: { type: 'rate_limit_error', code: 'free_usage_limit_reached', message: 'An error occurred. Retrying automatically.' } }, 429), { state: s })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas"}' })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '60')
  const body = await res.json()
  assert.equal(body.error.code, 'free_usage_limit_reached')
  assert.equal(body.error.type, 'insufficient_quota')
  assert.match(body.error.message, /免费池额度已用尽/)
  assert.ok(s.cooldowns.get('*').until > Date.now())
  assert.equal(s.lastError.code, 'free_usage_limit_reached')
  assert.equal(s.lastError.scope, '*')
  const next = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Prime Sirius"}' })
  assert.equal(next.status, 429)
  assert.equal(next.headers.get('retry-after'), '60')
  assert.match((await next.json()).error.message, /免费池/)
})

test('HTTP 429 rate_limit_error stays model-scoped and honours retry-after', async () => {
  const s = state()
  const relay = make(async () => json({ error: { type: 'rate_limit_error', code: 'rate_limit_error', message: 'too many requests' } }, 429, { 'retry-after': '17' }), { state: s })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Prime Sirius"}' })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '17')
  const body = await res.json()
  assert.equal(body.error.code, 'rate_limit_error')
  assert.equal(body.error.type, 'rate_limit_error')
  assert.ok(s.cooldowns.get('Prime Sirius').until > Date.now())
  assert.equal(s.cooldowns.get('*'), undefined)
  assert.equal(s.lastError.scope, 'Prime Sirius')
})

test('a 5xx upstream body is normalized and never leaks "overloaded" to the host', async () => {
  const s = state()
  const html = '<html><body>The origin web server returned an invalid or incomplete response to Cloudflare. This typically indicates the origin is overloaded or misconfigured.</body></html>'
  const relay = make(async () => new Response(html, { status: 502, headers: { 'content-type': 'text/html' } }), { state: s })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas"}' })
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.equal(body.error.code, 'upstream_5xx')
  assert.equal(body.error.type, 'upstream_error')
  assert.doesNotMatch(body.error.message, /overloaded/i)
  assert.equal(res.headers.get('x-magpie-sign-in'), 'kept')
  assert.equal(s.lastRequest.status, 502)
  assert.equal(s.lastError, null)
})

test('a 503 service_paused body keeps its own code', async () => {
  const relay = make(async () => json({ error: { code: 'service_paused', message: 'paused' } }, 503))
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas"}' })
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.error.code, 'service_paused')
  assert.match(body.error.message, /服务暂停/)
})

test('a 200 SSE retry frame records a short local cooldown', async () => {
  const s = state()
  const frame = 'data: {"message":"An error occurred. Retrying automatically, please don\'t worry."}\n\n'
  const relay = make(async () => new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } }), { state: s })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas","stream":true}' })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), frame)
  assert.equal(s.lastError.code, 'upstream_retry')
  assert.equal(s.lastRequest.status, 429)
  assert.ok(s.cooldowns.get('Apex Atlas').until > Date.now())
})

test('a later success clears the stale limit window from the card', async () => {
  const s = state()
  let call = 0
  const relay = make(async () => {
    call++
    if (call === 1) return json({ error: { code: 'free_usage_limit_reached', message: 'quota' } }, 429)
    return json({ choices: [{ message: { content: 'ok' } }] })
  }, { state: s, cooldownMs: 0 })
  assert.equal((await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas"}' })).status, 429)
  assert.match(withStatus(s, { windows: [] }).windows.map(w => w.name).join(','), /最近限流/)
  assert.equal((await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas"}' })).status, 200)
  const out = withStatus(s, { windows: [] })
  assert.deepEqual(out.windows, [])
})

test('an unknown model 429 does not block known models', async () => {
  const s = state()
  let call = 0
  const relay = make(async () => {
    call++
    if (call === 1) return json({ error: { code: 'rate_limit_error', message: 'too many requests' } }, 429)
    return json({ choices: [{ message: { content: 'ok' } }] })
  }, { state: s })
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"model":"Apex Atlas"}')); c.close() } })
  assert.equal((await relay(`${base}/chat/completions`, { method: 'POST', body: stream })).status, 429)
  assert.ok(s.cooldowns.get('__unknown__'))
  assert.equal((await relay(`${base}/chat/completions`, { method: 'POST', body: '{"model":"Apex Atlas"}' })).status, 200)
})
