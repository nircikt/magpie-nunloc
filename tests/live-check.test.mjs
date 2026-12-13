import test from 'node:test'
import assert from 'node:assert/strict'
import { liveCheck, parseSSEEvent, verifySSE } from '../scripts/live-check.mjs'

const base = 'https://api.nun.loc.cc/test-prefix/v1'
const key = 'fixture-key'
const stream = chunks => new ReadableStream({
  start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close() },
})

const catalog = data => Response.json({ data })
const model = { id: 'Apex Atlas' }

test('SSE checker counts only visible content and requires DONE; handles split CRLF and EOF', async () => {
  const result = await verifySSE(stream(['data: {"choices":[{"delta":{"content":"po"}}]}\r', '\n\r\ndata: {"choices":[{"delta":{"content":"ng"}}]}\n\ndata: [DONE]']))
  assert.deepEqual(result, { ok: true, reason: 'ok', frames: 2, chars: 4 })
  assert.deepEqual(await verifySSE(stream(['data: {"choices":[{"delta":{"content":"text"}}]}'])), { ok: false, reason: 'missing_done', frames: 1, chars: 4 })
  assert.equal((await verifySSE(stream(['data: {"choices":[{"delta":{"content":"  "}}]}\n\ndata: [DONE]']))).reason, 'empty')
})

test('SSE checker rejects HTTP-200 error frames even with content and DONE', async () => {
  const body = stream(['data: {"error":{"message":"quota"},"choices":[{"delta":{"content":"fake"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n'])
  assert.deepEqual(await verifySSE(body), { ok: false, reason: 'upstream_error', frames: 1, chars: 4 })
  assert.equal(parseSSEEvent('data: {"success":false,"code":"AUTH_UNAUTHORIZED"}').kind, 'error')
  assert.equal((await verifySSE(stream(['data: {"code":"200","choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]']))).ok, true)
})

test('SSE checker rejects empty, malformed, missing-body, oversized and cancelled responses', async () => {
  assert.equal((await verifySSE(stream([': keepalive\n\ndata: [DONE]\n\n']))).reason, 'empty')
  assert.equal((await verifySSE(stream(['data: nope\n\ndata: [DONE]\n\n']))).reason, 'malformed')
  assert.equal((await verifySSE(null)).reason, 'missing_body')
  assert.equal((await verifySSE(stream(['data: [DONE]\n\n']), { maxBytes: 4 })).reason, 'too_large')
  const controller = new AbortController(); controller.abort()
  assert.equal((await verifySSE(stream(['data: [DONE]\n\n']), { signal: controller.signal })).reason, 'cancelled')
})

test('live check never posts after models fails, redirects, or omits Apex Atlas', async () => {
  for (const response of [new Response('no', { status: 401 }), new Response(null, { status: 302, headers: { location: 'https://example.org/' } }), catalog([{ id: 'other' }])]) {
    let posts = 0
    const fetchImpl = async (_url, init) => { if (init.method === 'POST') posts++; return response }
    const result = await liveCheck({ key, base, fetchImpl })
    assert.notEqual(result.exit, 0)
    assert.equal(posts, 0)
  }
  assert.equal((await liveCheck({ key: '', base, fetchImpl: async () => { throw Error('must not run') } })).exit, 3)
})

test('live check sends one POST only after valid catalog, requires SSE success, never prints secrets', async () => {
  let posts = 0
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/models')) return catalog([model])
    posts++
    assert.equal(init.method, 'POST')
    assert.equal(init.headers.authorization, 'Bearer fixture-key')
    return new Response('data: {"choices":[{"delta":{"content":"pong"}}]}\r\n\r\ndata: [DONE]\r\n\r\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const result = await liveCheck({ key, base, fetchImpl })
  assert.equal(result.exit, 0)
  assert.equal(posts, 1)
  const failed = await liveCheck({ key, base, fetchImpl: async url => url.endsWith('/models') ? catalog([model]) : new Response('data: {"error":{"message":"fixture-key"}}\n\ndata: [DONE]', { headers: { 'content-type': 'text/event-stream' } }) })
  assert.equal(failed.exit, 1)
  assert.doesNotMatch(JSON.stringify(failed), /fixture-key/)
})
