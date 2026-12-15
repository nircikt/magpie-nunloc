# NunLoc

`https://nun.loc.cc` 的单账号 Magpie provider 插件：OpenAI 兼容反代、动态模型目录、额度卡片。**不注册 MCP 或 Agent 工具。**

## 安装

```powershell
magpie plugin add github:nircikt/magpie-nunloc#v0.2.0
magpie plugin login nunloc
magpie provider on nunloc
magpie provider test nunloc
```

先登录再开启 provider；无账号时 CLI 可能提示 `no provider`。升级无需重启 Magpie；先备份四份配置，旧 spec 用 `plugin rm` 删除，再安装新 spec，随后执行 `provider on nunloc`。

## 登录

- **API Key + 连接地址**：粘贴本站控制台的 `https://api.nun.loc.cc/<你的前缀>/v1` 和 API Key。可附本站面板 Cookie，供额度卡片读取 `/api/me`。
- **导入本机 Apex Atlas 自定义配置**：只读取 Magpie 中唯一的 `apex-atlas` 配置，保留原配置，不读取其他站点凭据。

`auth.single:true`：重新登录替换唯一账号，不使用账号池、不自动轮换。provider id 始终为 `nunloc`，升级不更改凭据归属。Cookie 只发送到本站面板；模型请求只用 API Key。面板会话失效不等于 API Key 失效。

## 反代行为

- 默认使用 Magpie 注入的 fetch，服从供应商代理与连接复用。`direct:true` 显式启用独立 HTTPS keep-alive 直连；注入 fetch 始终优先。
- SSE 与二进制逐块透传、施加背压，不翻译、不聚合回答；保留模型返回的 usage。
- 首字节和正文读取有独立超时；用户取消、空闲超时、迟到响应均释放上游。生成 POST 不自动重试。
- 仅允许本站、账号前缀和声明的模型 API 路径，剔除调用者凭据和代理头。
- 动态目录成功缓存 10 分钟，失败 30 秒；同凭据请求单飞，空目录不伪装成功。
- 静态模型仅保留此前捕获的 `Apex Atlas`；实时新增模型以 `/models` 返回为准，不猜价格、上下文或免费标记。

| 上游结果 | 插件行为 |
|---|---|
| 3xx | 不跟随，502 + kept；只描述该次跳转，不回显 Location、不猜封禁原因 |
| 401 | 保留鉴权拒绝，提示检查 Key 与前缀 |
| 403 | 保留权限/模型拒绝，不无条件改为 401 |
| 429 | 返回 Retry-After，不换账号、不在插件内重试 |
| 200 JSON 错误信封 | 归一错误状态，不作为成功回答 |
| 超时 / 取消 | 504 / 499 |

额度通过可选面板 Cookie 读取。余额只显示为 aside，不编造已用百分比或重置时间。匿名 `/api/me` 即使 HTTP 200 也不是登录成功。控制台按钮使用 Magpie 原生 `auth.action`，不是工具钩子。

## 选项

```powershell
magpie plugin options magpie-nunloc '{"timeoutMs":30000,"idleMs":60000,"maxBytes":33554432}'
```

| 选项 | 默认 | 含义 |
|---|---|---|
| timeoutMs | 30000 | 响应头等待上限（毫秒） |
| idleMs | 60000 | 正文读取空闲上限（毫秒） |
| maxBytes | 33554432 | 非流式正文最大字节数 |
| direct | false | 显式启用独立 HTTPS 直连 |

## 开发验收

```powershell
node --test tests/*.test.mjs
node scripts/check.mjs
git diff --check
```

活体校验走真实传输与反代，凭据仅通过环境变量输入：

```powershell
$env:NUNLOC_KEY='你的 API Key'
$env:NUNLOC_BASE='控制台完整连接地址'
node scripts/live-check.mjs
```

只有 models 成功且存在目标模型才发一次 chat POST；必须有可见正文、无错误事件且收到 `[DONE]` 才通过。退出码 0=成功、2=本次上游跳转、3=配置缺失、1=其他失败。不输出 Key、完整私有 URL 或回答正文。公开页面的 CORS 头不能证明其他协议可用，未经实测不宣称 Anthropic/Gemini 原生兼容。

MIT.
