// Offline tests for src/transport.mjs. No real network: https.request is stubbed
// with an in-process mock, everything else (Request/Response/AbortController,
// zlib, streams) is the real Node runtime.
import test from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { getEventListeners } from 'node:events'
import { createDirectFetch, createResilientFetch, decodeBody, isProxyFailure } from '../src/transport.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))

class MockReq extends EventEmitter {
  constructor(options, respond) {
    super()
    this.options = options
    this.chunks = []
    this.destroyed = false
    this.ended = false
    this.timeouts = []
    this.res = null
    this._respond = respond
  }
  write(chunk) { this.chunks.push(Buffer.from(chunk)); return true }
  end() {
    this.ended = true
    setImmediate(() => { if (!this.destroyed) this._respond?.(this) })
    return this
  }
  setTimeout(ms, cb) { this.timeouts.push({ ms, cb }); return this }
  destroy(err) {
    if (this.destroyed) return this
    this.destroyed = true
    if (this.res && !this.res.destroyed) this.res.destroy(err)
    if (err) this.emit('error', err)
    this.emit('close')
    return this
  }
}

function installMock(handler) {
  const original = https.request
  const requests = []
  https.request = (options, cb) => {
    const req = new MockReq(options, (r) => handler(r, cb))
    requests.push(req)
    return req
  }
  return { requests, restore: () => { https.request = original } }
}

function makeRes(cb, req, { status = 200, headers = {}, chunks = [], end = true } = {}) {
  const res = new Readable({ read() {} })
  res.statusCode = status
  res.headers = headers
  req.res = res
  for (const c of chunks) res.push(c)
  if (end) res.push(null)
  cb(res)
  return res
}

async function collect(stream) {
  const out = []
  for await (const chunk of stream) out.push(Buffer.from(chunk))
  return Buffer.concat(out).toString('utf8')
}

// ---------- decodeBody ----------

test('decodeBody passes identity through untouched', async () => {
  const src = Readable.from([Buffer.from('plain')])
  const { stream, drop } = decodeBody(src, { 'content-length': '5' })
  assert.equal(stream, src)
  assert.deepEqual(drop, [])
  assert.equal(await collect(stream), 'plain')
})

test('decodeBody decodes gzip, x-gzip, deflate and br, dropping frame headers', async () => {
  const text = 'hello compressed world '.repeat(20)
  const cases = [
    ['gzip', zlib.gzipSync(text)],
    ['x-gzip', zlib.gzipSync(text)],
    ['deflate', zlib.deflateSync(text)],
    ['br', zlib.brotliCompressSync(text)],
  ]
  for (const [enc, bytes] of cases) {
    const src = Readable.from([bytes])
    const { stream, drop } = decodeBody(src, { 'content-encoding': enc, 'content-length': String(bytes.length) })
    assert.deepEqual(drop, ['content-encoding', 'content-length'])
    assert.equal(await collect(stream), text, enc)
  }
})

test('decodeBody: corrupt compressed frame errors the decoder AND destroys the source', async () => {
  const bad = zlib.gzipSync(Buffer.from('hello world')).subarray(0, 6)
  const src = Readable.from([bad])
  const { stream } = decodeBody(src, { 'content-encoding': 'gzip' })
  await assert.rejects(collect(stream))
  await tick()
  assert.equal(src.destroyed, true)
})

test('decodeBody: source error destroys the decoder', async () => {
  const src = new Readable({ read() {} })
  const { stream } = decodeBody(src, { 'content-encoding': 'gzip' })
  const failed = assert.rejects(collect(stream), /source broke/)
  src.destroy(new Error('source broke'))
  await failed
  await tick()
  assert.equal(stream.destroyed, true)
})

// ---------- option validation ----------

test('createDirectFetch rejects NaN/overflow/negative/non-number timeoutMs', () => {
  for (const bad of [NaN, Infinity, -Infinity, -1, 2147483648, '30000', null]) {
    assert.throws(() => createDirectFetch({ timeoutMs: bad }), RangeError, String(bad))
  }
  assert.equal(typeof createDirectFetch({ timeoutMs: 0 }), 'function')
  assert.equal(typeof createDirectFetch({ timeoutMs: 2147483647 }), 'function')
  assert.equal(typeof createDirectFetch(), 'function')
})

