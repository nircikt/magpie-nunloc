const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const GET_PATHS = /^\/(models(\/[\w.:-]+)?|health)$/
const POST_PATHS = /^\/(chat\/completions|responses|embeddings|completions|images\/generations|audio\/(speech|transcriptions))$/
const DROP = new Set(['host', 'cookie', 'authorization', 'content-length', 'accept-encoding', 'connection', 'proxy-authorization', 'proxy-connection', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'])
const AUTH_WORDS = /key|token|apikey|auth|unauthor|未登录|登录|无效|invalid key/i
const QUOTA_WORDS = /余额|额度|欠费|不足|quota|balance|credit|insufficient|exceed|limit/i
const RATE_WORDS = /rate|频繁|太快|too many|稍后/i

const json = (body, status, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
})
const fail = (status, code, message, extra = {}) => json({ error: { message, type: 'api_error', code, status } }, status, extra)
const abortError = (signal) => Object.assign(new Error('aborted'), { name: 'AbortError', signal })

function headersOf(input, init) {
  const out = {}
  const add = (h) => {
    if (!h) return
    if (typeof h.forEach === 'function' && !Array.isArray(h)) h.forEach((v, k) => { out[String(k).toLowerCase()] = v })
    else for (const [k, v] of Object.entries(h)) if (v != null) out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  add(input instanceof Request ? input.headers : null)
  add(init.headers)
  return out
}

/**
 * Transport for the NunLoc relay: one HTTPS hop, no proxy, redirects never followed,
 * POST never retried, SSE passed through frame by frame with an idle watchdog.
 */
export function createRelay({ fetchImpl, baseURL, key, timeoutMs = 30000, idleMs = 60000, maxBytes = 32 * 1024 * 1024 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl required')
  const base = new URL(baseURL)
  if (base.protocol !== 'https:') throw new Error('baseURL must be https')
  const prefix = base.pathname.replace(/\/$/, '')

  return async function relay(input, init = {}) {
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

    const headers = headersOf(source, init)
    for (const k of DROP) delete headers[k]
    headers.authorization = `Bearer ${key}`
    headers['user-agent'] ||= UA
    headers['accept-encoding'] ||= 'identity'
    const body = init.body ?? (source ? await source.clone().arrayBuffer().then((b) => (b.byteLength ? b : undefined)).catch(() => undefined) : undefined)
    if (body != null) headers['content-length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength ?? 0)

    const controller = new AbortController()
    const outer = init.signal ?? source?.signal
    const onOuterAbort = () => controller.abort(outer?.reason)
    if (outer) { if (outer.aborted) return fail(499, 'cancelled', '请求已取消'); outer.addEventListener('abort', onOuterAbort, { once: true }) }
    let timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    timer.unref?.()

    let res
    try {
      res = await fetchImpl(url.href, { method, headers, body, redirect: 'manual', signal: controller.signal, ...(method === 'GET' || body != null ? {} : { duplex: 'half' }) })
    } catch (err) {
      clearTimeout(timer); outer?.removeEventListener?.('abort', onOuterAbort)
      if (outer?.aborted) return fail(499, 'cancelled', '请求已取消')
      if (controller.signal.aborted) return fail(504, 'timeout', '上游响应超时')
      return fail(502, 'upstream_unreachable', `连接上游失败：${String(err?.message ?? err).slice(0, 200)}`, { 'x-magpie-sign-in': 'kept' })
    }
    clearTimeout(timer)

    const status = res.status
    if (status >= 300 && status < 400) {
      const location = res.headers.get('location') || ''
      await res.body?.cancel().catch?.(() => {})
      outer?.removeEventListener?.('abort', onOuterAbort)
      // The vendor answers abusive/maintenance traffic with a redirect to an unrelated host
      // (https://www.google.com/). Naming that explicitly keeps the diagnosis honest: it is the
      // site's own lockdown, not this account's key.
      let foreign = false
      try { foreign = !!location && new URL(location, url).origin !== base.origin } catch { foreign = !!location }
      if (foreign) {
        return fail(502, 'upstream_blocked', `NunLoc 站点当前对所有请求回 ${status} 跳转（location: ${location.slice(0, 80)}）——站点自身维护或风控拦截，与账号和 Key 无关；稍后重试即可`, { 'x-magpie-sign-in': 'kept' })
      }
      return fail(502, 'upstream_redirect', `上游返回 ${status} 跳转，未跟随（可能是风控或无权限）`, { 'x-magpie-sign-in': 'kept' })
    }
    if (status === 401 || status === 403) {
      await res.body?.cancel().catch?.(() => {})
      outer?.removeEventListener?.('abort', onOuterAbort)
      return fail(401, 'sign_in_expired', 'NunLoc 拒绝了这次请求：请检查 API Key 与连接前缀是否仍然有效', { 'x-magpie-sign-in': 'kept' })
    }
    if (status === 429) {
      await res.body?.cancel().catch?.(() => {})
      const retry = res.headers.get('retry-after') || '5'
      outer?.removeEventListener?.('abort', onOuterAbort)
      return fail(429, 'rate_limited', 'NunLoc 限流，请稍后重试', { 'retry-after': retry })
    }

    const type = (res.headers.get('content-type') || '').toLowerCase()
    const keep = { 'content-type': res.headers.get('content-type') || 'application/json' }
    for (const name of ['retry-after', 'x-request-id', 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-tokens']) {
      const value = res.headers.get(name)
      if (value) keep[name] = value
    }
    if (status === 204 || res.body == null) {
      outer?.removeEventListener?.('abort', onOuterAbort)
      return new Response(null, { status, headers: keep })
    }

    if (type.includes('text/event-stream')) {
      const reader = res.body.getReader()
      let finished = false
      const done = () => { if (!finished) { finished = true; outer?.removeEventListener?.('abort', onOuterAbort) } }
      const stream = new ReadableStream({
        async start(ctrl) {
          let idle = setTimeout(() => controller.abort(new Error('idle')), idleMs)
          idle.unref?.()
          const arm = () => { clearTimeout(idle); idle = setTimeout(() => controller.abort(new Error('idle')), idleMs); idle.unref?.() }
          try {
            for (;;) {
              const { done: end, value } = await reader.read()
              if (end) break
              arm()
              if (value?.byteLength) ctrl.enqueue(value)
              if (outer?.aborted) throw abortError(outer)
            }
            ctrl.close()
          } catch (err) {
            try { await reader.cancel() } catch {}
            try { ctrl.error(err) } catch {}
          } finally { clearTimeout(idle); done() }
        },
        cancel(reason) { done(); controller.abort(reason); return reader.cancel(reason).catch(() => {}) },
      })
      return new Response(stream, { status, headers: keep })
    }

    // Binary payloads (audio/speech, image bytes, files) must never pass through the utf8
    // decoder below: stream them untouched so the bytes the vendor sent are the bytes delivered.
    if (/^(audio|image|video)\//.test(type) || /^application\/(octet-stream|pdf|zip)/.test(type)) {
      const stream = res.body
      return new Response(stream, { status, headers: keep })
    }

    let text
    let overflow = false
    try {
      const chunks = []
      let size = 0
      const reader = res.body.getReader()
      for (;;) {
        const { done: end, value } = await reader.read()
        if (end) break
        if (value?.byteLength) {
          size += value.byteLength
          if (size > maxBytes) { overflow = true; await reader.cancel(); break }
          chunks.push(value)
        }
      }
      text = Buffer.concat(chunks).toString('utf8')
    } catch (err) {
      outer?.removeEventListener?.('abort', onOuterAbort)
      if (outer?.aborted) return fail(499, 'cancelled', '请求已取消')
      return fail(504, 'timeout', '读取上游响应超时')
    } finally { outer?.removeEventListener?.('abort', onOuterAbort) }
    if (overflow) return fail(502, 'upstream_too_large', `上游响应超过 ${maxBytes} 字节上限，已中止（不返回截断内容）`)

    if (!type.includes('json') && !/^\s*[{[]/.test(text)) return new Response(text, { status, headers: keep })
    let parsed
    try { parsed = JSON.parse(text) } catch { return new Response(text, { status, headers: keep }) }
    const err = parsed && typeof parsed === 'object' ? parsed.error ?? (parsed.success === false ? parsed : null) : null
    if (err) {
      const message = String(typeof err === 'string' ? err : err.message ?? err.msg ?? err.detail ?? err.code ?? '上游返回错误').slice(0, 400)
      const label = `${message} ${typeof err === 'object' ? err.code ?? '' : ''} ${typeof err === 'object' ? err.type ?? '' : ''}`
      const mapped = status !== 200 ? status : QUOTA_WORDS.test(label) ? 429 : RATE_WORDS.test(label) ? 429 : AUTH_WORDS.test(label) ? 401 : 400
      const headers = mapped === 429 ? { 'retry-after': '5' } : mapped === 401 ? { 'x-magpie-sign-in': 'kept' } : {}
      return json({ error: { message, type: err.type ?? 'api_error', code: err.code ?? 'upstream_error', status: mapped } }, mapped, headers)
    }
    return new Response(text, { status, headers: keep })
  }
}
