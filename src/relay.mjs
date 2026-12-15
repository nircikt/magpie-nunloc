const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const GET_PATHS = /^\/(models(\/[\w.:-]+)?|health)$/
const POST_PATHS = /^\/(chat\/completions|responses|embeddings|completions|images\/generations|audio\/(speech|transcriptions))$/
const DROP = new Set(['host', 'cookie', 'authorization', 'content-length', 'accept-encoding', 'connection', 'proxy-authorization', 'proxy-connection', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'])
const CREDENTIAL_HEADER = /(?:authorization|authentication|api[-_]?key|access[-_]?token|auth[-_]?token|^x[-_]token$|^token$|^x[-_]auth$|^x[-_]goog[-_]api[-_]key$)/i
// Bare `key`/`token` used to misclassify model-parameter errors ("max_tokens …") as auth failures.
const AUTH_WORDS = /(?:invalid|expired|missing|无效|过期|缺少).{0,20}(?:api[ _-]?key|\btoken\b|\bkey\b|凭据)|(?:api[ _-]?key|\btoken\b|凭据).{0,20}(?:invalid|expired|无效|过期)|unauthor|authentication|未登录|登录失效/i
const QUOTA_WORDS = /余额|额度|欠费|不足|quota|balance|credit|insufficient|exceed|limit/i
const RATE_WORDS = /rate|频繁|太快|too many|稍后/i
const MAX_TIMER = 2147483647 // setTimeout overflow guard: 2^31 - 1

const json = (body, status, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
})
const fail = (status, code, message, extra = {}) => json({ error: { message, type: 'api_error', code, status } }, status, extra)
const abortError = (signal) => Object.assign(new Error('aborted'), { name: 'AbortError', signal })
const idleError = () => Object.assign(new Error('idle timeout'), { code: 'IDLE_TIMEOUT' })
const dropBody = (res) => { try { res?.body?.cancel?.().catch?.(() => {}) } catch {} }

// 0 disables a watchdog; NaN/negative fall back to the default; everything is capped at 2^31-1.
const normMs = (value, fallback) => {
  const n = numeric(value)
  if (n === 0) return 0
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(Math.max(1, Math.floor(n)), MAX_TIMER)
}
const numeric = (value) => typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN

function headersOf(input, init) {
  const out = {}
  const add = (h) => {
    if (h == null) return
    new Headers(h).forEach((v, k) => { out[k.toLowerCase()] = v })
  }
  add(input instanceof Request ? input.headers : null)
  add(init.headers)
  return out
}

// Idle/cancel watchdog whose stop promise settles immediately even when the upstream
// fetch/stream ignores AbortSignal: every read is raced against stopP, and reader.cancel
// is fire-and-forget so a hostile upstream can never keep the relay pending forever.
function watchdog(idleMs, outer, controller) {
  const state = { stopped: false, reason: null }
  let notify = () => {}
  const stopP = new Promise((r) => { notify = () => r() })
  let timer = null
  const stop = (why) => {
    if (state.stopped) return
    state.stopped = true
    state.reason = why
    clearTimeout(timer)
    try { controller.abort(why) } catch {}
    notify()
  }
  const onOuter = () => stop(abortError(outer))
  const arm = () => {
    if (!(idleMs > 0) || state.stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => stop(idleError()), idleMs)
  }
  const cleanup = () => { clearTimeout(timer); outer?.removeEventListener?.('abort', onOuter) }
  if (outer) { if (outer.aborted) stop(abortError(outer)); else outer.addEventListener('abort', onOuter, { once: true }) }
  arm()
  return { state, stopP, stop, arm, cleanup }
}

// Pull-based passthrough: one upstream read per downstream demand (backpressure),
// with idle/cancel that truly settle the consumer even if the upstream ignores signal.
function guardedStream(upstream, { idleMs, outer, controller }) {
  const reader = upstream.getReader()
  const wd = watchdog(idleMs, outer, controller)
  const settleCancel = (why) => { try { reader.cancel(why).catch(() => {}) } catch {} }
  return new ReadableStream({
    start(ctrl) {
      wd.stopP.then(() => {
        settleCancel(wd.state.reason)
        wd.cleanup()
        try { ctrl.error(wd.state.reason) } catch {}
      })
    },
    async pull(ctrl) {
      if (wd.state.stopped) { wd.cleanup(); try { ctrl.error(wd.state.reason) } catch {} ; return }
      let result
      try {
        result = await Promise.race([reader.read(), wd.stopP.then(() => null)])
      } catch (err) {
        settleCancel(err)
        wd.cleanup()
        try { ctrl.error(err) } catch {}
        return
      }
      if (result === null) {
        settleCancel(wd.state.reason)
        wd.cleanup()
        try { ctrl.error(wd.state.reason) } catch {}
        return
      }
      if (result.done) { wd.cleanup(); ctrl.close(); return }
      wd.arm()
      if (result.value?.byteLength) ctrl.enqueue(result.value)
    },
    cancel(why) {
      wd.stop(why)
      wd.cleanup()
      // Never await reader.cancel here: the upstream may ignore it, the downstream must settle now.
      settleCancel(why)
    },
  })
}

/**
 * Transport for the NunLoc relay: one HTTPS hop, no proxy, redirects never followed,
 * POST never retried, SSE/binary passed through with pull backpressure and an idle watchdog.
 */
export function createRelay({ fetchImpl, baseURL, key, timeoutMs = 30000, idleMs = 60000, maxBytes = 32 * 1024 * 1024 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl required')
  const base = new URL(baseURL)
  if (base.protocol !== 'https:') throw new Error('baseURL must be https')
  const prefix = base.pathname.replace(/\/$/, '')
  const firstByteMs = normMs(timeoutMs, 30000)
  const streamIdleMs = normMs(idleMs, 60000)
  const limit = numeric(maxBytes)
  const bodyLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 32 * 1024 * 1024

  async function perform(input, init = {}) {
    if (init === null || typeof init !== 'object' || Array.isArray(init)) return fail(400, 'bad_request', '无效的请求选项')
    if (!(typeof input === 'string' || input instanceof URL || input instanceof Request)) return fail(400, 'bad_request', '无效的请求类型')
    const source = input instanceof Request ? input : null
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : source?.url
    let url
    try { url = new URL(raw, base) } catch { return fail(400, 'bad_request', '无法解析请求地址') }
    if (url.origin !== base.origin) return fail(400, 'bad_request', '只允许转发到 NunLoc 的接口域名')
    if (!url.pathname.startsWith(prefix + '/')) return fail(400, 'bad_request', '只允许转发到本账号的接口前缀')
    const tail = url.pathname.slice(prefix.length)
    const method = String(init.method ?? source?.method ?? 'GET').toUpperCase()
    if (method === 'GET' ? !GET_PATHS.test(tail) : !(method === 'POST' && POST_PATHS.test(tail))) {
      return fail(400, 'bad_request', `不支持的接口：${method} ${tail}`)
    }

    let headers
    try { headers = headersOf(source, init) } catch { return fail(400, 'bad_request', '无效的请求头') }
    for (const k of Object.keys(headers)) if (DROP.has(k) || CREDENTIAL_HEADER.test(k)) delete headers[k]
    headers.authorization = `Bearer ${key}`
    headers['user-agent'] ||= UA
    headers['accept-encoding'] ||= 'identity'

    const outer = init.signal ?? source?.signal
    if (outer != null && !(outer instanceof AbortSignal)) return fail(400, 'bad_request', '无效的取消信号')
    if (outer?.aborted) return fail(499, 'cancelled', '请求已取消')

    let body = init.body ?? undefined
    if (body == null && source && source.body != null) {
      try {
        const buf = await source.clone().arrayBuffer()
        body = buf.byteLength ? buf : undefined
      } catch {
        return fail(400, 'bad_request', '无法读取请求体：原始 Request 的 body 已消耗或不可克隆')
      }
    }
    // No hand-computed content-length: fetch derives it, and a wrong value corrupts
    // FormData/multipart boundaries and stream bodies.

    const controller = new AbortController()
    const TIMED_OUT = Symbol('timed_out')
    const CANCELLED = Symbol('cancelled')
    let notifyOuter = () => {}
    const outerP = outer ? new Promise((r) => { notifyOuter = () => r(CANCELLED) }) : null
    const onOuterAbort = () => { controller.abort(outer?.reason); notifyOuter() }
    if (outer) {
      if (outer.aborted) onOuterAbort()
      else outer.addEventListener('abort', onOuterAbort, { once: true })
    }
    const detach = () => outer?.removeEventListener?.('abort', onOuterAbort)

    let timer = null
    const timeoutP = firstByteMs > 0 ? new Promise((r) => {
      timer = setTimeout(() => { controller.abort(new Error('timeout')); r(TIMED_OUT) }, firstByteMs)
    }) : null

    const fetchP = Promise.resolve().then(() => fetchImpl(url.href, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: controller.signal,
      ...(body != null && typeof body.getReader === 'function' ? { duplex: 'half' } : {}),
    }))
    // If the race is won by timeout/cancel but fetch ignores the signal and answers later,
    // cancel that late body so the socket is not leaked.
    const swallowLate = () => { fetchP.then((late) => dropBody(late), () => {}) }

    let res
    try {
      const guards = [fetchP]
      if (timeoutP) guards.push(timeoutP)
      if (outerP) guards.push(outerP)
      res = await Promise.race(guards)
    } catch (err) {
      clearTimeout(timer)
      detach()
      if (outer?.aborted) return fail(499, 'cancelled', '请求已取消')
      if (controller.signal.aborted) return fail(504, 'timeout', '上游响应超时')
      return fail(502, 'upstream_unreachable', `连接上游失败：${String(err?.message ?? err).slice(0, 200)}`, { 'x-magpie-sign-in': 'kept' })
    }
    clearTimeout(timer)
    detach()
    if (res === TIMED_OUT) { swallowLate(); return fail(504, 'timeout', '上游响应超时') }
    if (res === CANCELLED) { swallowLate(); return fail(499, 'cancelled', '请求已取消') }

    const status = res.status
    if (status >= 300 && status < 400) {
      const location = res.headers.get('location') || ''
      dropBody(res)
      // Only report the response we observed. Location may contain private query parameters.
      let foreign = false
      try { foreign = !!location && new URL(location, url).origin !== base.origin } catch {}
      const code = foreign ? 'upstream_blocked' : 'upstream_redirect'
      return fail(502, code, `NunLoc 本次请求收到 HTTP ${status} ${foreign ? '跨域' : ''}跳转，已停止转发。`, { 'x-magpie-sign-in': 'kept' })
    }
    if (status === 401) {
      dropBody(res)
      return fail(401, 'sign_in_expired', 'NunLoc 拒绝了这次请求：请检查 API Key 与连接前缀是否仍然有效', { 'x-magpie-sign-in': 'kept' })
    }
    if (status === 403) {
      // A permission rejection is not evidence of credential expiry.
      dropBody(res)
      return fail(403, 'upstream_forbidden', 'NunLoc 本次请求权限被拒绝（HTTP 403），账号凭据已保留', { 'x-magpie-sign-in': 'kept' })
    }
    if (status === 429) {
      dropBody(res)
      const retry = res.headers.get('retry-after') || '5'
      return fail(429, 'rate_limited', 'NunLoc 限流，请稍后重试', { 'retry-after': retry })
    }

    const type = (res.headers.get('content-type') || '').toLowerCase()
    const keep = { 'content-type': res.headers.get('content-type') || 'application/json' }
    for (const name of ['retry-after', 'x-request-id', 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-tokens']) {
      const value = res.headers.get(name)
      if (value) keep[name] = value
    }
    if (status === 204 || res.body == null) {
      return new Response(null, { status, headers: keep })
    }

    if (type.includes('text/event-stream')) {
      return new Response(guardedStream(res.body, { idleMs: streamIdleMs, outer, controller }), { status, headers: keep })
    }

    // Binary payloads (audio/speech, image bytes, files) must never pass through the utf8
    // decoder below: stream them untouched so the bytes the vendor sent are the bytes delivered.
    if (/^(audio|image|video)\//.test(type) || /^application\/(octet-stream|pdf|zip)/.test(type)) {
      return new Response(guardedStream(res.body, { idleMs: streamIdleMs, outer, controller }), { status, headers: keep })
    }

    const reader = res.body.getReader()
    const wd = watchdog(streamIdleMs, outer, controller)
    let text
    let overflow = false
    try {
      const chunks = []
      let size = 0
      for (;;) {
        const r = await Promise.race([reader.read(), wd.stopP.then(() => null)])
        if (r === null) { try { reader.cancel(wd.state.reason).catch(() => {}) } catch {} ; throw wd.state.reason }
        if (r.done) break
        wd.arm()
        if (r.value?.byteLength) {
          size += r.value.byteLength
          if (size > bodyLimit) { overflow = true; try { reader.cancel().catch(() => {}) } catch {} ; break }
          chunks.push(r.value)
        }
      }
      text = Buffer.concat(chunks).toString('utf8')
    } catch (err) {
      if (outer?.aborted) return fail(499, 'cancelled', '请求已取消')
      return fail(504, 'timeout', '读取上游响应超时')
    } finally { wd.cleanup() }
    if (overflow) return fail(502, 'upstream_too_large', `上游响应超过 ${bodyLimit} 字节上限，已中止（不返回截断内容）`)

    if (!type.includes('json') && !/^\s*[{[]/.test(text)) return new Response(text, { status, headers: keep })
    let parsed
    try { parsed = JSON.parse(text) } catch { return new Response(text, { status, headers: keep }) }
    const err = parsed && typeof parsed === 'object' ? parsed.error ?? (parsed.success === false ? parsed : null) : null
    if (err) {
      const message = String(typeof err === 'string' ? err : err.message ?? err.msg ?? err.detail ?? err.code ?? '上游返回错误').slice(0, 400)
      const label = `${message} ${typeof err === 'object' ? err.code ?? '' : ''} ${typeof err === 'object' ? err.type ?? '' : ''}`
      const modelMissing = typeof err === 'object' && /^(model_not_found|model_unavailable|unsupported_model)$/i.test(String(err.code ?? '').trim())
      const mapped = status !== 200 ? status : modelMissing ? 404 : QUOTA_WORDS.test(label) ? 429 : RATE_WORDS.test(label) ? 429 : AUTH_WORDS.test(label) ? 401 : 400
      const headers = mapped === 429 ? { 'retry-after': '5' } : mapped === 401 || mapped === 403 || modelMissing ? { 'x-magpie-sign-in': 'kept' } : {}
      return json({ error: { message, type: err.type ?? 'api_error', code: err.code ?? 'upstream_error', status: mapped } }, mapped, headers)
    }
    return new Response(text, { status, headers: keep })
  }
  return async function relay(input, init = {}) {
    try { return await perform(input, init) }
    catch { return fail(502, 'relay_error', '无法完成本次中继请求', { 'x-magpie-sign-in': 'kept' }) }
  }
}
