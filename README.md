# dsh-notification

通知插件 MVP —— 为 DeepSeek Harness 提供外部通知能力（**System / Email / Telegram** 三个通道）。

> 设计依据：[`notification-plugin-research.md`](../notification-plugin-research.md) 与
> [`telegram-integration-research.md`](../telegram-integration-research.md)。
> 这是**独立项目**（独立 git 仓库、独立依赖树），通过根目录的 `dsh-notification/` 与主仓库隔离，
> 不进入 deepseek-harness 的 pnpm workspace。

## 解决什么问题

Harness 现有的所有"通知"都是 **in-session 模型通知**（jobs 完成注入会话、schedule 到期排入会话），
**没有任何外部通道**。结果是：

- 后台任务完成时，用户不在看屏幕就不知道
- 定时提醒只在会话 live 时生效（schedule README 原文：*a cold Session receives no external notification*）
- agent 卡在等用户批准（approval / userQuestions）时，用户根本不知道

本插件补上"外部投递"这一层：`agent 主动来找你`。

## 功能

| 通道 | 说明 |
|---|---|
| **System** | 本地桌面通知（macOS `osascript` / Linux `notify-send` / Windows PowerShell）；无 GUI 时静默降级 |
| **Telegram** | grammY long polling bot：`/start` 白名单、HTML 消息、**inline keyboard 动作按钮**（审批/提问）、≤1 msg/s 限速 |
| **Email** | 零依赖 SMTP 客户端（支持 STARTTLS / AUTH LOGIN）；未配置则不可用 |

核心服务（`NotificationService`）提供：
- **优先级路由**：`urgent` → telegram+system，`normal` → telegram，`low` → email（可覆盖）
- **聚合**：同 `aggregateKey` 的请求在窗口内合并为一条
- **去重**：同一逻辑事件的重复投递被抑制（带 TTL）
- **节流**：每目标最小间隔 + 每分钟上限（尊重 Telegram 限速）
- **失败隔离**：provider 失败 → `ok:false` 结果，**绝不抛给调用方 / 不阻塞 agent**

## 快速开始

```sh
cd dsh-notification
pnpm install --ignore-workspace

# 离线验证（system 通道，会弹桌面通知）
pnpm run demo:notify

# Telegram 打通（需要 .env）
cp .env.example .env
# 填入:
#   DSH_NOTIFY_TELEGRAM_BOT_TOKEN=<来自 @BotFather>
#   DSH_NOTIFY_TELEGRAM_ALLOWED_CHAT_IDS=<你的 chat id, 逗号分隔>
#   DSH_NOTIFY_TELEGRAM_DEFAULT_CHAT_ID=<你的 chat id>
pnpm run demo:telegram
```

> 首次使用：先在 Telegram 里给 bot 发 `/start`，确认连接；若开了 `autoAdmitOnStart`（dev）会自动加入白名单，
> 否则把 `/start` 返回里提示的 chat id 填入 `DSH_NOTIFY_TELEGRAM_ALLOWED_CHAT_IDS` 后重启。

## 测试与检查

```sh
pnpm run typecheck   # tsc --noEmit
pnpm run build       # tsc 编译到 lib/
pnpm test            # vitest（31 个用例，覆盖路由/聚合/节流/去重/失败隔离/三通道）
```

## 架构

```
触发源 (trigger adapters)                    harness 扩展点 (未来集成)
  jobDoneRequest          → ctx.jobs.onJobDone(record)
  scheduleReminderRequest → session/event schedule dispatch
  approvalRequest         → approval/request waterfall
  userQuestionRequest     → ctx.userQuestions.registerProvider(...)
  turnFailedRequest       → turn/* 错误事件
        │
        ▼
  NotificationService ── 优先级路由 + 聚合 + 去重 + 节流 + 失败隔离
        │
        ├─ SystemProvider   → osascript / notify-send / PowerShell
        ├─ EmailProvider    → SMTP (node:net 零依赖客户端)
        └─ TelegramProvider → grammY long polling + /start 白名单 + inline keyboard
```

目录结构：

```
src/
  core/            # 类型、NotificationService、配置加载
  providers/       # system / email(+smtp-client) / telegram
  triggers/        # 触发源适配器（纯 builder，对接 harness 时接到真实扩展点）
  app.ts           # 组合根：config → service + providers
  demo/            # demo:notify（离线）/ demo:telegram（打通）
tests/             # vitest
```

## 配置项（.env）

见 [`.env.example`](.env.example)。密钥（bot token / SMTP password）走环境变量，
接入 harness 后映射到 `ctx.credentials` 引用（secret 永不上 wire / 不进日志）。

## 到 deepseek-harness 的集成路径（MVP 之后的下一步）

本 MVP 是独立可运行的骨架；接入 harness 时按 [notification-plugin-research.md](../notification-plugin-research.md) §5/§6：

1. **seam 进入 harness 包组**：把 `core/` 的 `NotificationService` 落成 `packages/notification/notification` 的
   Service Definition（`ctx.notifications`），三件套（Definition / Provider / Consumer）完整。
2. **触发器接真实扩展点**：`triggers/` 的 builder 接到 `ctx.jobs.onJobDone`、schedule 事件流、
   `approval/request`、`ctx.userQuestions`。
3. **Telegram 通道复用 messaging seam**：与 Telegram 移动客户端共享 Bot provider（见
   telegram-integration-research.md），避免两份 grammY 实现。
4. **凭证走 `ctx.credentials`**：bot token / SMTP password 改为引用式存取。
5. **配置走 `settings` 命名空间 + settings 卡片**。
6. **审批联动**：注册 `ctx.userQuestions` provider，把 Telegram inline keyboard 的 callback
   接回 `AskUserQuestionAnswer`（让 agent 卡住时用户能在手机上批准）。

## 安全要点

- **Telegram 白名单是硬边界**：只向 `allowedChatIds` 中的 chat 发送；未白名单的 chat 调用被拒。
- **HTML 注入防护**：所有发送文本经 `escapeHtml`。
- **密钥不进仓库**：`.env` 被 gitignore；`.env.example` 只含占位。
- **通知默认不进模型上下文**：外部投递是纯副作用；若未来需要"通知摘要注入模型"，必须新增 session 事件
  （满足 harness "model-visible ⟺ logged" 不变量），而不是绕过日志。

## 已知限制 / 后续

- [ ] Telegram `actions` 回调目前仅 ack（MVP 打通投递；审批联动在集成阶段实现）
- [ ] Email 无重试/退避（MVP 失败即返回；可加指数退避）
- [ ] System 通道在 headless 环境（无 GUI）静默降级
- [ ] 邮件 API（Resend/Postmark）作为 SMTP 之外的第二 transport 待做
- [ ] Telegram 通知 + 移动客户端的统一 messaging seam 待做

## 许可

MIT（与 deepseek-harness 一致）。本目录内源码为独立工程。
