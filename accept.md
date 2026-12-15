# NunLoc 本轮验收

目标：在已有 provider id `nunloc` 上落地单账号、零工具反代插件，并发布和装机。

## 分段与命令
1. 单账号与零工具：`node --test tests/*.test.mjs`；必须全部通过，实际工厂 `auth.single === true`，没有 `tool/tools/server` 注册字段。
2. 发布门禁：`node scripts/check.mjs`、`git diff --check`；全部 exit 0，不包含真实凭据、本机路径、损坏编码。
3. GitHub：commit + annotated tag + 非 draft Release；远端提交、tag、package version 一致。
4. 装机：先备份四配置，安装精确远端 SHA；plugin on、provider id 不变、单账号、零工具；不重启 Magpie。
5. 活体：`magpie provider test nunloc` + 网关固定账号 SSE；仅真实可见正文及完整终止算聊天通过，302/未登录/网络错误记录为未通过，不能据此宣称已可用。

原始基线：源码 0.1.8 仍注册四个工具；当前 plugin list 无 nunloc；已有 providers.json 留存 nunloc。前序纸面 magpie-nun 不存在。

## 收尾
只清本轮产生的临时文件与缓存；交付源码、备份及 append-only 状态保留。
