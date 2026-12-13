import test from 'node:test'
import assert from 'node:assert/strict'
import { createPanel, redact, windowsOf, cookieOf } from '../src/panel.mjs'

const auth = { type: 'api', key: 'fixture-key', metadata: { baseURL: 'https://api.nun.loc.cc/abcdef0123456789/v1', cookieHeader: 'sid=fixture' } }
const panel = (impl) => createPanel({ fetchImpl: impl, resolveAuth: async () => auth })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('redaction removes credentials recursively but keeps usage fields', () => {
  const out = redact({ key: 'sk-live', nested: { cookieHeader: 'x', token: 'y', value: 3 }, user: { id: 7, name: 'n', password: 'p', key: 'k', balance: 1 }, list: [{ secret: 's', model: 'Apex Atlas' }] })
  assert.deepEqual(out, { nested: { value: 3 }, user: { id: 7, name: 'n', balance: 1 }, list: [{ model: 'Apex Atlas' }] })
})

test('balance stays aside (no fabricated percentage) and missing values are omitted', () => {
  const w = windowsOf({ balance: { value: 128, found: true }, used: { value: 12 }, requests: { total: 40 } })
  assert.equal(w.windows[0].name, '余额'); assert.equal(w.windows[0].aside, true)
  assert.equal(w.windows[0].used, undefined); assert.match(w.windows[0].display, /128/); assert.match(w.windows[0].display, /12/)
  assert.equal(w.balance, 128); assert.equal(w.spent, 12)
  assert.deepEqual(windowsOf({ balance: { value: null, found: false, reason: 'no_key' } }).windows, [])
  assert.equal(windowsOf({ balance: { value: '128' } }).windows.length, 0)
})

test('missing cookie degrades to kept without touching the network', async () => {
  let hits = 0
  const p = createPanel({ fetchImpl: async () => { hits++; return json({}) }, resolveAuth: async () => ({ type: 'api', key: 'k' }) })
  const u = await p.usage({ type: 'api', key: 'k' })
  assert.equal(hits, 0); assert.equal(u.signIn, 'kept'); assert.deepEqual(u.windows, []); assert.match(u.error, /Cookie/)
  assert.equal(cookieOf({ metadata: { cookieHeader: 'a=1\r\nb=2' } }), '')
})

test('usage reads /api/me once per minute per cookie', async () => {
  let hits = 0
  const p = panel(async () => { hits++; return json({ user: { name: 'n' }, balance: { value: 5 }, used: { value: 1 }, requests: { total: 2 } }) })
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

test('shared panel read isolates waiter cancellation and cache values', async () => {
  let hits = 0, release
  const p = panel(async () => { hits++; await new Promise(r => { release = r }); return json({ user: { name: 'n' }, balance: { value: 7 } }) })
  const controller = new AbortController()
  const cancelled = p.tools.nunloc_account.execute({}, { abort: controller.signal })
  await new Promise(r => setTimeout(r, 5))
  const joined = p.tools.nunloc_account.execute({})
  controller.abort()
  assert.equal((await cancelled).code, 'panel_cancelled')
  release()
  const result = await joined
  assert.equal(result.ok, true)
  result.account.user.name = 'mutated'
  const cached = await p.tools.nunloc_account.execute({})
  assert.equal(cached.account.user.name, 'n')
  assert.equal(hits, 1)
})

test('panel deadline releases single flight even when fetch ignores abort', async () => {
  let hits = 0, release, cancelled = false
  const p = panel(async () => {
    hits++
    if (hits === 1) return new Promise(resolve => { release = () => resolve(new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { 'content-type': 'application/json' } })) })
    return json({ balance: { value: 9 } })
  })
  let watchdog
  try {
    const result = await Promise.race([
      p.usage(auth, { timeoutMs: 5 }),
      new Promise(resolve => { watchdog = setTimeout(() => resolve({ error: 'watchdog' }), 100) }),
    ])
    assert.notEqual(result.error, 'watchdog', 'deadline must settle independently of fetch')
    assert.match(result.error, /超时/)
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(cancelled, true, 'late response must be discarded and cancelled')
    assert.equal((await p.usage(auth)).windows[0].balance, 9)
    assert.equal(hits, 2)
  } finally { clearTimeout(watchdog); release?.() }
})

test('pre-aborted panel callers do not start a network read', async () => {
  let hits = 0
  const p = panel(async () => { hits++; return json({}) })
  const controller = new AbortController(); controller.abort()
  assert.equal((await p.tools.nunloc_account.execute({}, { abort: controller.signal })).code, 'panel_cancelled')
  assert.equal(hits, 0)
})

test('panel response size cap counts bytes and cancels an oversized stream', async () => {
  let cancelled = false
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512 * 1024 + 1)) },
    cancel() { cancelled = true },
  })
  const result = await panel(async () => new Response(body, { headers: { 'content-type': 'application/json' } })).tools.nunloc_account.execute({})
  assert.equal(result.ok, false)
  assert.equal(result.code, 'panel_too_large')
  assert.equal(cancelled, true)
})

