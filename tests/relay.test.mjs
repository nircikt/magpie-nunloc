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
  // content-length is left to fetch itself; a hand-computed value corrupts multipart/stream bodies.
  assert.equal(rec.state.init.headers['content-length'], undefined)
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

test('401 stays 401 kept, model-level 403 stays 403 kept, 429 keeps retry-after', async () => {
  const unauth = await make(async () => okJson({ error: 'nope' }, 401))(`${base}/models`)
  assert.equal(unauth.status, 401); assert.equal(unauth.headers.get('x-magpie-sign-in'), 'kept')
  const forbidden = await make(async () => okJson({ error: 'model not allowed for this account' }, 403))(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.headers.get('x-magpie-sign-in'), 'kept')
  assert.equal((await forbidden.json()).error.code, 'upstream_forbidden')
  const limited = await make(async () => new Response('', { status: 429, headers: { 'retry-after': '17' } }))(`${base}/models`)
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '17')
})

test('200 envelopes with error are re-classified, not passed as success', async () => {
  const quota = await make(async () => okJson({ error: { message: '余额不足，请充值', code: 'insufficient_balance' } }))(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(quota.status, 429); assert.equal(quota.headers.get('retry-after'), '60')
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

test('a consumed Request body fails loudly as 400 instead of silently dropping the payload', async () => {
  const relay = make(async () => { throw new Error('must not be called') })
  const req = new Request(`${base}/chat/completions`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } })
  await req.arrayBuffer() // disturb the body so clone() throws
  const res = await relay(req)
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, 'bad_request')
  assert.match(body.error.message, /请求体/)
})

test('FormData and stream bodies pass through untouched, with duplex only for streams', async () => {
  const rec = { state: { init: null } }
  const relay = make(async (url, init) => { rec.state.init = init; return okJson({ ok: true }) })
  const fd = new FormData()
  fd.append('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'application/octet-stream' }), 'a.bin')
  fd.append('model', 'whisper-1')
  assert.equal((await relay(`${base}/audio/transcriptions`, { method: 'POST', body: fd })).status, 200)
  assert.equal(rec.state.init.body, fd)
  assert.equal(rec.state.init.headers['content-length'], undefined)
  assert.equal(rec.state.init.duplex, undefined)

  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"a":1}')); c.close() } })
  assert.equal((await relay(`${base}/chat/completions`, { method: 'POST', body: stream })).status, 200)
  assert.equal(rec.state.init.body, stream)
  assert.equal(rec.state.init.duplex, 'half')
  assert.equal(rec.state.init.headers['content-length'], undefined)
})

test('model-parameter token errors are not misclassified as auth failures', async () => {
  const res = await make(async () => okJson({ error: { message: 'max_tokens must be at most 4096 for this model' } }))(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, 'upstream_error')
})

test('SSE uses pull backpressure: the upstream is not drained ahead of the consumer', async () => {
  const frames = ['data: a\n\n', 'data: b\n\n', 'data: [DONE]\n\n']
  const enc = new TextEncoder()
  let pulls = 0
  const upstream = new ReadableStream({
    pull(c) {
      if (pulls < frames.length) c.enqueue(enc.encode(frames[pulls]))
      else c.close()
      pulls++
    },
  })
  const relay = make(async () => new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"stream":true}' })
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(pulls <= 2, `upstream pulled ${pulls} times before the consumer read anything`)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += dec.decode(value, { stream: true })
  }
  assert.equal(text, frames.join(''))
})

test('SSE idle settles the consumer even when the upstream ignores signal and cancel', async () => {
  const upstream = new ReadableStream({
    pull() {}, // never enqueues
    cancel() { return new Promise(() => {}) }, // never settles
  })
  const relay = make(async () => new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } }), { idleMs: 25 })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"stream":true}' })
  const reader = res.body.getReader()
  const outcome = await Promise.race([
    reader.read().then(() => 'settled', (e) => `error: ${e?.code ?? e?.message}`),
    new Promise((r) => setTimeout(() => r('hung'), 500)),
  ])
  assert.match(outcome, /^error: IDLE_TIMEOUT/)
})