test('only https is allowed', async () => {
  const fetch = createDirectFetch()
  await assert.rejects(fetch('http://example.test/'), /only https/)
})

// ---------- Request inheritance ----------

test('inherits method, headers and body from a Request; init overrides win', async (t) => {
  const mock = installMock((req, cb) => makeRes(cb, req, { chunks: [Buffer.from('ok')] }))
  t.after(mock.restore)
  const fetch = createDirectFetch()
  const request = new Request('https://example.test/path?q=1', {
    method: 'POST', body: 'hello', headers: { 'x-a': '1' },
  })
  const res = await fetch(request)
  assert.equal(await res.text(), 'ok')
  const req = mock.requests[0]
  assert.equal(req.options.method, 'POST')
  assert.equal(req.options.path, '/path?q=1')
  assert.equal(req.options.headers['x-a'], '1')
  assert.equal(req.options.headers['content-length'], '5')
  assert.equal(Buffer.concat(req.chunks).toString(), 'hello')
  assert.equal(req.options.agent.keepAlive, true)
  assert.equal(req.options.protocol, 'https:')

  const res2 = await fetch(request, { method: 'PUT', body: 'bye' })
  await res2.text()
  const req2 = mock.requests[1]
  assert.equal(req2.options.method, 'PUT')
  assert.equal(req2.options.headers['content-length'], '3')
  assert.equal(Buffer.concat(req2.chunks).toString(), 'bye')
})

test('inherits an already-aborted signal from a Request; no request is made', async (t) => {
  const mock = installMock(() => assert.fail('must not send'))
  t.after(mock.restore)
  const controller = new AbortController()
  controller.abort()
  const request = new Request('https://example.test/', { method: 'POST', body: 'x', signal: controller.signal })
  const fetch = createDirectFetch()
  await assert.rejects(fetch(request), (e) => e.name === 'AbortError')
  assert.equal(mock.requests.length, 0)
})

// ---------- abort listener lifecycle ----------

test('exactly one abort listener while pending, removed after body completes', async (t) => {
  let deliver
  const mock = installMock((req, cb) => { deliver = () => makeRes(cb, req, { chunks: [Buffer.from('ok')] }) })
  t.after(mock.restore)
  const controller = new AbortController()
  const fetch = createDirectFetch()
  const pending = fetch('https://example.test/', { signal: controller.signal })
  await tick()
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  await tick() // let the mock's setImmediate response handler install `deliver`
  deliver()
  const res = await pending
  assert.equal(await res.text(), 'ok')
  await tick()
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  // idle timeout cleared on completion
  assert.equal(mock.requests[0].timeouts.at(-1).ms, 0)
})

