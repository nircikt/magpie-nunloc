import test from 'node:test'
import assert from 'node:assert/strict'
import { limitLabel, scopeLabel, withStatus } from '../src/status.mjs'

const now = Date.now()
const state = () => ({ cooldowns: new Map(), lastError: null, lastSuccessAt: 0, lastRequest: null })

test('limit labels translate raw upstream codes', () => {
  assert.equal(limitLabel('free_usage_limit_reached'), '免费池额度已用尽')
  assert.equal(limitLabel('rate_limit_error'), '频率限流')
  assert.equal(limitLabel('upstream_retry'), '上游重试中')
  assert.equal(limitLabel('something_new'), 'something_new')
  assert.equal(scopeLabel('*'), '全部模型')
  assert.equal(scopeLabel('Apex Atlas'), 'Apex Atlas')
  assert.equal(scopeLabel('__unknown__'), '未知模型')
})

test('an active pool cooldown is shown as a pool-wide window', () => {
  const s = state()
  s.cooldowns.set('*', { until: now + 30000, code: 'free_usage_limit_reached', scope: '*' })
  const out = withStatus(s, { windows: [{ name: '余额' }] })
  assert.equal(out.windows.length, 2)
  assert.equal(out.windows[1].name, '上游免费池')
  assert.match(out.windows[1].display, /冷却中/)
  assert.match(out.windows[1].display, /全部模型/)
})

test('a model cooldown is shown separately and not as the free pool', () => {
  const s = state()
  s.cooldowns.set('Prime Sirius', { until: now + 10000, code: 'rate_limit_error', scope: 'Prime Sirius' })
  const out = withStatus(s, { windows: [] })
  assert.equal(out.windows[0].name, '模型限流')
  assert.match(out.windows[0].display, /Prime Sirius/)
  assert.doesNotMatch(out.windows[0].display, /上游免费池/)
})

test('a success after an error clears the stale rate-limit window', () => {
  const s = state()
  s.lastError = { at: now - 120000, code: 'rate_limited', model: 'Apex Atlas', scope: 'Apex Atlas', status: 429 }
  s.lastSuccessAt = now - 60000
  s.lastRequest = { at: now - 60000, status: 200, model: 'Apex Atlas', ms: 4000 }
  const out = withStatus(s, { windows: [] })
  assert.deepEqual(out.windows, [])
})

test('a recent error with no later success stays visible with a translated label', () => {
  const s = state()
  s.lastError = { at: now - 120000, code: 'free_usage_limit_reached', model: 'Apex Atlas', scope: '*', status: 429 }
  s.lastRequest = { at: now - 120000, status: 429, model: 'Apex Atlas', ms: 900 }
  const out = withStatus(s, { windows: [] })
  assert.equal(out.windows[0].name, '最近限流')
  assert.match(out.windows[0].display, /免费池额度已用尽/)
  assert.match(out.windows[0].display, /2 分钟前/)
  assert.equal(out.windows[1].name, '最近请求')
  assert.match(out.windows[1].display, /429/)
})

test('a failed request is visible even without a limit error', () => {
  const s = state()
  s.lastRequest = { at: now, status: 502, model: 'Apex Atlas', ms: 1500 }
  const out = withStatus(s, { windows: [] })
  assert.equal(out.windows[0].name, '最近请求')
  assert.match(out.windows[0].display, /502/)
})
