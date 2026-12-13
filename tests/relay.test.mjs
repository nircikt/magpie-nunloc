import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelay } from '../src/relay.mjs'

const base = 'https://api.nun.loc.cc/abcdef0123456789/v1'
const key = 'fixture-key'
const make = (impl, extra = {}) => createRelay({ fetchImpl: impl, baseURL: base, key, timeoutMs: 2000, idleMs: 2000, ...extra })
const calls = []
const okJson = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
// Records the last request the relay made, so assertions can inspect url/init.
const recorder = (response) => {
  const state = { url: '', init: null }
  const impl = async (url, init) => { state.url = url; state.init = init; return response }
  return { impl, state }
}

test('binary bodies are delivered byte-exact, never through the utf8 decoder', async () => {
  const bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0xff, 0xfe, 0x80])
  const relay = make(async () => new Response(bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } }))
  const res = await relay(`${base}/audio/speech`, { method: 'POST', body: JSON.stringify({ input: 'hi' }) })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'audio/mpeg')
  const out = new Uint8Array(await res.arrayBuffer())
  assert.deepEqual([...out], [...bytes])
})

test('an oversized upstream body fails loudly instead of returning a truncated 200', async () => {
  const big = JSON.stringify({ data: 'x'.repeat(4096) })
  const relay = make(async () => new Response(big, { status: 200, headers: { 'content-type': 'application/json' } }), { maxBytes: 1024 })
  const res = await relay(`${base}/models`)
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.equal(body.error.code, 'upstream_too_large')
  assert.equal(body.error.message.includes('1024'), true)
})

test('successful responses forward rate-limit hints and request ids', async () => {
  const relay = make(async () => okJson({ data: [] }, 200, { 'retry-after': '9', 'x-request-id': 'req_1' }))
  const res = await relay(`${base}/models`)
  assert.equal(res.headers.get('retry-after'), '9')
  assert.equal(res.headers.get('x-request-id'), 'req_1')
})

test('rejects foreign origin, foreign prefix and unsupported endpoints', async () => {
  const relay = make(async () => { throw new Error('must not be called') })
  assert.equal((await relay('https://evil.test/abcdef0123456789/v1/models')).status, 400)
  assert.equal((await relay('https://api.nun.loc.cc/other/v1/models')).status, 400)
  assert.equal((await relay(`${base}/admin/secret`)).status, 400)
  assert.equal((await relay(`${base}/chat/completions`, { method: 'PUT', body: '{}' })).status, 400)
})

test('strips inbound credentials, forces Bearer, keeps content-type, no redirect following', async () => {
  const rec = recorder(okJson({ data: [{ id: 'Apex Atlas' }] }))
  const relay = make(rec.impl)
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'Apex Atlas', messages: [] }), headers: { authorization: 'Bearer attacker', cookie: 'session=leak', 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4' } })
  assert.equal(res.status, 200)
  assert.equal(rec.state.init.headers.authorization, `Bearer ${key}`)
  assert.equal(rec.state.init.headers.cookie, undefined)
  assert.equal(rec.state.init.headers['x-forwarded-for'], undefined)
  assert.equal(rec.state.init.headers['content-type'], 'application/json')
  assert.equal(rec.state.init.redirect, 'manual')
  assert.equal(rec.state.init.headers['content-length'], String(Buffer.byteLength(JSON.stringify({ model: 'Apex Atlas', messages: [] }))))
})

test('cross-origin redirects do not echo their location or infer an outage', async () => {
  const relay = make(async () => new Response(null, { status: 302, headers: { location: 'https://example.org/private-redirect?state=fixture' } }))
  const res = await relay(`${base}/models`)
  assert.equal(res.status, 502)
  assert.equal(res.headers.get('x-magpie-sign-in'), 'kept')
  const body = await res.json()
  assert.equal(body.error.code, 'upstream_blocked')
  assert.match(body.error.message, /302.*跨域/)
  assert.doesNotMatch(body.error.message, /example.org|private-redirect|fixture|所有请求|无关/)
})

test('a same-origin redirect stays a plain upstream_redirect', async () => {
  const relay = make(async () => new Response(null, { status: 307, headers: { location: 'https://api.nun.loc.cc/abcdef0123456789/v1/models' } }))
  const res = await relay(`${base}/models`)
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.code, 'upstream_redirect')
})

test('401/403 becomes model-safe 401 kept, 429 keeps retry-after', async () => {
  const unauth = await make(async () => okJson({ error: 'nope' }, 401))(`${base}/models`)
  assert.equal(unauth.status, 401); assert.equal(unauth.headers.get('x-magpie-sign-in'), 'kept')
  const limited = await make(async () => new Response('', { status: 429, headers: { 'retry-after': '17' } }))(`${base}/models`)
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '17')
})

test('200 envelopes with error are re-classified, not passed as success', async () => {
  const quota = await make(async () => okJson({ error: { message: '余额不足，请充值', code: 'insufficient_balance' } }))(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(quota.status, 429); assert.equal(quota.headers.get('retry-after'), '5')
  const auth = await make(async () => okJson({ success: false, error: '无效的 key' }))(`${base}/models`)
  assert.equal(auth.status, 401)
  const other = await make(async () => okJson({ error: { message: '参数错误' } }))(`${base}/models`)
  assert.equal(other.status, 400)
  const fine = await make(async () => okJson({ data: [{ id: 'Apex Atlas' }] }))(`${base}/models`)
  assert.equal(fine.status, 200)
})

test('SSE passes frames through untouched without content-length/encoding', async () => {
  const frames = 'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n'
  const res = await make(async () => new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'content-length': '999' } }))(`${base}/chat/completions`, { method: 'POST', body: '{"stream":true}' })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/event-stream')
  assert.equal(res.headers.get('content-length'), null)
  assert.equal(res.headers.get('content-encoding'), null)
  assert.equal(await res.text(), frames)
})

test('cancellation surfaces as 499 and network faults as 502 kept', async () => {
  const hang = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
  const relay = make(hang)
  const ac = new AbortController()
  const p = relay(`${base}/chat/completions`, { method: 'POST', body: '{}', signal: ac.signal })
  ac.abort()
  assert.equal((await p).status, 499)
  const down = await make(async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }) })(`${base}/models`)
  assert.equal(down.status, 502); assert.equal(down.headers.get('x-magpie-sign-in'), 'kept')
})

test('first-byte timeout maps to 504 without retrying POST', async () => {
  let count = 0
  const relay = make(async (url, init) => new Promise((_, reject) => {
    count++
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })))
  }), { timeoutMs: 30 })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(res.status, 504); assert.equal(count, 1)
})

test('request body from Request objects is preserved once', async () => {
  const rec = recorder(okJson({ ok: true }))
  const relay = make(rec.impl)
  const payload = JSON.stringify({ model: 'Apex Atlas', messages: [{ role: 'user', content: 'hi' }] })
  const req = new Request(`${base}/chat/completions`, { method: 'POST', body: payload, headers: { 'content-type': 'application/json', authorization: 'Bearer attacker' } })
  assert.equal((await relay(req)).status, 200)
  assert.equal(Buffer.from(rec.state.init.body).toString('utf8'), payload)
})