test('abort before response rejects AbortError and destroys the request', async (t) => {
  const mock = installMock(() => {}) // never responds
  t.after(mock.restore)
  const controller = new AbortController()
  const fetch = createDirectFetch()
  const pending = fetch('https://example.test/', { signal: controller.signal })
  await tick()
  controller.abort()
  await assert.rejects(pending, (e) => e.name === 'AbortError')
  assert.equal(mock.requests[0].destroyed, true)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('abort during body streaming errors the web stream and destroys request+response', async (t) => {
  const mock = installMock((req, cb) => makeRes(cb, req, { chunks: [Buffer.from('part')], end: false }))
  t.after(mock.restore)
  const controller = new AbortController()
  const fetch = createDirectFetch()
  const res = await fetch('https://example.test/', { signal: controller.signal })
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString(), 'part')
  controller.abort()
  await assert.rejects(reader.read(), (e) => e.name === 'AbortError')
  await tick()
  assert.equal(mock.requests[0].destroyed, true)
  assert.equal(mock.requests[0].res.destroyed, true)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('cancelling the Response body destroys the original http response and request', async (t) => {
  const mock = installMock((req, cb) => makeRes(cb, req, { chunks: [Buffer.from('part')], end: false }))
  t.after(mock.restore)
  const fetch = createDirectFetch()
  const res = await fetch('https://example.test/')
  await res.body.cancel()
  await tick()
  assert.equal(mock.requests[0].res.destroyed, true)
  assert.equal(mock.requests[0].destroyed, true)
})

// ---------- body encoding ----------

test('FormData is rejected clearly, without sending a request or wrong content-length', async (t) => {
  const mock = installMock(() => assert.fail('must not send'))
  t.after(mock.restore)
  const form = new FormData()
  form.set('a', '1')
  const fetch = createDirectFetch()
  await assert.rejects(
    fetch('https://example.test/', { method: 'POST', body: form }),
    (e) => e instanceof TypeError && /FormData/.test(e.message),
  )
  assert.equal(mock.requests.length, 0)
})

test('URLSearchParams body is urlencoded with correct content-length and content-type', async (t) => {
  const mock = installMock((req, cb) => makeRes(cb, req, { chunks: [Buffer.from('ok')] }))
  t.after(mock.restore)
  const fetch = createDirectFetch()
  const res = await fetch('https://example.test/', { method: 'POST', body: new URLSearchParams({ a: '1', b: '2' }) })
  await res.text()
  const req = mock.requests[0]
  const sent = Buffer.concat(req.chunks).toString()
  assert.equal(sent, 'a=1&b=2')
  assert.equal(req.options.headers['content-length'], String(Buffer.byteLength(sent)))
  assert.equal(req.options.headers['content-type'], 'application/x-www-form-urlencoded;charset=UTF-8')
})

test('oversize stream body: reading stops, source is cancelled and the lock released', async (t) => {
  const mock = installMock(() => assert.fail('must not send'))
  t.after(mock.restore)
  let cancelled = null
  const chunk = new Uint8Array(1024 * 1024)
  let n = 0
  const body = new ReadableStream({
    pull(c) { if (n++ < 70) c.enqueue(chunk); else c.close() },
    cancel(reason) { cancelled = reason },
  })
  const fetch = createDirectFetch()
  await assert.rejects(fetch('https://example.test/', { method: 'POST', body }), /request body too large/)
  assert.ok(cancelled instanceof Error)
  assert.equal(body.locked, false)
  assert.equal(mock.requests.length, 0)
})

test('errored stream body: fetch rejects and the reader lock is released', async (t) => {
  const mock = installMock(() => assert.fail('must not send'))
  t.after(mock.restore)
  const body = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array([1])); c.error(new Error('boom')) },
  })
  const fetch = createDirectFetch()
  await assert.rejects(fetch('https://example.test/', { method: 'POST', body }), /boom/)
  assert.equal(body.locked, false)
  assert.equal(mock.requests.length, 0)
})

test('unsupported body rejects clearly', async () => {
  const fetch = createDirectFetch()
  await assert.rejects(fetch('https://example.test/', { method: 'POST', body: { a: 1 } }), /unsupported request body/)
})

// ---------- response decoding ----------

test('gzip response is decoded and content-encoding/content-length are dropped', async (t) => {
  const text = 'decoded response body'
  const bytes = zlib.gzipSync(text)
  const mock = installMock((req, cb) => makeRes(cb, req, {
    headers: { 'content-encoding': 'gzip', 'content-length': String(bytes.length), 'x-keep': 'yes' },
    chunks: [bytes],
  }))
  t.after(mock.restore)
  const fetch = createDirectFetch()
  const res = await fetch('https://example.test/')
  assert.equal(res.headers.get('content-encoding'), null)
  assert.equal(res.headers.get('content-length'), null)
  assert.equal(res.headers.get('x-keep'), 'yes')
  assert.equal(await res.text(), text)
  await tick()
  assert.equal(mock.requests[0].destroyed, false) // completed normally: keep-alive preserved
})

test('corrupt gzip response rejects the body and destroys the underlying response', async (t) => {
  const bad = zlib.gzipSync(Buffer.from('hello world')).subarray(0, 6)
  const mock = installMock((req, cb) => makeRes(cb, req, { headers: { 'content-encoding': 'gzip' }, chunks: [bad] }))
  t.after(mock.restore)
  const fetch = createDirectFetch()
  const res = await fetch('https://example.test/')
  await assert.rejects(res.text())
  await tick()
  assert.equal(mock.requests[0].res.destroyed, true)
  assert.equal(mock.requests[0].destroyed, true)
})

