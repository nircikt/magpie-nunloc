import { createHash } from 'node:crypto'

const SITE = 'https://nun.loc.cc'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

async function checkResponse(res, path) {
  if (res.ok) return
  await res.body?.cancel().catch(() => {})
  const status = res.status
  const error = (code, message) => Object.assign(new Error(message), { code, status })
  if (status >= 300 && status < 400) {
    const location = res.headers.get('location')
    let target
    try { if (location) target = new URL(location, SITE + path) } catch {}
    if (target && target.origin !== SITE) throw error('site_blocked', `NunLoc 本次请求收到 HTTP ${status} 跨域跳转，已停止转发。`)
    if (/^\/login\/?$/.test(target?.pathname)) throw error('session_required', '面板跳转到登录页，请检查面板会话')
    throw error('panel_redirect', `面板返回 HTTP ${status} 跳转，已停止转发。`)
  }
  if (status === 401 || status === 403) throw error('session_required', `面板会话或权限需检查（HTTP ${status}）`)
  throw error('panel_http', `面板返回 HTTP ${status}`)
}
const MAX_BYTES = 512 * 1024

const abortError = signal => signal?.reason?.code === 'panel_timeout'
  ? Object.assign(new Error('面板读取超时'), { code: 'panel_timeout' })
  : Object.assign(new Error('面板请求已取消'), { code: 'panel_cancelled' })
function waitFor(job, signal) {
  if (!signal) return job
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError(signal))
    signal.addEventListener('abort', abort, { once: true })
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// A fetch implementation is allowed to ignore AbortSignal; the body read must not.
function readWithSignal(reader, signal) {
  if (!signal) return reader.read()
  if (signal.aborted) {
    try { reader.cancel().catch(() => {}) } catch {}
    return Promise.reject(abortError(signal))
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      try { reader.cancel().catch(() => {}) } catch {}
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      value => { cleanup(); resolve(value) },
      err => { cleanup(); reject(err) },
    )
  })
}

async function readTextLimited(body, maxBytes, signal) {
  if (!body) return ''
  const reader = body.getReader()
  const chunks = []
  let size = 0
  const cancel = () => { reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      const { done, value } = await readWithSignal(reader, signal)
      if (done) break
      size += value?.byteLength ?? 0
      if (size > maxBytes) {
        cancel()
        throw Object.assign(new Error('面板响应超过字节上限'), { code: 'panel_too_large' })
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size).toString('utf8')
  } finally {
    signal?.removeEventListener('abort', cancel)
    try { reader.releaseLock() } catch {}
  }
}

export function cookieOf(auth) {
  const raw = auth?.metadata?.cookieHeader
  if (typeof raw !== 'string') return ''
  const cookie = raw.trim().replace(/^cookie:\s*/i, '').trim()
  if (!cookie || /[\r\n]/.test(cookie)) return ''
  return cookie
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
  if (balance === null && typeof bal?.reason === 'string' && bal.reason.trim()) {
    windows.push({ name: '面板状态', aside: true, display: bal.reason === 'no_key' ? '面板账号未绑定 Key' : `余额不可读（${bal.reason.trim().slice(0, 40)}）` })
  }
  if (me?.models_ok === false) windows.push({ name: '面板模型', aside: true, display: '未同步' })
  const requests = num(me?.requests?.total)
  if (requests !== null && requests > 0) windows.push({ name: '累计请求', aside: true, display: `${requests} 次` })
  const current = num(me?.requests?.current)
  if (current !== null && current > 0) windows.push({ name: '当前窗口', aside: true, display: `${current} 次` })
  const lastUsed = num(me?.requests?.last_used)
  if (lastUsed !== null && lastUsed > 0) {
    const seconds = Math.max(0, Date.now() / 1000 - lastUsed)
    const minutes = Math.max(1, Math.round(seconds / 60))
    windows.push({ name: '最近使用', aside: true, display: minutes <= 1 ? '刚刚' : `${minutes} 分钟前` })
  }
  return { windows, balance, spent }
}

