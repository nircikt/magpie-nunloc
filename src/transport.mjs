import https from 'node:https'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'

/**
 * Direct HTTPS transport.
 *
 * The Magpie plugin host starts Bun with HTTPS_PROXY/HTTP_PROXY set, and Bun fixes
 * the proxy at startup, so `fetch` cannot be made to reach a host that answers the
 * proxy's egress with a redirect. Node's https client ignores those variables, so a
 * keep-alive Agent here gives one direct TLS hop per connection and reuses it.
 */
const agent = new https.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2, keepAliveMsecs: 30000, timeout: 60000 })

async function toBuffer(body) {
  if (body == null) return null
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (typeof body.getReader === 'function') {
    const chunks = []
    let size = 0
    const reader = body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value?.byteLength) { size += value.byteLength; if (size > 64 * 1024 * 1024) throw new Error('request body too large'); chunks.push(Buffer.from(value)) }
    }
    return Buffer.concat(chunks)
  }
  throw new Error('unsupported request body')
}

export function createDirectFetch({ timeoutMs = 30000 } = {}) {
  return async function directFetch(input, init = {}) {
    const target = typeof input === 'string' || input instanceof URL ? new URL(String(input)) : new URL(input.url)
    if (target.protocol !== 'https:') throw new Error('only https is allowed')
    const method = String(init.method ?? 'GET').toUpperCase()
    const payload = await toBuffer(init.body)
    const headers = {}
    const src = init.headers ?? (input instanceof Request ? input.headers : null)
    if (src) {
      if (typeof src.forEach === 'function' && !Array.isArray(src)) src.forEach((v, k) => { headers[String(k).toLowerCase()] = v })
      else for (const [k, v] of Object.entries(src)) if (v != null) headers[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
    }
    if (payload) headers['content-length'] = String(payload.byteLength)
    const signal = init.signal

    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      const req = https.request({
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
          resolve(new Response(null, { status, headers: out }))
          return
        }
        // We ask for identity, but a vendor that answers gzip/br anyway must still be readable:
        // decode here and drop the now-wrong frame headers, or the SDK would see compressed bytes.
        const { stream: decoded, drop } = decodeBody(res, res.headers)
        for (const key of drop) out.delete(key)
        const stream = Readable.toWeb(decoded)
        signal?.addEventListener('abort', () => { try { req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })) } catch {} }, { once: true })
        resolve(new Response(stream, { status, headers: out }))
      })
      req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })))
      req.on('error', (err) => reject(signal?.aborted ? Object.assign(new Error('aborted'), { name: 'AbortError' }) : err))
      if (signal) signal.addEventListener('abort', () => req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      if (payload) req.write(payload)
      req.end()
    })
  }
}

export function destroyTransport() { agent.destroy() }

/**
 * Decode a response body whose vendor ignored `accept-encoding: identity`.
 * Returns the readable to expose plus the header keys that no longer describe it.
 */
export function decodeBody(stream, headers = {}) {
  const enc = String(headers['content-encoding'] ?? '').toLowerCase().trim()
  const decoder = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
    : enc === 'deflate' ? zlib.createInflate()
    : enc === 'br' ? zlib.createBrotliDecompress()
    : null
  if (!decoder) return { stream, drop: [] }
  stream.on('error', err => decoder.destroy(err))
  return { stream: stream.pipe(decoder), drop: ['content-encoding', 'content-length'] }
}
