/**
 * Offline demo — exercises the seam with System (+ Email if configured)
 * without a Telegram token. Run: pnpm run demo:notify
 */
import { createNotificationApp } from '../app.ts'
import { loadConfig } from '../core/config.ts'
import {
  jobDoneRequest,
  scheduleReminderRequest,
  turnFailedRequest,
  userQuestionRequest,
} from '../triggers/trigger-adapters.ts'

async function main(): Promise<void> {
  const config = loadConfig()
  const app = await createNotificationApp(config)
  console.log('配置的通道:', app.service.availableChannels.join(', ') || '(无)')

  // 1) job 完成
  await app.notify(jobDoneRequest({
    jobId: 'bash-1',
    kind: 'bash',
    label: 'pnpm run test',
    status: 'finished',
    outputSnippet: 'All 42 tests passed.',
  }))

  // 2) 定时提醒
  await app.notify(scheduleReminderRequest({
    scheduleId: 's-1',
    prompt: '记得查看今天的 PR 审查。',
    occurrenceAt: '2026-08-21T19:30:00Z',
  }))

  // 3) 提问（带动作按钮，telegram 通道显示键盘）
  await app.notify(userQuestionRequest({
    questionId: 'q-1',
    question: '是否允许 agent 执行 npm install？',
    detail: '工具: shell_bash',
    options: [{ label: '允许' }, { label: '拒绝' }],
  }))

  // 4) 失败（urgent → telegram+system）
  await app.notify(turnFailedRequest({
    sessionId: 'abc-123',
    error: 'Model API returned 429 rate limit exceeded',
  }))

  await app.stop()
  console.log('\n✅ 演示完成（telegram 通道需配置 token 才会实际发送）')
}

void main()
