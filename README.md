# magpie-nunloc

NunLoc（`https://nun.loc.cc` 中转站面板）的 Magpie provider 插件：OpenAI 兼容反代 + 动态模型目录 + 面板用量读取。

## 安装

```powershell
magpie plugin add github:nircikt/magpie-nunloc
magpie plugin login nunloc        # 先登录：provider 条目要等账号写入后才落盘
magpie provider on nunloc
magpie provider test nunloc
```

顺序重要：没有账号时 `magpie providers.json` 里还没有这个 provider，`provider on` 会报 `no provider "nunloc"`（先登录再开即可，不需要重启 magpie）。

## 登录方式

插件提供两条路，任选一条即可：

1. **API Key + 连接地址**（推荐，最稳）
   面板「连接信息」里同时给出两项：
   - 连接地址：`https://api.nun.loc.cc/<你的前缀>/v1`
   - API Key：`om-…`
   第三项「面板 Cookie」可留空；填上面板会话 Cookie（浏览器 DevTools → Application → Cookies）后，额度卡片与 `nunloc_*` 工具才有余额/日志数据。

2. **导入本机 Apex Atlas 自定义配置**
   若 magpie 里已经有 `apex-atlas` 这个 custom provider（同样是本站），插件只读取 `providers.json` 里那一条的 `chat` 与 `key`，不修改原配置。

> 站点的路径前缀是账号级的：只有 Key 而没有前缀时，`https://api.nun.loc.cc/v1/models` 返回 404。插件因此要求「连接地址」必须由面板提供，并在使用前校验只能是 `https://api.nun.loc.cc/<前缀>/v1`。

## 为什么性能好

- **单跳直连、keep-alive 复用**：用 `node:https` 自建连接池（`maxSockets: 4`），不受宿主 Bun 启动时固定代理影响；实测同一份传输层对同一供应商的第二次请求 223 ms → 56 ms（省掉 TLS 握手）。
- **SSE 帧级透传**：不聚合、不改写正文，拿到响应头即刻返回流；只额外挂空闲看门狗。
- **目录缓存**：模型目录成功缓存 10 分钟、失败 30 秒，同 Key 并发请求单飞合并。
- **绝不自动重试计费请求**：`POST /chat/completions` 只发一次。

## 行为与边界

| 上游 | 插件返回 | 说明 |
|---|---|---|
| `302/307` 跳到站外 | `502 upstream_blocked` + `kept` | 仅标记本次响应的跨域跳转；不回显 Location、不跟随、不推断全站/IP/账号状态 |
| `302/307` 跳到站内 | `502 upstream_redirect` + `kept` | 仅标记本次响应的站内跳转；不跟随 |
| 面板跳转到 `/login` | `session_required` | 面板会话需检查；API Key 保持不变 |
| `401` / `403` | `401 sign_in_expired` + `kept` | 提示检查 Key 与前缀，不直接打死账号 |
| `429` | 原样 `429` + `Retry-After` | 交由 magpie 换号/退避 |
| `200` 但正文带 `error` | 按文案分类为 401 / 429 / 400 | 防「错误被当成功」 |
| 首次字节超时 | `504 timeout` | 可重试语义只给到 GET 目录 |
| 调用方取消 | `499 cancelled` | 取消透传到上游 reader |

余额只在面板 Cookie 可用时读取：站点给的是**剩余余额**（货币量），无法推导百分比，因此额度卡片只展示余额/已用（`aside`，不参与路由权重），绝不编造 `used`。额度缓存 60 秒；主动刷新/轮询刷新会回源，单次打印不写缓存。只支持宿主 `cardActions` 可用的版本显示「打开控制台」按钮；共享面板读取不会因一个调用方取消而被毒化，响应超过 512 KiB 立即取消。

## 工具

| 工具 | 作用 | 需要 Cookie |
|---|---|---|
| `nunloc_health` | 站点公开健康信息 | 否 |
| `nunloc_account` | 账号、余额、已用、请求统计、连接地址 | 是 |
| `nunloc_dashboard` | 请求趋势与模型分布（7/30 天） | 是 |
| `nunloc_logs` | 分页调用日志（`page`/`size`/`days`） | 是 |

工具返回前会递归剔除 `key`/`cookie`/`token`/`password` 一类字段，账号对象另有白名单。

## 选项

`magpie plugin options nunloc '{"timeoutMs":30000,"idleMs":60000,"maxBytes":33554432}'`

| 键 | 默认 | 含义 |
|---|---|---|
| `timeoutMs` | 30000 | 首字节超时 |
| `idleMs` | 60000 | 流式空闲看门狗 |
| `maxBytes` | 33554432（32 MiB） | 非流式上游响应最大字节数；超出后中止并报错，不返回截断正文 |

## 开发

```powershell
node --test tests/*.test.mjs
node scripts/check.mjs
```

真机链路自检（走插件自己的 transport + relay，含 SSE 帧计数）：

```powershell
$env:NUNLOC_KEY='om-…'; $env:NUNLOC_BASE='https://api.nun.loc.cc/<前缀>/v1'
node scripts/live-check.mjs
```

退出码：`0` models + chat SSE 全链路通过 · `2` 上游本次请求发生 302/其它重定向（不据此推断全站或 IP 状态）· `3` 凭据/连接地址缺失或格式错误 · `1` 其它失败。只在 models 返回 200 且包含 `Apex Atlas` 时发起一次 chat 请求；仅有可见内容帧、无错误事件并收到 `[DONE]` 才通过。每次运行最多一次非幂等 chat POST，不自动重试；输出只包含阶段、状态和错误类别，不输出 Key、URL 或上游正文。

MIT.
