import test from 'node:test'
import assert from 'node:assert/strict'
import { createPanel, windowsOf, cookieOf } from '../src/panel.mjs'

const auth = { type: 'api', key: 'fixture-key', metadata: { cookieHeader: 'sid=fixture' } }
const panel = (impl) => createPanel({ fetchImpl: impl })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('balance stays aside (no fabricated percentage) and missing values are omitted', () => {
  const w = windowsOf({ balance: { value: 128, found: true }, used: { value: 12 }, requests: { total: 40 } })
  assert.equal(w.windows[0].name, '余额'); assert.equal(w.windows[0].aside, true)
  assert.equal(w.windows[0].used, undefined); assert.match(w.windows[0].display, /128/); assert.match(w.windows[0].display, /12/)
  assert.equal(w.balance, 128); assert.equal(w.spent, 12)
  const noKey = windowsOf({ user: { name: 'n' }, balance: { value: null, found: false, reason: 'no_key' } })
  assert.equal(noKey.windows.length, 1)
  assert.equal(noKey.windows[0].name, '面板状态')
  assert.equal(noKey.windows[0].display, '面板账号未绑定 Key')
  assert.equal(windowsOf({ balance: { value: '128' } }).windows.length, 0)
})

test('missing cookie degrades to kept without touching the network', async () => {
  let hits = 0
  const p = panel(async () => { hits++; return json({}) })
  const u = await p.usage({ type: 'api', key: 'k' })
  assert.equal(hits, 0); assert.equal(u.signIn, 'kept'); assert.deepEqual(u.windows, []); assert.match(u.error, /Cookie/)
  assert.equal(cookieOf({ metadata: { cookieHeader: 'a=1\r\nb=2' } }), '')
})

test('panel exposes usage only and no tools', async () => {
  const p = panel(async () => json({ user: { name: 'n' } }))
  assert.deepEqual(Object.keys(p), ['usage'])
  assert.equal('tools' in p, false)
  assert.equal('tool' in p, false)
  assert.equal((await p.usage(auth)).user, 'n')
})

test('usage reads /api/me once per minute per cookie', async () => {
  let hits = 0
  const p = panel(async (url) => { hits++; assert.equal(url, 'https://nun.loc.cc/api/me'); return json({ user: { name: 'n' }, balance: { value: 5 }, used: { value: 1 }, requests: { total: 2 } }) })
  const a = await p.usage(auth); const b = await p.usage(auth)
  assert.equal(hits, 1); assert.equal(a.plan, 'NunLoc'); assert.equal(b.windows[0].balance, 5)
})

test('active usage refresh bypasses the one-minute cache', async () => {
  let hits = 0
  const p = panel(async () => json({ user: { name: 'n' }, balance: { value: ++hits } }))
  assert.equal((await p.usage(auth)).windows[0].balance, 1)
  assert.equal((await p.usage(auth)).windows[0].balance, 1)
  assert.equal((await p.usage(auth, { refresh: true })).windows[0].balance, 2)
  assert.equal(hits, 2)
})

test('HTTP 200 with missing, null, empty object, or array user is kept and never cached', async () => {
  let hits = 0
  const p = panel(async () => {
    hits++
    if (hits === 1) return json({ balance: { value: 99 } })
    if (hits === 2) return json({ user: null, balance: { value: 99 } })
    if (hits === 3) return json({ user: {}, balance: { value: 99 } })
    if (hits === 4) return json({ user: [], balance: { value: 99 } })
    return json({ user: { name: 'valid' }, balance: { value: 7 } })
  })
  for (let i = 0; i < 4; i++) {
    const u = await p.usage(auth)
    assert.equal(u.signIn, 'kept')
    assert.deepEqual(u.windows, [])
    assert.match(u.error, /HTTP 200.*user.*未登录/)
  }
  const good = await p.usage(auth)
  assert.equal(good.user, 'valid'); assert.equal(good.windows[0].balance, 7)
  assert.equal(hits, 5)
})

test('shared usage read isolates waiter cancellation and cache values', async () => {
  let hits = 0, release
  const p = panel(async () => { hits++; await new Promise(r => { release = r }); return json({ user: { name: 'n' }, balance: { value: 7 } }) })
  const controller = new AbortController()
  const cancelled = p.usage(auth, { signal: controller.signal })
  await new Promise(r => setTimeout(r, 5))
  const joined = p.usage(auth)
  controller.abort()
  const canceledResult = await cancelled
  assert.match(canceledResult.error, /取消/)
  release()
  const result = await joined
  assert.equal(result.user, 'n')
  assert.equal(hits, 1)
  assert.equal((await p.usage(auth)).user, 'n')
})

