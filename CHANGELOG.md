# Changelog

## 0.1.5 — 2026-12-14

- 302 诱饵页现在被单独识别：`code: upstream_blocked` / `site_blocked`，提示词明确「站点自身维护或风控，与账号和 Key 无关」；指向站内的正常跳转仍是 `upstream_redirect` / `session_required`（不再把两种情况混为一谈）。
- 面板助手与 `nunloc_health` 工具共用同一个 `Location` 判定函数（相对地址按站内处理）。

## 0.1.4 — 2026-12-14

- 反代支持二进制响应（`audio/speech`、图片字节、`application/octet-stream`）：直接透传字节流，不再经 utf8 解码（旧实现会把音频流解成乱码）。
- 反代 JSON 体积上限可配置（`maxBytes`，默认 32 MiB）：超限返回 `502 upstream_too_large`，不再把截断内容当 200 交出去。
- 成功响应补透传 `retry-after` / `x-request-id` / `x-ratelimit-*`，限流提示不再只在 429 时可见。
- 传输层支持厂商无视 `accept-encoding: identity` 的压缩响应（gzip/deflate/br 自解，并删掉失效的 `content-encoding`/`content-length`）。
- 工具把宿主的 55s `ctx.abort` 透传到面板请求；删掉 relay 里的死代码（`sleep`/`fingerprint`）。

## 0.1.3 — 2026-12-14

- 收录真机抓到的上游响应作为测试夹具：`tests/fixtures/models.captured.json`（200 时的真实 `/v1/models`）与 `health.captured.json`。
- 新增契约回归用例：夹具里的能力位必须映射成 `toolcall` / `reasoning` / `capabilities.input.image`，且不得凭空长出 `limit` / `cost`（27 用例全绿）。

## 0.1.2 — 2026-12-14

- 新增 `scripts/live-check.mjs`：走插件自身的 transport + relay 打真机，输出 `/models` 状态与 SSE 帧数，并用专用退出码 `2` 区分「站点对本机 IP 回 302」。
- README 补安装顺序：`plugin add` → `plugin login` → `provider on`（先登录才会把 provider 条目写进 `providers.json`）。

## 0.1.1 — 2026-12-14

- 传输层换为 `node:https` 直连 keep-alive Agent（`src/transport.mjs`）。宿主 Bun 在启动时固化 `HTTPS_PROXY`，该代理出口会被本站回 `302 → google.com`，真机 `provider test` 因此 502；改成直连后握手只付一次，后续请求复用连接。
- 新增 `direct:false` / `proxy:"host"` 选项，需要走宿主代理的网络环境可切回。
- 新增传输层守卫用例：拒绝非 https、预取消信号。

## 0.1.0 — 2026-12-14

首个版本。

- 新增 NunLoc provider（id `nunloc`）：OpenAI 兼容反代，`/chat/completions`、`/responses`、`/embeddings`、`/images/generations`、`/audio/*` 走同一台上游，`GET /models` 走动态目录。
- 登录：`API Key + 连接地址（+ 可选面板 Cookie）`，以及从本机 `apex-atlas` 自定义配置只读导入。
- 连接地址强校验：只接受 `https://api.nun.loc.cc/<前缀>/v1`，拒绝其他主机、路径、查询串与内嵌凭据。
- 模型目录：由上游 `/models` 动态生成，能力位（图片输入、推理、工具调用、输出模态）按上游声明映射；上游未声明 `context_length`/价格时保持缺省，不猜测。
- 传输层：单跳直连；`302`/`301` 一律不跟随并归为 `502 upstream_redirect`；`POST` 永不自动重试；SSE 帧级透传 + 空闲看门狗；取消透传为 `499`；首字节超时 `504`。
- 错误归一：`200` 信封里的 `error` 按文案分类到 `401`/`429`/`400`，避免错误被当成正常回答。
- 额度：面板 Cookie 可用时读取 `/api/me`，余额以 `aside` 窗口展示（不编造百分比、不参与路由权重）。
- 工具：`nunloc_health`、`nunloc_account`、`nunloc_dashboard`、`nunloc_logs`；返回前递归脱敏。
