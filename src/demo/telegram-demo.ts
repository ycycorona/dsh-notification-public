/**
 * Telegram end-to-end demo — the MVP's core "打通" target.
 *
 * Starts the bot in long-polling mode, then fires a few synthetic trigger
 * events (job done / approval request with inline buttons) routed to the
 * configured Telegram channel. Run: pnpm run demo:telegram
 *
 * Requires in .env:
 *   DSH_NOTIFY_TELEGRAM_BOT_TOKEN=...
 *   DSH_NOTIFY_TELEGRAM_DEFAULT_CHAT_ID=...   (or ALLOWED_CHAT_IDS + target)
 *   DSH_NOTIFY_TELEGRAM_ALLOWED_CHAT_IDS=...  (comma separated)
 *
 * First send /start to the bot from Telegram so the chat id is whitelisted.
 */
import { createNotificationApp } from '../app.ts'
import { loadConfig } from '../core/config.ts'
import {
  approvalRequest,
  jobDoneRequest,
  scheduleReminderRequest,
} from '../triggers/trigger-adapters.ts'

async function main(): Promise<void> {
  const config = loadConfig()
  if (config.telegram === undefined) {
    console.error('缺少 DSH_NOTIFY_TELEGRAM_BOT_TOKEN — 无法启动 Telegram 通道')
    console.error('复制 .env.example 为 .env 并填入 token / chat id')
    process.exit(1)
  }

  const app = await createNotificationApp(config)
  console.log('配置的通道:', app.service.availableChannels.join(', ') || '(无)')
  console.log('Telegram bot 已开始 long polling。向 bot 发送 /start 以确认连接。\n')

  // Fire events with small delays so Telegram's 1 msg/s floor is respected.
  const outcomes: Array<Promise<unknown>> = []

  outcomes.push((async () => {
    await delay(1500)
    const out = await app.notify(jobDoneRequest({
      jobId: 'bash-3',
      kind: 'bash',
      label: 'pnpm run build',
      status: 'finished',
      outputSnippet: 'lib/ emitted successfully.',
    }))
    log('任务完成', out.routed, out.allOk)
  })())

  outcomes.push((async () => {
    await delay(4000)
    const out = await app.notify(scheduleReminderRequest({
      scheduleId: 's-9',
      prompt: '下午 6 点记得提交代码。',
    }))
    log('定时提醒', out.routed, out.allOk)
  })())

  outcomes.push((async () => {
    await delay(6500)
    const out = await app.notify(approvalRequest({
      toolName: 'shell_bash',
      reason: '需要执行: npm install --save-dev vitest',
      callId: 'call_123',
    }))
    log('审批请求（含按钮）', out.routed, out.allOk)
  })())

  await Promise.all(outcomes)
  await delay(500)
  console.log('\n✅ Telegram 演示完成。按 Ctrl+C 退出。')
  await app.stop()
}

function log(label: string, routed: readonly string[], ok: boolean): void {
  console.log(`  [${label}] → 路由: ${routed.join(', ') || '(无)'} · ${ok ? '✅' : '⚠️ 部分失败'}`)
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

void main()
