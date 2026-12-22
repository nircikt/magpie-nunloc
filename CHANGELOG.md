# Changelog

## 0.2.3 — 2026-12-23

- 修复“总是显示限流”：一次 429 的 `lastError` 在后续成功请求后立即失效；额度卡只显示仍处于冷却中的范围，模型级限流不再伪装成上游免费池。
- HTTP 429 现在读取并解析上游 body（最多 8 KiB），保留 `free_usage_limit_reached` 等真实 code；quota 类错误返回 `insufficient_quota`，频率类返回 `rate_limit_error`，并附带可读的“免费池额度已用尽/频率限流”文案。
- 本地冷却与 `retry-after` 对齐：有上游头时按头执行，quota 无头时保守 60 秒；`cooldownMs` 默认改为 60 秒。池级冷却只影响 `*`，未知模型的 429 不再阻塞已知模型。
- 5xx 上游 body 统一为 `upstream_5xx` / `service_paused`，不再把 Cloudflare 的 “origin is overloaded” 原样透传给宿主，避免被宿主正则误判成限流。
- SSE 错误帧识别扩展：除了 `code`/`type`，`An error occurred. Retrying automatically…` 这类无 code 的上游重试帧也会记录短冷却。
- `ETIMEDOUT` 不再触发直连回退；POST 不会因超时被重放，避免重复生成/计费。`ECONNREFUSED` / `proxyconnect` 等连接失败仍回退一次。
- 面板 Cookie 失效提示改为“不影响聊天”，并新增“只更新面板 Cookie”登录方式：复用已存的 API Key 和连接地址，只更新 `zpanel_session`。
- 面板读取在 body 层也竞速 deadline；注入 fetch 忽略 abort 时不会挂住单飞。面板返回 HTML 时明确报“非 JSON（可能被 Cloudflare 拦截）”。
- 额度卡增加当前窗口、最近使用、面板未绑定 Key/模型未同步状态；`contextLimit` 作为显式选项，供应商未声明上下文时仍不猜测。
- `provider.models` 支持 `ctx.refresh/asked` 绕过目录缓存，“重新获取模型”会真正重取；新增 22 项回归，总计 119 项全绿。
## 0.2.2 — 2026-12-18

