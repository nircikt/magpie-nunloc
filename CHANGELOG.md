# Changelog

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
