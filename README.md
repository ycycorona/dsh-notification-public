# dsh-notification

为 DeepSeek Harness 提供外部通知能力的独立 Cordis 插件（**System / Email / Telegram** 三通道）。

## 是什么

Harness 现有的"通知"都是 in-session 模型通知，没有外部通道。本插件补上"外部投递"这一层：后台任务完成、定时提醒到期、agent 等待批准时，把消息送到系统通知 / 邮件 / Telegram。

| 通道 | 实现 |
|---|---|
| System | macOS `osascript` / Linux `notify-send` / Windows PowerShell；无 GUI 静默降级 |
| Email | 零依赖 SMTP（STARTTLS / AUTH LOGIN） |
| Telegram | 零依赖 fetch 长轮询 bot（getMe/deleteWebhook/getUpdates/sendMessage），HTML 转义 + inline keyboard + 白名单 |

核心能力：优先级路由、聚合、去重、节流、失败隔离。

## 架构

独立 git 工程，开发期以主仓库为**只读依赖源**（tsconfig `paths` + vitest `resolve.alias`），不写主仓库 `packages/`。

```
src/
  core/            # 通道中立词汇；路由/聚合/节流/去重核心 bus
  providers/       # system / email(+smtp-client) / telegram-bot(fetch)
  triggers/        # 触发源 builder（纯函数）
  plugin/          # Cordis 层：
                   #   notifications.ts         抽象 seam（ctx.notifications）
                   #   notification-local.ts   本地实现（装配三通道 + 凭证 + ctx.effect）
                   #   notification-triggers.ts 触发消费者（jobs/approval/schedule）
                   #   config.ts               settings schema + credentialRef
  app.ts, demo/    # MVP 独立 demo（非插件装载路径）
cordis.patch.yml   # bundle patch：insert notifications + notification-triggers
```

## 安装到 DSH

```sh
cd dsh-notification
pnpm install --ignore-workspace
pnpm run build            # 生成 lib/

# 装载到某个 profile（例如 notification）
dsh plugin --profile notification add file:$(pwd)

# 校验组合结果
dsh --profile notification --dump-config
```

`dump-config` 末尾应出现：

```yaml
# == dsh-notification
- id: notifications
  name: dsh-notification/notification-local
- id: notification-triggers
  name: dsh-notification/notification-triggers
```

## 配置

凭证经 `ctx.credentials` 引用（明文不落配置），设置经 bundle 行的 `config` 覆盖。

凭证文件 `$DSH_HOME/.credentials.yaml`：

```yaml
version: 1
refs:
  DSH_NOTIFY_TELEGRAM_BOT_TOKEN: "123456:ABC..."
```

在 profile 的 `cordis.patch.yml` 覆盖 `notifications` 行（字段见 `src/plugin/config.ts`）：

```yaml
- id: notifications
  config:
    telegramBotTokenRef: DSH_NOTIFY_TELEGRAM_BOT_TOKEN
    telegramAllowedChatIds: [你的chat_id]
    telegramDefaultChatId: 你的chat_id
    telegramRequestTimeoutMs: 10000
    telegramLongPollTimeoutSeconds: 30
    telegramRetryBaseMs: 1000
    telegramRetryMaxMs: 30000
```

| 字段 | 说明 |
|---|---|
| systemEnabled | 系统通道开关（默认 true） |
| telegramBotTokenRef | Telegram token 的凭证引用名 |
| telegramAllowedChatIds | 白名单 chat id（安全边界） |
| telegramDefaultChatId | 未指定 target 时的默认 chat |
| telegramApiBaseUrl | 自建 bot API 地址 |
| telegramRequestTimeoutMs | 短请求客户端超时，默认 10000 ms |
| telegramLongPollTimeoutSeconds | `getUpdates` 服务端长轮询时间，默认 30 秒 |
| telegramRetryBaseMs | 连接瞬时失败的指数退避基数，默认 1000 ms |
| telegramRetryMaxMs | 连接退避上限，默认 30000 ms |
| emailHost / emailPort / emailSecure / emailUserRef / emailPasswordRef / emailFrom / emailTo | SMTP 配置 |

### Telegram 故障语义

- fetch bot 用单一 supervisor 管理 `getMe → deleteWebhook → getUpdates`。network、timeout、408、409、429 和 5xx 进入有上限的指数退避并使用 full jitter；429 的等待时间不小于 `retry_after`。
- 401/403/404 等永久错误停止长轮询。local service 保持 fail-soft，Telegram 故障不会阻止 DSH 启动。
- 入站连接状态为 `stopped / connecting / polling / retrying / failed`；`available` 只表示 Telegram 出站已配置，不代表长轮询健康。
- 同一 chat 的出站请求按 Promise 队列串行，相邻尝试至少间隔一秒。只有明确且带 `retry_after` 的 429 自动重试一次；network、timeout 和 5xx 不重发，避免重复通知。
- dispose 会中止 supervisor 持有的 fetch 或退避并等待其退出。无法解析 token 凭证时不会创建空 token bot。

## 构建与测试

```sh
pnpm run typecheck   # tsc --noEmit
pnpm run build       # tsc → lib/
pnpm test            # vitest 全量测试
```

注：`telegram-e2e` 需要绑定 `127.0.0.1`，沙箱内会 `EPERM`；在宿主环境运行即可通过。

## 安全要点

- Telegram 白名单是硬边界：只向 `allowedChatIds` 发送。
- 通知默认不进模型上下文（纯外部副作用，不新增 `SessionEventMap` 成员）。
- 凭证只存引用名，值在 Telegram bot 首次启动时经 `ctx.credentials.resolve` 解析，不落日志 / 线。

## 已知限制 / 后续

- [x] 真实 Telegram token 真机验收（正常发送 / 断网自动恢复，Phase B 已完成）
- [ ] 真实 SMTP 网络验证（fake e2e 已覆盖协议路径）
- [ ] Telegram `actions` 回调目前仅 ack（审批联动待做）
- [ ] schedule `dispatch` 只带 `id`，`prompt` 待接 schedule 读接口
- [ ] `userQuestions` provider 未注册（Telegram 应答器属另一条线）

## 许可

MIT。
