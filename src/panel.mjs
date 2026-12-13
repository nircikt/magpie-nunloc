import { createHash } from 'node:crypto'

const SITE = 'https://nun.loc.cc'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

/** True when a Location header leaves the site: our clue that the vendor is redirecting everyone away. */
function foreignLocation(location) {
  if (!location) return false
  try { return new URL(location, SITE).origin !== new URL(SITE).origin } catch { return true }
}
const STRIP = new Set(['key', 'apikey', 'api_key', 'secret', 'cookie', 'cookieheader', 'set-cookie', 'token', 'access_token', 'refresh_token', 'password', 'passwd', 'pass', 'session', 'sessionid', 'csrf', 'csrftoken', 'authorization', 'credential', 'credentials', 'private_key'])
const isSensitive = (k) => STRIP.has(k.toLowerCase()) || /_(key|secret|token|password|passwd|session)$/i.test(k)
const USER_KEYS = new Set(['id', 'uid', 'name', 'username', 'display_name', 'nickname', 'created_at', 'created', 'status', 'enabled', 'email', 'balance', 'used', 'requests', 'last_used'])
const MAX_BYTES = 512 * 1024

export function redact(value, depth = 0) {
  if (depth > 8 || value == null) return value
  if (Array.isArray(value)) return value.slice(0, 500).map((v) => redact(v, depth + 1))
  if (typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (isSensitive(k)) continue
    out[k] = k === 'user' && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([uk]) => USER_KEYS.has(uk)).map(([uk, uv]) => [uk, redact(uv, depth + 1)])) : redact(v, depth + 1)
  }
  return out
}

export function cookieOf(auth) {
  const raw = auth?.metadata?.cookieHeader
  if (typeof raw !== 'string' || !raw.trim() || /[\r\n]/.test(raw)) return ''
  return raw.trim()
}

export function windowsOf(me) {
  const windows = []
  const bal = me?.balance && typeof me.balance === 'object' ? me.balance : null
  const used = me?.used && typeof me.used === 'object' ? me.used : null
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const balance = num(bal?.value)
  const spent = num(used?.value)
  if (balance !== null) {
    // Money-like balance: shown on the card, never used for routing weight (no honest percentage base).
    windows.push({ name: '余额', aside: true, display: spent !== null ? `还剩 ${balance} · 已用 ${spent}` : `还剩 ${balance}`, balance })
  } else if (spent !== null) {
    windows.push({ name: '已用余额', aside: true, display: `已用 ${spent}` })
  }
  const requests = num(me?.requests?.total)
  if (requests !== null && requests > 0) windows.push({ name: '累计请求', aside: true, display: `${requests} 次` })
  return { windows, balance, spent }
}

