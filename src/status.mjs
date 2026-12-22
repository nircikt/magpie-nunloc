const LABELS = new Map([
  ['free_usage_limit_reached', '免费池额度已用尽'],
  ['quota_exhausted', '免费池额度已用尽'],
  ['insufficient_quota', '额度已用尽'],
  ['insufficient_balance', '余额不足'],
  ['usage_limit_reached', '使用额度已用尽'],
  ['rate_limited', '频率限流'],
  ['rate_limit_error', '频率限流'],
  ['too_many_requests', '请求过于频繁'],
  ['upstream_retry', '上游重试中'],
  ['upstream_5xx', '上游 5xx'],
  ['service_paused', '上游服务暂停'],
])

export const limitLabel = (code) => LABELS.get(String(code || '').toLowerCase()) || String(code || '限流').slice(0, 40)

export const scopeLabel = (scope) => scope === '*' ? '全部模型' : (scope === '__unknown__' ? '未知模型' : String(scope || '未知模型').slice(0, 60))

export function withStatus(state, result) {
  const windows = Array.isArray(result?.windows) ? [...result.windows] : []
  const now = Date.now()
  const active = state?.cooldowns
    ? [...state.cooldowns.entries()].find(([, item]) => item && item.until > now)
    : null
  if (active) {
    const [scope, item] = active
    windows.push({
      name: scope === '*' ? '上游免费池' : '模型限流',
      aside: true,
      display: `冷却中 · ${Math.max(1, Math.ceil((item.until - now) / 1000))} 秒 · ${scopeLabel(scope)}`,
    })
  } else if (state?.lastError && now - state.lastError.at < 600000 && (!state.lastSuccessAt || state.lastError.at > state.lastSuccessAt)) {
    windows.push({
      name: '最近限流',
      aside: true,
      display: `${limitLabel(state.lastError.code)} · ${Math.max(1, Math.round((now - state.lastError.at) / 60000))} 分钟前`,
    })
  }
  if (!active && state?.lastRequest && now - state.lastRequest.at < 600000 && (state.lastRequest.status < 200 || state.lastRequest.status >= 300)) {
    const req = state.lastRequest
    windows.push({
      name: '最近请求',
      aside: true,
      display: `${req.status} · ${(Math.max(0, req.ms || 0) / 1000).toFixed(1)}s · ${req.model || '未知模型'}`,
    })
  }
  return { ...result, windows }
}
