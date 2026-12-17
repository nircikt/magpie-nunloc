import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelay } from '../src/relay.mjs'

const base = 'https://api.nun.loc.cc/' + 'abcdef0123456789' + '/v1'
const key = 'fixture-key'
const make = (impl, extra = {}) => createRelay({ fetchImpl: impl, baseURL: base, key, timeoutMs: 2000, idleMs: 2000, ...extra })
const okJson = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

test('generic limit and rate words no longer become 429', async () => {
  const other = await make(async () => okJson({ error: { message: 'Failed to generate a response' } }))(base + '/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(other.status, 400)
  const context = await make(async () => okJson({ error: { code: 'context_length_exceeded', message: 'context length exceeded' } }))(base + '/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(context.status, 400)
})

test('free_usage_limit_reached is a 429 quota error with a conservative retry-after', async () => {
  const state = { cooldowns: new Map(), lastError: null }
  const body = { error: { type: 'rate_limit_error', code: 'free_usage_limit_reached', message: 'retrying' } }
  const res = await make(async () => okJson(body), { state })(base + '/chat/completions', { method: 'POST', body: '{"model":"Apex Atlas"}' })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '60')
  assert.equal(state.lastError.code, 'free_usage_limit_reached')
  assert.equal(state.lastError.model, 'Apex Atlas')
  assert.ok(state.cooldowns.get('*').until > Date.now())
})

test('an active cooldown fast-fails the next POST without calling upstream', async () => {
  const state = { cooldowns: new Map(), lastError: null }
  let count = 0
  const relay = make(async () => { count++; return okJson({ error: { code: 'free_usage_limit_reached', message: 'limit' } }) }, { state })
  assert.equal((await relay(base + '/chat/completions', { method: 'POST', body: '{"model":"Apex Atlas"}' })).status, 429)
  const second = await relay(base + '/chat/completions', { method: 'POST', body: '{"model":"Apex Atlas"}' })
  assert.equal(second.status, 429)
  assert.match((await second.json()).error.message, /未发出/)
  assert.equal(count, 1)
})

test('an event-stream error frame records the free-pool cooldown', async () => {
  const state = { cooldowns: new Map(), lastError: null }
  const body = '{"error":{"code":"free_usage_limit_reached"}}'
  const relay = make(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), { state })
  const res = await relay(base + '/chat/completions', { method: 'POST', body: '{"model":"Prime Sirius"}' })
  assert.equal(await res.text(), body)
  assert.equal(state.lastError.code, 'free_usage_limit_reached')
  assert.equal(state.lastError.model, 'Prime Sirius')
})

// END
