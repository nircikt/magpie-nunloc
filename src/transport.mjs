import https from 'node:https'
import zlib from 'node:zlib'
import { pipeline } from 'node:stream'

/**
 * Direct HTTPS transport.
 *
 * The Magpie plugin host starts Bun with HTTPS_PROXY/HTTP_PROXY set, and Bun fixes
 * the proxy at startup, so `fetch` cannot be made to reach a host that answers the
 * proxy's egress with a redirect. Node's https client ignores those variables, so a
 * keep-alive Agent here gives one direct TLS hop per connection and reuses it.
 */
const agent = new https.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2, keepAliveMsecs: 30000, timeout: 60000 })

const MAX_BODY_BYTES = 64 * 1024 * 1024
const MAX_TIMEOUT_MS = 2147483647 // Node clamps larger setTimeout values to 1ms; reject instead.

async function toBuffer(body) {
  if (body == null) return null
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    // Reject clearly instead of silently sending an empty body with a wrong content-length.
    throw new TypeError('FormData request bodies are not supported by the direct transport; serialize to a string, Buffer, URLSearchParams or stream first')
  }
  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      const chunks = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value?.byteLength) {
          size += value.byteLength
          if (size > MAX_BODY_BYTES) throw new Error('request body too large')
          chunks.push(Buffer.from(value))
        }
      }
      return Buffer.concat(chunks)
    } catch (err) {
      // Reading failed (stream error or size cap): cancel the source so it can release
      // its resources, and always give up the lock.
      try { await reader.cancel(err) } catch {}
      throw err
    } finally {
      try { reader.releaseLock() } catch {}
    }
  }
  throw new Error('unsupported request body')
}

/**
 * Expose a Node readable as a web ReadableStream with explicit backpressure and a
 * cancel that destroys the Node side. (Readable.toWeb races a pending 'data'
 * enqueue against consumer cancel on some Node versions: "Controller is already
 * closed".) The done flag keeps late events off a settled controller.
 */
function webBody(nodeStream) {
  let done = false
  return new ReadableStream({
    start(controller) {
      nodeStream.on('data', (chunk) => {
        if (done) return
        controller.enqueue(new Uint8Array(chunk))
        if ((controller.desiredSize ?? 1) <= 0) nodeStream.pause()
      })
      nodeStream.on('end', () => { if (!done) { done = true; controller.close() } })
      nodeStream.on('error', (err) => { if (!done) { done = true; controller.error(err) } })
    },
    pull() { nodeStream.resume() },
    cancel() { done = true; nodeStream.destroy() },
  })
}