export function createPanel({ fetchImpl, resolveAuth } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl required')
  if (typeof resolveAuth !== 'function') throw new Error('resolveAuth required')
  const cache = new Map()
  const inflight = new Map()

  async function get(path, cookie, { deadlineMs = 20000, signal } = {}) {
    const id = createHash('sha256').update(`${cookie}\0${path}`).digest('hex')
    const hit = cache.get(id)
    if (hit && hit.until > Date.now()) return hit.value
    if (inflight.has(id)) return inflight.get(id)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('deadline')), deadlineMs)
    timer.unref?.()
    const onHostAbort = () => controller.abort(new Error('aborted'))
    if (signal?.aborted) controller.abort(new Error('aborted'))
    else signal?.addEventListener?.('abort', onHostAbort, { once: true })
    const job = (async () => {
      let value
      try {
        const res = await fetchImpl(`${SITE}${path}`, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { accept: 'application/json', cookie, 'user-agent': UA, 'accept-encoding': 'identity' },
        })
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location') || ''
          if (foreignLocation(location)) throw Object.assign(new Error(`站点当前对所有请求回 ${res.status} 跳转（${location.slice(0, 60)}）：站点维护或风控，与 Cookie 无关`), { code: 'site_blocked', status: res.status })
          throw Object.assign(new Error('面板跳转了登录页（会话可能失效）'), { code: 'session_required', status: 302 })
        }
        if (res.status === 401 || res.status === 403) throw Object.assign(new Error('面板会话已过期，请重新导入 Cookie'), { code: 'session_required', status: res.status })
        if (!res.ok) throw Object.assign(new Error(`面板返回 ${res.status}`), { code: 'panel_http', status: res.status })
        const text = await res.text()
        if (text.length > MAX_BYTES) throw Object.assign(new Error('面板响应过大'), { code: 'panel_too_large' })
        value = JSON.parse(text)
        cache.set(id, { value, until: Date.now() + 60000 })
        if (cache.size > 64) cache.delete(cache.keys().next().value)
        return value
      } catch (err) {
        cache.set(id, { value: null, until: Date.now() + 5000 })
        throw err
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onHostAbort)
        inflight.delete(id)
      }
    })()
    inflight.set(id, job)
    return job
  }

  async function call(path, account, options) {
    const auth = await resolveAuth(account)
    const cookie = cookieOf(auth)
    if (!cookie) throw Object.assign(new Error('未导入面板 Cookie，无法读取余额/日志；API Key 仍可正常聊天'), { code: 'session_required' })
    return get(path, cookie, options)
  }
  const guard = async (fn) => {
    try { return await fn() } catch (err) {
      return { ok: false, code: err?.code ?? 'panel_error', message: String(err?.message ?? err) }
    }
  }
  const args = (props = {}, required = []) => ({ type: 'object', properties: { account: { type: 'string', description: 'NunLoc 账号 id（只有一个账号时可省略）' }, ...props }, required, additionalProperties: false })

  return {
    async usage(auth, ctx = {}) {
      const cookie = cookieOf(auth)
      if (!cookie) return { plan: 'NunLoc', windows: [], error: '未导入面板 Cookie：只能聊天，余额与日志需在登录时附带面板 Cookie', signIn: 'kept' }
      try {
        const me = await get('/api/me', cookie, { deadlineMs: Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? ctx.timeoutMs : 20000, signal: ctx.signal })
        const { windows } = windowsOf(me)
        return { plan: 'NunLoc', user: me?.user?.name ?? me?.user?.username, windows }
      } catch (err) {
        return { plan: 'NunLoc', windows: [], error: String(err?.message ?? err).slice(0, 200), ...(err?.code === 'session_required' ? { signIn: 'kept' } : {}) }
      }
    },
    tools: {
      nunloc_health: {
        name: 'NunLoc 站点状态',
        description: '读取 nun.loc.cc 的公开健康信息（版本、登录方式开关），不需要登录。',
        args: args(),
        async execute(_args = {}, ctx = {}) {
          return guard(async () => {
            const res = await fetchImpl(`${SITE}/api/health`, { redirect: 'manual', signal: ctx?.abort, headers: { accept: 'application/json', 'user-agent': UA } })
            if (res.status >= 300 && res.status < 400) {
              const location = res.headers.get('location') || ''
              if (foreignLocation(location)) throw Object.assign(new Error(`站点当前对所有请求回 ${res.status} 跳转（${location.slice(0, 60)}）：站点维护或风控，与账号无关`), { code: 'site_blocked' })
            }
            if (!res.ok) throw Object.assign(new Error(`健康检查返回 ${res.status}`), { code: 'panel_http' })
            return { ok: true, health: await res.json() }
          })
        },
      },
      nunloc_account: {
        name: 'NunLoc 账号与余额',
        description: '读取当前面板账号、余额、已用余额、请求统计与连接地址（需面板 Cookie）。',
        args: args(),
        async execute({ account } = {}, ctx = {}) { return guard(async () => ({ ok: true, account: redact(await call('/api/me', account, { signal: ctx?.abort })) })) },
      },
      nunloc_dashboard: {
        name: 'NunLoc 用量看板',
        description: '读取请求趋势与模型分布（days: 7 或 30，默认 7）。',
        args: args({ days: { type: 'integer', enum: [7, 30], description: '统计天数' } }),
        async execute({ account, days = 7 } = {}, ctx = {}) {
          const d = days === 30 ? 30 : 7
          return guard(async () => ({ ok: true, dashboard: redact(await call(`/api/dashboard?days=${d}`, account, { signal: ctx?.abort })) }))
        },
      },
      nunloc_logs: {
        name: 'NunLoc 调用日志',
        description: '分页读取调用日志（page 从 1 开始，size ≤ 100，days 为 0/7/30/90）。',
        args: args({ page: { type: 'integer', minimum: 1 }, size: { type: 'integer', minimum: 1, maximum: 100 }, days: { type: 'integer', enum: [0, 7, 30, 90] } }),
        async execute({ account, page = 1, size = 20, days = 7 } = {}, ctx = {}) {
          const p = Math.max(1, Math.min(10000, Number.isFinite(page) ? Math.trunc(page) : 1))
          const s = Math.max(1, Math.min(100, Number.isFinite(size) ? Math.trunc(size) : 20))
          const d = [0, 7, 30, 90].includes(days) ? days : 7
          return guard(async () => ({ ok: true, logs: redact(await call(`/api/logs?page=${p}&size=${s}&days=${d}`, account, { signal: ctx?.abort })) }))
        },
      },
    },
  }
}