test('outer cancellation settles an in-flight SSE read even when the upstream ignores cancel', async () => {
  const enc = new TextEncoder()
  let sent = false
  const upstream = new ReadableStream({
    pull(c) { if (!sent) { sent = true; c.enqueue(enc.encode('data: first\n\n')) } },
    cancel() { return new Promise(() => {}) },
  })
  const relay = make(async () => new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
  const ac = new AbortController()
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{"stream":true}', signal: ac.signal })
  const reader = res.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n')
  ac.abort()
  const outcome = await Promise.race([
    reader.read().then(() => 'settled', (e) => `error: ${e?.name}`),
    new Promise((r) => setTimeout(() => r('hung'), 500)),
  ])
  assert.equal(outcome, 'error: AbortError')
})

test('non-stream body reads have an idle deadline that settles despite a hostile upstream', async () => {
  const upstream = new ReadableStream({ pull() {}, cancel() { return new Promise(() => {}) } })
  const relay = make(async () => new Response(upstream, { status: 200, headers: { 'content-type': 'application/json' } }), { idleMs: 25 })
  const res = await relay(`${base}/models`)
  assert.equal(res.status, 504)
  assert.equal((await res.json()).error.code, 'timeout')
})

test('first-byte timeout wins even if fetch ignores the signal; the late response body is cancelled', async () => {
  let count = 0
  let lateCancelled = false
  const relay = make((url, init) => {
    count++
    return new Promise((resolve) => {
      setTimeout(() => resolve(new Response(new ReadableStream({
        pull() {},
        cancel() { lateCancelled = true },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })), 60)
    })
  }, { timeoutMs: 20 })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(res.status, 504)
  assert.equal(count, 1) // POST is never retried
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(lateCancelled, true)
})

test('timeout normalization: 0 disables, NaN/negative fall back to defaults, huge values are capped', async () => {
  const slow = async () => { await new Promise((r) => setTimeout(r, 40)); return okJson({ ok: true }) }
  for (const t of [0, NaN, -100, 2 ** 32]) {
    const res = await make(slow, { timeoutMs: t })(`${base}/models`)
    assert.equal(res.status, 200, `timeoutMs=${t} should not fire immediately`)
  }
})

test('idleMs normalization: NaN falls back to the default instead of an instant idle abort', async () => {
  const upstream = new ReadableStream({
    start(c) { setTimeout(() => { c.enqueue(new TextEncoder().encode('data: ok\n\n')); c.close() }, 40) },
  })
  const relay = make(async () => new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } }), { idleMs: NaN })
  const res = await relay(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(await res.text(), 'data: ok\n\n')
})

test('binary downstream cancellation resolves without awaiting hostile upstream cancellation', async () => {
  let cancelled = false
  const upstream = new ReadableStream({ pull() {}, cancel() { cancelled = true; return new Promise(() => {}) } })
  const res = await make(async () => new Response(upstream, { headers: { 'content-type': 'audio/mpeg' } }))(`${base}/audio/speech`, { method: 'POST', body: '{}' })
  const outcome = await Promise.race([res.body.cancel().then(() => 'cancelled'), new Promise((r) => setTimeout(() => r('hung'), 100))])
  assert.equal(outcome, 'cancelled')
  assert.equal(cancelled, true)
})

test('non-stream cancellation settles as 499 even when upstream ignores signal', async () => {
  let cancelled = false
  const upstream = new ReadableStream({ pull() {}, cancel() { cancelled = true; return new Promise(() => {}) } })
  const ac = new AbortController()
  const pending = make(async () => new Response(upstream, { headers: { 'content-type': 'application/json' } }))(`${base}/models`, { signal: ac.signal })
  setTimeout(() => ac.abort(), 20)
  const outcome = await Promise.race([pending, new Promise((r) => setTimeout(() => r('hung'), 200))])
  assert.equal(outcome.status, 499)
  assert.equal(cancelled, true)
})

test('fetch cancellation settles as 499 even when fetch ignores signal', async () => {
  const ac = new AbortController()
  const pending = make(() => new Promise(() => {}))(`${base}/models`, { signal: ac.signal })
  ac.abort()
  const outcome = await Promise.race([pending, new Promise((r) => setTimeout(() => r('hung'), 100))])
  assert.equal(outcome.status, 499)
})