- 429 诊断：NunLoc 的 Apex Atlas / Prime Sirius 实际由 opencode-zen-free 提供，free_usage_limit_reached 是上游免费池配额，不是账号金币余额；面板余额与站点日志可同时验证。
- 错误分类改为 code/type 优先；不再用裸 limit / exceed / rate 匹配，generate、max_tokens、context length exceeded 不会再被误报成 429。
- 删除伪造的 5 秒 retry-after；上游未给头时对 quota 类错误使用 60 秒保守冷却，有头时原样透传。
- SSE 错误帧会被旁路扫描并记录免费池冷却；冷却期内新的 POST 直接本地 429，不再每次等 17 秒到 3 分钟。
- 宿主代理 ECONNREFUSED / proxyconnect 时自动回退到直连一次；流式 body、FormData 和已取消请求不回退，避免重放生成请求。
- 直连默认超时提高到 120 秒，匹配 NunLoc 17–120 秒的首字节；目录失败时保留 Apex Atlas 与 Prime Sirius 两个模型。
- 额度卡增加“上游免费池”状态（冷却剩余秒数或最近错误时间）。
## 0.2.0 — 2026-12-16
- 单账号：声明 `auth.single:true`，保持 provider id `nunloc` 和已存凭据。 - 删除全部插件工具钩子与工具查询代码，保留 provider、登录、目录、额度卡片和控制台动作。 - 注入 fetch 始终优先；默认由宿主处理连接与代理，独立直连改为 `direct:true` 显式选项。 - SSE/二进制流施加背压，首字节/正文超时独立收口，取消和迟到响应释放上游；计费 POST 不重试。 - 403 权限拒绝保持 403，不再无条件改为 401；匿名面板 200 不视为已登录。
## 0.1.8 — 2026-12-14
- 共享面板读取独立竞争截止时间；即使注入 fetch 忽略 abort，也会结束等待、释放单飞条目，取消迟到响应且不缓存。 - 预取消的调用零网络请求；区分 `panel_timeout` 与调用方 `panel_cancelled`。 - 公开健康工具复用限时限量读取与递归脱敏，不携带 Cookie、不缓存成功结果；正文超过 512 KiB 时取消。 - 新增 deadline、迟到响应、预取消和健康工具回归；48 项离线测试与源码门禁通过。真实 SSE 验收仍未完成。
## 0.1.7 — 2026-12-14
- 额度卡片按 0.1.5560 契约声明 `usage.actions`，控制台按钮宿主可达；无凭据目录回退现在携带 `magpie.fellBack`，避免把静态兜底误当实时目录。 - 面板 JSON 改为流式限量读取：超过 512 KiB 立即取消请求并报 `panel_too_large`，不再等整个正文读入内存后才发现超限。 - 面板单飞读取隔离等待者取消：一个调用方取消只会取消自己，不会毒化共享请求或其它等待者；缓存命中返回副本，调用方修改结果不会污染下次读取。 - `asked`/`refresh` 可绕过 60 秒额度缓存，`printOnly` 不写缓存；新增对应离线回归。 - 45 项离线测试、`scripts/check.mjs` 与 `git diff --check` 全通过。上游 `/api/health` 继续返回单次 302，本版本未做新的计费请求。
## 0.1.6 — 2026-12-14
- 302 诊断只描述当前响应：站外 `Location` → `upstream_blocked` / `site_blocked`，不推断全站故障、IP 封禁或账号状态；错误文本不回显 Location（防泄漏查询参数）。站内登录跳转 → `session_required`，其它站内重定向 → `panel_redirect`。 - 面板失败请求不再负缓存为 `null`；相同账号接着查询时，缓存命中失败结果曾被包装成 `{ok:true, account:null}`，现改为只缓存成功读取。 - `live-check.mjs` 仅在 models 200 且有模型时发起一次聊天；仅有效 SSE 正文+`[DONE]` 且无错误帧通过，补充分片/EOF/超时/体积/错误信封测试。 - 修复 `maxBytes` 选项未从插件工厂传到 relay 的断链；自动化回归覆盖完整 loader→relay。
## 0.1.5 — 2026-12-14
- 当时曾将站外 302 描述为站点自身维护/风控；该归因已在 0.1.6 更正为仅描述本次响应的跨域跳转，不推断全站、IP 或账号状态。 - 面板助手与 `nunloc_health` 工具共用同一个 `Location` 判定函数（相对地址按站内处理）。
## 0.1.4 — 2026-12-14
- 反代支持二进制响应（`audio/speech`、图片字节、`application/octet-stream`）：直接透传字节流，不再经 utf8 解码（旧实现会把音频流解成乱码）。 - 反代 JSON 体积上限可配置（`maxBytes`，默认 32 MiB）：超限返回 `502 upstream_too_large`，不再把截断内容当 200 交出去。 - 成功响应补透传 `retry-after` / `x-request-id` / `x-ratelimit-*`，限流提示不再只在 429 时可见。 - 传输层支持厂商无视 `accept-encoding: identity` 的压缩响应（gzip/deflate/br 自解，并删掉失效的 `content-encoding`/`content-length`）。 - 工具把宿主的 55s `ctx.abort` 透传到面板请求；删掉 relay 里的死代码（`sleep`/`fingerprint`）。
## 0.1.3 — 2026-12-14
- 收录真机抓到的上游响应作为测试夹具：`tests/fixtures/models.captured.json`（200 时的真实 `/v1/models`）与 `health.captured.json`。 - 新增契约回归用例：夹具里的能力位必须映射成 `toolcall` / `reasoning` / `capabilities.input.image`，且不得凭空长出 `limit` / `cost`（27 用例全绿）。
## 0.1.2 — 2026-12-14
- 新增 `scripts/live-check.mjs`：走插件自身的 transport + relay 打真机，输出 `/models` 状态与 SSE 帧数，并用专用退出码 `2` 区分「站点对本机 IP 回 302」。 - README 补安装顺序：`plugin add` → `plugin login` → `provider on`（先登录才会把 provider 条目写进 `providers.json`）。
## 0.1.1 — 2026-12-14
- 传输层换为 `node:https` 直连 keep-alive Agent（`src/transport.mjs`），避免 Bun 启动时固定代理行为；握手只付一次，后续请求复用连接。早期将 302 归因于代理出口的说法已于 0.1.6 更正。 - 新增 `direct:false` / `proxy:"host"` 选项，需要走宿主代理的网络环境可切回。 - 新增传输层守卫用例：拒绝非 https、预取消信号。
## 0.1.0 — 2026-12-14  首个版本。
- 新增 NunLoc provider（id `nunloc`）：OpenAI 兼容反代，`/chat/completions`、`/responses`、`/embeddings`、`/images/generations`、`/audio/*` 走同一台上游，`GET /models` 走动态目录。 - 登录：`API Key + 连接地址（+ 可选面板 Cookie）`，以及从本机 `apex-atlas` 自定义配置只读导入。 - 连接地址强校验：只接受 `https://api.nun.loc.cc/<前缀>/v1`，拒绝其他主机、路径、查询串与内嵌凭据。 - 模型目录：由上游 `/models` 动态生成，能力位（图片输入、推理、工具调用、输出模态）按上游声明映射；上游未声明 `context_length`/价格时保持缺省，不猜测。 - 传输层：单跳直连；`302`/`301` 一律不跟随并归为 `502 upstream_redirect`；`POST` 永不自动重试；SSE 帧级透传 + 空闲看门狗；取消透传为 `499`；首字节超时 `504`。 - 错误归一：`200` 信封里的 `error` 按文案分类到 `401`/`429`/`400`，避免错误被当成正常回答。 - 额度：面板 Cookie 可用时读取 `/api/me`，余额以 `aside` 窗口展示（不编造百分比、不参与路由权重）。 - 工具：`nunloc_health`、`nunloc_account`、`nunloc_dashboard`、`nunloc_logs`；返回前递归脱敏。