export function createPanel({ fetchImpl } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl required')
  const cache = new Map()
  const inflight = new Map()

  async function get(path, cookie, { deadlineMs = 20000, signal, refresh = false, cacheable = true } = {}) {
    if (signal?.aborted) throw abortError(signal)
    const id = createHash('sha256').update(`${cookie}\0${path}`).digest('hex')
    const hit = cache.get(id)
    if (!refresh && cacheable && hit && hit.until > Date.now()) return structuredClone(hit.value)
    if (!inflight.has(id)) {
      // The shared read owns its deadline; an individual waiter's cancellation never poisons it.
      const controller = new AbortController()
      // A waiter's abort never cancels the shared operation for everyone. It rejects
      // only that waiter via waitFor below; the request owns its own deadline/signal.
      const timer = setTimeout(() => controller.abort(Object.assign(new Error('面板读取超时'), { code: 'panel_timeout' })), Math.min(40000, Math.max(1, deadlineMs)))
      const job = (async () => {
        try {
          const request = Promise.resolve().then(() => fetchImpl(`${SITE}${path}`, {
            method: 'GET', redirect: 'manual', signal: controller.signal,
            headers: { accept: 'application/json', ...(cookie ? { cookie } : {}), 'user-agent': UA, 'accept-encoding': 'identity' },
          }))
          request.then(res => {
            if (controller.signal.aborted) res.body?.cancel()?.catch?.(() => {})
          }, () => {}).catch(() => {})
          const res = await waitFor(request, controller.signal)
          await waitFor(checkResponse(res, path), controller.signal)
          const contentType = res.headers.get('content-type') || ''
          if (contentType && !/json/i.test(contentType)) {
            await res.body?.cancel().catch(() => {})
            throw Object.assign(new Error('面板返回非 JSON 响应（可能被 Cloudflare 拦截）'), { code: 'panel_html' })
          }
          const text = await waitFor(readTextLimited(res.body, MAX_BYTES, controller.signal), controller.signal)
          const value = JSON.parse(text)
          // A 200 response without an authenticated user is not a successful /api/me read.
          // Do not cache it: a later valid session response must be allowed through.
          const user = value?.user
          if (!user || typeof user !== 'object' || Array.isArray(user) || Object.keys(user).length === 0) {
            throw Object.assign(new Error('面板返回 HTTP 200，但 user 缺失或为空；当前面板未登录（不影响聊天，请重新登录 nun.loc.cc 后更新面板 Cookie）'), { code: 'session_required' })
          }
          if (controller.signal.aborted) throw abortError(controller.signal)
          if (cacheable) {
            cache.set(id, { value, until: Date.now() + 60000 })
            if (cache.size > 64) cache.delete(cache.keys().next().value)
          }
          return value
        } finally {
          clearTimeout(timer)
          inflight.delete(id)
        }
      })()
      inflight.set(id, job)
    }
    return structuredClone(await waitFor(inflight.get(id), signal))
  }

  return {
    async usage(auth, ctx = {}) {
      const cookie = cookieOf(auth)
      if (!cookie) return { plan: 'NunLoc', windows: [], error: '未导入面板 Cookie：只能聊天；读取面板余额需在登录时附带面板 Cookie', signIn: 'kept' }
      try {
        const me = await get('/api/me', cookie, { deadlineMs: Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? ctx.timeoutMs : 20000, signal: ctx.signal, refresh: ctx.refresh === true || ctx.asked === true, cacheable: ctx.printOnly !== true })
        const { windows } = windowsOf(me)
        return { plan: 'NunLoc', user: me?.user?.name ?? me?.user?.username, windows }
      } catch (err) {
        return { plan: 'NunLoc', windows: [], error: String(err?.message ?? err).slice(0, 240), signIn: 'kept' }
      }
    },
  }
}