test('panel deadline releases single flight when fetch ignores abort', async () => {
  let hits = 0, release, cancelled = false
  const p = panel(async () => {
    hits++
    if (hits === 1) return new Promise(resolve => { release = () => resolve(new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { 'content-type': 'application/json' } })) })
    return json({ user: { name: 'valid' }, balance: { value: 9 } })
  })
  let watchdog
  try {
    const result = await Promise.race([
      p.usage(auth, { timeoutMs: 5 }),
      new Promise(resolve => { watchdog = setTimeout(() => resolve({ error: 'watchdog' }), 100) }),
    ])
    assert.notEqual(result.error, 'watchdog', 'deadline must settle independently of fetch')
    assert.equal(result.signIn, 'kept')
    assert.match(result.error, /超时/)
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(cancelled, true, 'late response must be discarded and cancelled')
    assert.equal((await p.usage(auth)).windows[0].balance, 9)
    assert.equal(hits, 2)
  } finally { clearTimeout(watchdog); release?.() }
})

test('pre-aborted usage caller does not start a network read', async () => {
  let hits = 0
  const p = panel(async () => { hits++; return json({ user: { name: 'n' } }) })
  const controller = new AbortController(); controller.abort()
  const result = await p.usage(auth, { signal: controller.signal })
  assert.match(result.error, /取消/)
  assert.equal(hits, 0)
})

test('usage response size cap counts bytes and cancels an oversized stream', async () => {
  let cancelled = false
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512 * 1024 + 1)) },
    cancel() { cancelled = true },
  })
  const result = await panel(async () => new Response(body, { headers: { 'content-type': 'application/json' } })).usage(auth)
  assert.match(result.error, /字节上限/)
  assert.equal(result.signIn, 'kept')
  assert.equal(cancelled, true)
})

test('panel body read is abandoned when fetch ignores abort', async () => {
  let cancelled = false
  const body = new ReadableStream({ pull() {}, cancel() { cancelled = true } })
  const p = panel(async () => new Response(body, { headers: { 'content-type': 'application/json' } }))
  const result = await Promise.race([
    p.usage(auth, { timeoutMs: 5 }),
    new Promise(resolve => setTimeout(() => resolve({ error: 'watchdog' }), 200)),
  ])
  assert.notEqual(result.error, 'watchdog')
  assert.match(result.error, /超时/)
  assert.equal(cancelled, true)
})

test('an HTML response is reported as blocked instead of a JSON parse error', async () => {
  const p = panel(async () => new Response('<html>challenge</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
  const result = await p.usage(auth)
  assert.equal(result.signIn, 'kept')
  assert.match(result.error, /非 JSON/)
})

test('current-window and last-used values are shown without inventing a percentage', () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const out = windowsOf({ user: { name: 'n' }, balance: { value: 1 }, requests: { total: 10, current: 2, last_used: nowSeconds - 120 } })
  const names = out.windows.map(w => w.name)
  assert.ok(names.includes('当前窗口'))
  assert.ok(names.includes('最近使用'))
  assert.match(out.windows.find(w => w.name === '最近使用').display, /2 分钟前/)
})

test('panel 401 is session_required and never marks API key expired', async () => {
  const p = panel(async () => json({ error: '请先登录。' }, 401))
  const u = await p.usage(auth)
  assert.equal(u.signIn, 'kept'); assert.equal(u.windows.length, 0)
  assert.match(u.error, /面板会话/)
})

test('failed usage reads are not cached and cross-origin redirects are blocked', async () => {
  let hits = 0
  const p = panel(async () => { hits++; return json({}, 401) })
  for (const _ of [1, 2]) {
    const result = await p.usage(auth)
    assert.equal(result.signIn, 'kept')
  }
  assert.equal(hits, 2)
  const blocked = panel(async () => new Response('unused', { status: 302, headers: { location: 'https://example.org/private-redirect?state=fixture' } }))
  const result = await blocked.usage(auth)
  assert.equal(result.signIn, 'kept')
  assert.match(result.error, /跨域/)
  assert.doesNotMatch(result.error, /example.org|private-redirect|fixture/)
})

test('every remaining usage failure is kept without marking the API key expired', async () => {
  const cases = [
    [async () => json({}, 500), /HTTP 500/],
    [async () => new Response('not-json'), /JSON/],
    [async () => new Response(null, { status: 302, headers: { location: '/login' } }), /登录页/],
    [async () => { throw new Error('network unavailable') }, /network unavailable/],
  ]
  for (const [impl, expected] of cases) {
    const result = await panel(impl).usage(auth)
    assert.equal(result.signIn, 'kept')
    assert.deepEqual(result.windows, [])
    assert.match(result.error, expected)
  }
})

test('a cancelled waiter does not abort the shared usage request', async () => {
  let seen = null, release
  const slow = async (_url, init) => { seen = init.signal; await new Promise(r => { release = r }); return json({ user: { name: 'n' } }) }
  const live = new AbortController()
  const pending = panel(slow).usage(auth, { signal: live.signal })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(seen.aborted, false, 'one waiter abort must not cancel the shared request')
  live.abort()
  release()
  assert.match((await pending).error, /取消/)
  assert.equal(seen.aborted, false)
})