export function createDirectFetch({ timeoutMs = 120000 } = {}) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be a finite number in [0, ${MAX_TIMEOUT_MS}]`)
  }
  return async function directFetch(input, init = {}) {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request
    const target = typeof input === 'string' || input instanceof URL ? new URL(String(input)) : new URL(input.url)
    if (target.protocol !== 'https:') throw new Error('only https is allowed')
    const method = String(init.method ?? (isRequest ? input.method : 'GET')).toUpperCase()
    const body = init.body !== undefined ? init.body : (isRequest ? input.body : null)
    const payload = await toBuffer(body)
    const headers = {}
    const src = init.headers ?? (isRequest ? input.headers : null)
    if (src) {
      if (typeof src.forEach === 'function' && !Array.isArray(src)) src.forEach((v, k) => { headers[String(k).toLowerCase()] = v })
      else for (const [k, v] of Object.entries(src)) if (v != null) headers[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
    }
    if (payload) headers['content-length'] = String(payload.byteLength)
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams && !headers['content-type']) {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
    }
    const signal = init.signal ?? (isRequest ? input.signal : undefined)
    const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (signal?.aborted) throw abortError()

    return new Promise((resolve, reject) => {
      // One abort listener per request, removed as soon as the request settles or the
      // body finishes, so long-lived caller signals do not accumulate listeners.
      let req
      const onAbort = () => req.destroy(abortError())
      const detach = () => { if (signal) signal.removeEventListener('abort', onAbort) }
      req = https.request({
        protocol: 'https:', hostname: target.hostname, port: target.port || 443,
        path: `${target.pathname}${target.search}`, method, headers, agent,
        servername: target.hostname,
      }, (res) => {
        const out = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (v == null) continue
          if (Array.isArray(v)) for (const item of v) out.append(k, item)
          else out.set(k, v)
        }
        const status = res.statusCode ?? 502
        if (method === 'HEAD' || status === 204 || status === 304) {
          res.resume()
          req.setTimeout(0)
          detach()
          resolve(new Response(null, { status, headers: out }))
          return
        }
        // We ask for identity, but a vendor that answers gzip/br anyway must still be readable:
        // decode here and drop the now-wrong frame headers, or the SDK would see compressed bytes.
        const { stream: decoded, drop } = decodeBody(res, res.headers)
        for (const key of drop) out.delete(key)
        let bodyErrored = false
        decoded.on('error', () => { bodyErrored = true })
        decoded.on('close', () => {
          detach()
          req.setTimeout(0)
          // Body closed before it was fully read (consumer cancel, abort), or the
          // exposed body errored (e.g. corrupt compressed frame): tear down the
          // original http response and request so the socket is released, not pooled.
          if (!res.readableEnded || bodyErrored) { res.destroy(); req.destroy() }
        })
        resolve(new Response(webBody(decoded), { status, headers: out }))
      })
      req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })))
      req.on('error', (err) => { detach(); reject(signal?.aborted ? abortError() : err) })
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      if (payload) req.write(payload)
      req.end()
    })
  }
}

export function destroyTransport() { agent.destroy() }

const REPLAYABLE = (body) => {
  if (body == null) return true
  if (typeof body === 'string' || typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return true
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true
  return false
}

export function isProxyFailure(err) {
  if (!err || err.name === 'AbortError' || err.name === 'TimeoutError') return false
  const code = String(err.cause?.code ?? err.code ?? '')
  // ETIMEDOUT is deliberately absent: the request may already have reached the upstream,
  // and replaying a generation POST after a timeout can bill the same prompt twice.
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) return true
  return /proxyconnect|proxy connection|ECONNREFUSED/i.test(String(err.message ?? ''))
}

/**
 * Host fetch first; only when the host proxy itself is unreachable, retry once over the
 * direct transport. A POST is retried only when its body can be replayed and no upstream
 * response was received, so a connection-refused proxy cannot duplicate a generation.
 */
export function createResilientFetch({ hostFetch = globalThis.fetch, directFetch, allowDirect = true } = {}) {
  if (typeof hostFetch !== 'function') throw new Error('hostFetch required')
  if (typeof directFetch !== 'function') throw new Error('directFetch required')
  return async function resilientFetch(input, init = {}) {
    try {
      return await hostFetch(input, init)
    } catch (err) {
      const body = init?.body ?? (typeof Request !== 'undefined' && input instanceof Request ? input.body : null)
      if (!allowDirect || !isProxyFailure(err) || !REPLAYABLE(body)) throw err
      return directFetch(input, init)
    }
  }
}

/**
 * Decode a response body whose vendor ignored `accept-encoding: identity`.
 * Returns the readable to expose plus the header keys that no longer describe it.
 * pipeline() propagates errors both ways (source error destroys the decoder, a
 * corrupt compressed frame destroys the source) and finishes both streams cleanly.
 */
export function decodeBody(stream, headers = {}) {
  const enc = String(headers['content-encoding'] ?? '').toLowerCase().trim()
  const decoder = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
    : enc === 'deflate' ? zlib.createInflate()
    : enc === 'br' ? zlib.createBrotliDecompress()
    : null
  if (!decoder) return { stream, drop: [] }
  pipeline(stream, decoder, () => {})
  return { stream: decoder, drop: ['content-encoding', 'content-length'] }
}