test('binary idle cancels an unread upstream and subsequently errors the consumer', async () => {
  let cancelled = false
  const upstream = new ReadableStream({ pull() {}, cancel() { cancelled = true; return new Promise(() => {}) } })
  const res = await make(async () => new Response(upstream, { headers: { 'content-type': 'application/octet-stream' } }), { idleMs: 20 })(`${base}/models`)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(cancelled, true)
  await assert.rejects(res.arrayBuffer(), { code: 'IDLE_TIMEOUT' })
})

test('a multipart Request preserves its original boundary and exact bytes', async () => {
  const fd = new FormData()
  fd.append('file', new Blob([new Uint8Array([0, 255, 128, 13, 10])]), 'fixture.bin')
  const request = new Request(`${base}/audio/transcriptions`, { method: 'POST', body: fd })
  const expected = new Uint8Array(await request.clone().arrayBuffer())
  const rec = recorder(okJson({ ok: true }))
  assert.equal((await make(rec.impl)(request)).status, 200)
  assert.deepEqual(new Uint8Array(rec.state.init.body), expected)
  assert.equal(rec.state.init.headers['content-type'], request.headers.get('content-type'))
  assert.equal(rec.state.init.headers['content-length'], undefined)
})

test('binary passthrough also respects downstream backpressure', async () => {
  let pulls = 0
  const upstream = new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array([255])) } })
  const res = await make(async () => new Response(upstream, { headers: { 'content-type': 'audio/mpeg' } }))(`${base}/audio/speech`, { method: 'POST', body: '{}' })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(pulls <= 2, `binary upstream pulled ${pulls} times without consumption`)
  await res.body.cancel()
})

test('tuple headers are supported and inbound credential headers are removed', async () => {
  const rec = recorder(okJson({ ok: true }))
  const res = await make(rec.impl)(`${base}/models`, { headers: [['X-Api-Key', 'private'], ['X-Goog-Api-Key', 'private'], ['X-Access-Token', 'private'], ['Authorization', 'private'], ['X-Request-Id', 'fixture']] })
  assert.equal(res.status, 200)
  assert.equal(rec.state.init.headers['authorization'], `Bearer ${key}`)
  for (const h of ['x-api-key', 'x-goog-api-key', 'x-access-token']) assert.equal(rec.state.init.headers[h], undefined)
  assert.equal(rec.state.init.headers['x-request-id'], 'fixture')
})

test('malformed input, init and headers return Response without calling fetch', async () => {
  let calls = 0
  const relay = make(async () => { calls++; return okJson({ ok: true }) })
  for (const input of [null, undefined, {}, [], 5, Symbol('invalid')]) assert.equal((await relay(input)).status, 400)
  for (const init of [null, [], 5, { headers: [['bad header', 'x']] }, { headers: [['x']] }, { signal: {} }]) assert.equal((await relay(`${base}/models`, init)).status, 400)
  assert.equal(calls, 0)
})

test('outer relay catch converts unexpected upstream shapes into Response', async () => {
  const res = await make(async () => null)(`${base}/models`)
  assert.ok(res instanceof Response)
  assert.equal(res.status, 502)
})

test('numeric options reject coercible null, boolean, array and whitespace values', async () => {
  for (const value of [null, true, false, [], [1], '   ']) {
    const res = await make(async () => { await new Promise((r) => setTimeout(r, 10)); return okJson({ ok: true }) }, { timeoutMs: value, idleMs: value, maxBytes: value })(`${base}/models`)
    assert.equal(res.status, 200, `invalid option ${JSON.stringify(value)} must use the default`)
  }
  for (const value of [0, NaN, -1, Infinity, '']) {
    const res = await make(async () => okJson({ data: 'payload' }), { maxBytes: value })(`${base}/models`)
    assert.equal(res.status, 200)
  }
})

test('model_not_found code takes precedence over token-related message text', async () => {
  const res = await make(async () => okJson({ error: { code: 'model_not_found', message: 'invalid max_tokens value for this model' } }))(`${base}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(res.status, 404)
  assert.equal(res.headers.get('x-magpie-sign-in'), 'kept')
  assert.equal((await res.json()).error.code, 'model_not_found')
  const param = await make(async () => okJson({ error: { message: 'invalid max_tokens value for this model' } }))(`${base}/models`)
  assert.equal(param.status, 400)
})