test('HEAD and 204 resolve with null body and detach the abort listener', async (t) => {
  const mock = installMock((req, cb) => makeRes(cb, req, {
    status: req.options.method === 'HEAD' ? 200 : 204, chunks: [Buffer.from('ignored')],
  }))
  t.after(mock.restore)
  const controller = new AbortController()
  const fetch = createDirectFetch()
  const head = await fetch('https://example.test/', { method: 'HEAD', signal: controller.signal })
  assert.equal(head.body, null)
  const noContent = await fetch('https://example.test/', { signal: controller.signal })
  assert.equal(noContent.status, 204)
  assert.equal(noContent.body, null)
  await tick()
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

// ---------- timeout & no retry ----------

test('timeout fires with the configured ms and rejects TimeoutError; no retry', async (t) => {
  const mock = installMock(() => {}) // never responds
  t.after(mock.restore)
  const fetch = createDirectFetch({ timeoutMs: 1234 })
  const pending = fetch('https://example.test/')
  await tick()
  const req = mock.requests[0]
  assert.equal(req.timeouts[0].ms, 1234)
  req.timeouts[0].cb()
  await assert.rejects(pending, (e) => e.name === 'TimeoutError')
  assert.equal(req.destroyed, true)
  await tick()
  assert.equal(mock.requests.length, 1) // exactly one attempt, no automatic retry
})

test('request error rejects and is not retried', async (t) => {
  const mock = installMock((req) => req.destroy(new Error('socket hang up')))
  t.after(mock.restore)
  const fetch = createDirectFetch()
  await assert.rejects(fetch('https://example.test/'), /socket hang up/)
  await tick()
  assert.equal(mock.requests.length, 1)
})

// ---------- proxy fallback ----------

const proxyRefused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })

test('proxy ECONNREFUSED falls back to direct once for a replayable body', async () => {
  let directCalls = 0
  const hostFetch = async () => { throw proxyRefused() }
  const directFetch = async () => { directCalls++; return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }) }
  const fetch = createResilientFetch({ hostFetch, directFetch })
  const res = await fetch('https://api.nun.loc.cc/p/v1/chat/completions', { method: 'POST', body: '{"model":"Apex Atlas"}' })
  assert.equal(res.status, 200)
  assert.equal(directCalls, 1)
})

test('proxy fallback never replays a stream body or a caller abort', async () => {
  let directCalls = 0
  const directFetch = async () => { directCalls++; return new Response('{}') }
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{}')); c.close() } })
  const fetch = createResilientFetch({ hostFetch: async () => { throw proxyRefused() }, directFetch })
  await assert.rejects(fetch('https://api.nun.loc.cc/p/v1/chat/completions', { method: 'POST', body: stream }))
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const fetchAbort = createResilientFetch({ hostFetch: async () => { throw abort }, directFetch })
  await assert.rejects(fetchAbort('https://api.nun.loc.cc/p/v1/models'))
  assert.equal(directCalls, 0)
})

test('proxy failure detection is narrow and direct can be disabled', async () => {
  assert.equal(isProxyFailure(proxyRefused()), true)
  assert.equal(isProxyFailure(new Error('socket hang up')), false)
  assert.equal(isProxyFailure(Object.assign(new Error('aborted'), { name: 'AbortError' })), false)
  let directCalls = 0
  const fetch = createResilientFetch({
    hostFetch: async () => { throw proxyRefused() },
    directFetch: async () => { directCalls++; return new Response('{}') },
    allowDirect: false,
  })
  await assert.rejects(fetch('https://api.nun.loc.cc/p/v1/models'))
  assert.equal(directCalls, 0)
})

test('ETIMEDOUT is not a proxy failure and never replays a generation POST', async () => {
  const timeout = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } })
  assert.equal(isProxyFailure(timeout()), false)
  let directCalls = 0
  const fetch = createResilientFetch({
    hostFetch: async () => { throw timeout() },
    directFetch: async () => { directCalls++; return new Response('{}') },
  })
  await assert.rejects(fetch('https://api.nun.loc.cc/p/v1/chat/completions', { method: 'POST', body: '{"model":"Apex Atlas"}' }), /fetch failed/)
  assert.equal(directCalls, 0)
})