test('public health uses bounded redacted reads without credentials or caching', async () => {
  let hits = 0
  const p = panel(async (url, init) => {
    hits++
    assert.equal(url, 'https://nun.loc.cc/api/health')
    assert.equal(init.headers.cookie, undefined)
    return json({ version: 'fixture', token: 'secret' })
  })
  assert.deepEqual(await p.tools.nunloc_health.execute({}), { ok: true, health: { version: 'fixture' } })
  await p.tools.nunloc_health.execute({})
  assert.equal(hits, 2)
  const dead = new AbortController(); dead.abort()
  assert.equal((await p.tools.nunloc_health.execute({}, { abort: dead.signal })).code, 'panel_cancelled')
  assert.equal(hits, 2)
  let cancelled = false
  const big = panel(async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512 * 1024 + 1)) },
    cancel() { cancelled = true },
  })))
  assert.equal((await big.tools.nunloc_health.execute({})).code, 'panel_too_large')
  assert.equal(cancelled, true)
})

test('panel 401 is session_required and never marks the API key expired', async () => {
  const p = panel(async () => json({ error: '请先登录。' }, 401))
  const u = await p.usage(auth)
  assert.equal(u.signIn, 'kept'); assert.ok(!('windows' in u) || Array.isArray(u.windows)); assert.equal(u.windows.length, 0)
  assert.match(u.error, /面板会话/)
})

test('a cached panel error stays an error, including across usage and tool calls', async () => {
  let hits = 0
  const p = panel(async () => { hits++; return json({}, 401) })
  const first = await p.tools.nunloc_account.execute({})
  assert.equal(first.code, 'session_required')
  assert.deepEqual(await p.tools.nunloc_account.execute({}), first)
  assert.equal((await p.usage(auth)).signIn, 'kept')
  assert.equal(hits, 3, 'each error path must be fetched again; failed reads are not cached')
})

test('cross-origin redirects omit destination and cause, login remains distinct', async () => {
  const blocked = panel(async () => new Response('unused', { status: 302, headers: { location: 'https://example.org/private-redirect?state=fixture' } }))
  for (const tool of [blocked.tools.nunloc_account, blocked.tools.nunloc_health]) {
    const r1 = await tool.execute({})
    assert.equal(r1.ok, false); assert.equal(r1.code, 'site_blocked')
    assert.match(r1.message, /302.*跨域/)
    assert.doesNotMatch(r1.message, /example.org|private-redirect|fixture|所有请求|无关/)
  }
  const login = panel(async () => new Response(null, { status: 302, headers: { location: '/login' } }))
  const r2 = await login.tools.nunloc_account.execute({})
  assert.equal(r2.ok, false); assert.equal(r2.code, 'session_required')
})

test('tools return redacted data and validated query ranges', async () => {
  const seen = []
  const p = panel(async (url) => {
    seen.push(url)
    if (url.endsWith('/api/health')) return json({ ok: true, version: '2.0.0' })
    if (url.includes('/api/logs')) return json({ page: 1, size: 20, items: [{ model: 'Apex Atlas', key: 'leak', cost: 0.1 }] })
    if (url.includes('/api/dashboard')) return json({ trend: [{ day: '2026-12-13', total: 3 }], key: 'leak' })
    return json({ user: { name: 'n', key: 'leak' }, balance: { value: 9 } })
  })
  const health = await p.tools.nunloc_health.execute({})
  assert.equal(health.ok, true); assert.equal(health.health.version, '2.0.0')
  const acct = await p.tools.nunloc_account.execute({})
  assert.equal(JSON.stringify(acct).includes('leak'), false)
  const logs = await p.tools.nunloc_logs.execute({ page: 0, size: 999, days: 42 })
  assert.equal(logs.ok, true); assert.equal(JSON.stringify(logs).includes('leak'), false)
  assert.ok(seen.some((u) => u.includes('page=1&size=100&days=7')))
  const dash = await p.tools.nunloc_dashboard.execute({ days: 30 })
  assert.ok(seen.some((u) => u.endsWith('/api/dashboard?days=30')))
  assert.equal(JSON.stringify(dash).includes('leak'), false)
})

test('every tool declares a closed schema and an execute function', async () => {
  const p = panel(async () => json({}))
  for (const [name, tool] of Object.entries(p.tools)) {
    assert.match(name, /^[A-Za-z0-9_-]{1,48}$/)
    assert.equal(tool.args.type, 'object'); assert.equal(tool.args.additionalProperties, false)
    assert.equal(typeof tool.execute, 'function')
  }
})

test('a cancelled waiter never poisons the shared panel fetch', async () => {
  let seen = null, release
  const slow = async (url, init) => { seen = init.signal; await new Promise(r => { release = r }); return json({ user: { name: 'n' } }) }
  const live = new AbortController()
  const pending = panel(slow).tools.nunloc_account.execute({}, { abort: live.signal })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(seen.aborted, false, 'one waiter abort must not cancel the shared request')
  live.abort()
  release()
  assert.equal((await pending).code, 'panel_cancelled')
  assert.equal(seen.aborted, false)
})
