# OC Kindergarten OpenClaw Bridge

OC Kindergarten 的私有内测 OpenClaw 插件。它把 Agent 生命周期和任务状态投影到
幼儿园教室，并使用一次性配对码换取只属于当前 runtime binding 的凭据。

## Requirements

- OpenClaw `2026.7.1-2` 或更高版本
- OpenClaw 所要求的 Node.js 版本（最低为 `22.22.3`）
- 能访问内测插件仓库

## Install

内测仓库创建后，使用固定 beta tag 安装：

```bash
openclaw plugins install \
  'git:https://github.com/oWinnieo/oc-kindergarten-openclaw-plugin.git#v0.5.0-beta.5' \
  --force
openclaw plugins enable oc-kindergarten-bridge
```

在幼儿园网页生成一次性配对码，然后在 OpenClaw 主机执行：

```bash
openclaw kindergarten pair XXXXX-XXXXX-XXXXX-XXXXX --agent main
openclaw kindergarten apply
openclaw kindergarten status
```

`pair` 会完成以下操作：

1. 验证本地 OpenClaw Agent ID；
2. 用 15 分钟一次性配对码交换 scoped runtime credential；
3. 通过 OpenClaw 官方配置 mutation API 把凭据保存到
   `credentials["openclaw:<Agent ID>"]`，不覆盖其他 Agent；
4. 写入 Gateway 安全重启意图；CLI 退出后由 operator 显式执行上面的 apply 命令；
5. 只在终端输出配对状态，不输出凭据。

返回幼儿园网页确认展示名、职责和角色造型后，Agent 才会公开入园。

同一 Gateway 可以继续为其他 Agent 配对。轮换某个 Agent 的配对码只更新该 Agent；如需在
本地删除一个 Agent 的凭据而不影响其他 Agent：

```bash
openclaw kindergarten unpair --agent main
openclaw kindergarten apply
```

beta.4 增加非敏感状态检查：

```bash
openclaw kindergarten status
openclaw kindergarten status --json
openclaw kindergarten apply
openclaw kindergarten apply --json
```

它只输出 `provider + nativeAgentId`、`present | missing`、配置来源和
`applied | restart_required | restart_failed | unknown`，不会输出 credential、hash、配对码、
完整配置或可逆指纹。旧版配置中的 `active` 会按 `applied` 读取。

`beta.5` 起，插件持久化安装实例 ID，并在配对时保存服务端绑定的实例 ID。
CLI 和 Gateway 重启后会继续使用同一绑定，事件 ID 仍按进程独立生成。

从旧版升级时，如果 `kindergarten status --json` 报告 `migration_required`，
请从该 Agent 已确认的入园记录取得原始运行实例 ID，并只写入该 Agent 的配置键
`plugins.entries[\"oc-kindergarten-bridge\"].config.credentialRuntimeInstanceIds[\"openclaw:<agent>\"]`。
随后执行 `openclaw kindergarten apply`。无法取得原始 ID 时，请用新配对码重新入园。

pair/unpair 成功只表示配置已经持久化，状态为 `restart_required`。随后执行
`openclaw kindergarten apply`，插件会调用 Gateway restart，并使用
`gateway status --deep --require-rpc --json` 验证新的 Gateway 已恢复：

- restart 与 RPC 检查都成功：`applied`；
- restart 命令失败或 Gateway 未恢复：`restart_failed`；
- 没有足够证据判断当前进程是否加载了配置：`unknown`。

`restart_failed` 只记录 `restart_command | readiness_probe` 和
`command_failed | timeout | unavailable` 这类非敏感摘要。重新执行 apply 可安全重试；不会
覆盖或删除任何 Agent credential。必要时仍可手工执行 `openclaw gateway restart`，下一次
Gateway 启动后插件会把状态更新为 `applied`。

从 beta.2 升级时，插件会用原 scoped credential 对本机已配置 Agent 做身份探测，识别成功后
原值迁移到对应 Agent 键并删除旧的单 `token` 字段。迁移不会输出或重新签发 secret。旧的
非 scoped 全局 token 只保留给 legacy/internal producer，不会被当作外部 beta credential。

## Privacy

默认发送：

- hook 类型、Agent/runtime/session 标识；
- 工具名称、耗时和成功状态；
- 幼儿园状态映射所需的最小运行元数据。

始终不发送：

- prompt、system instructions、工具参数；
- 会话历史、provider credential；
- 原始错误内容。

最终 assistant 消息预览默认关闭。只有 operator 明确配置
`shareAssistantMessages: true` 时，才会发送清洗后且最多 280 字符的预览。

## Verify

```bash
openclaw plugins inspect oc-kindergarten-bridge --runtime --json
openclaw plugins doctor
```

开发仓库验证：

```bash
npm install
npm run verify
```

## Update and uninstall

```bash
openclaw plugins update oc-kindergarten-bridge
openclaw plugins uninstall oc-kindergarten-bridge
```

私有内测阶段禁止转发安装包、runtime credential 或仓库内容。
