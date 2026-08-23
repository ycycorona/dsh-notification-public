/**
 * Trigger-source adapters — the Consumers of the notification seam.
 *
 * Each adapter maps one harness extension point (research §3.2) to a
 * `NotificationRequest`. In the harness integration these adapters subscribe
 * to the real extension points:
 *
 * | Adapter            | Harness hook (integration)                       |
 * |--------------------|--------------------------------------------------|
 * | jobDone            | `ctx.jobs.onJobDone(record)`                     |
 * | scheduleReminder   | `session/event` schedule/change dispatch         |
 * | approvalRequest    | `approval/request` waterfall listener            |
 * | userQuestion       | `ctx.userQuestions.registerProvider(...)`        |
 * | turnFailed         | `turn/*` + error events                          |
 *
 * The MVP ships pure builders that produce requests from plain inputs; the
 * harness integration wires the same builders to the real hooks.
 */
import type {
  NotificationAction,
  NotificationKind,
  NotificationRequest,
} from '../core/types.ts'

export interface JobDoneInput {
  readonly jobId: string
  readonly kind?: string
  readonly label?: string
  readonly status: 'finished' | 'failed'
  readonly outputSnippet?: string
}

export function jobDoneRequest(input: JobDoneInput): NotificationRequest {
  const failed = input.status === 'failed'
  return {
    priority: failed ? 'urgent' : 'normal',
    kind: failed ? 'job-failed' : 'job-done',
    title: `${failed ? '❌' : '✅'} 后台任务 ${failed ? '失败' : '完成'}`,
    body: [
      `Job: ${input.jobId}`,
      input.kind !== undefined ? `Kind: ${input.kind}` : undefined,
      input.label !== undefined ? `Label: ${input.label}` : undefined,
      input.outputSnippet !== undefined && input.outputSnippet !== ''
        ? `\n${input.outputSnippet}`
        : undefined,
    ]
      .filter((l): l is string => l !== undefined)
      .join('\n'),
    aggregateKey: `job:${input.jobId}`,
    correlationId: `job-${input.jobId}`,
  }
}

export interface ScheduleReminderInput {
  readonly scheduleId: string
  readonly prompt: string
  readonly occurrenceAt?: string
}

export function scheduleReminderRequest(input: ScheduleReminderInput): NotificationRequest {
  return {
    priority: 'normal',
    kind: 'schedule-reminder',
    title: '⏰ 定时提醒',
    body: input.occurrenceAt !== undefined
      ? `${input.prompt}\n(发生时间: ${input.occurrenceAt})`
      : input.prompt,
    aggregateKey: `schedule:${input.scheduleId}`,
    correlationId: `schedule-${input.scheduleId}`,
  }
}

export interface ApprovalRequestInput {
  readonly toolName: string
  readonly reason: string
  readonly callId?: string
}

/** Builds an approval notification WITH interactive actions (telegram keyboard). */
export function approvalRequest(input: ApprovalRequestInput): NotificationRequest {
  const actions: readonly NotificationAction[] = [
    { id: 'allow', label: '✅ 允许', style: 'primary' },
    { id: 'reject', label: '🚫 拒绝', style: 'danger' },
  ]
  return {
    priority: 'urgent',
    kind: 'approval-request',
    title: '🔐 需要你的批准',
    body: `工具: ${input.toolName}\n理由: ${input.reason}`,
    actions,
    correlationId: input.callId !== undefined ? `approval-${input.callId}` : `approval-${Date.now()}`,
  }
}

export interface UserQuestionInput {
  readonly question: string
  readonly detail?: string
  readonly options: readonly { label: string; description?: string }[]
  readonly questionId: string
}

export function userQuestionRequest(input: UserQuestionInput): NotificationRequest {
  const actions: readonly NotificationAction[] = input.options.map((o, i) => ({
    id: `opt-${i}`,
    label: o.label,
  }))
  return {
    priority: 'urgent',
    kind: 'user-question',
    title: '❓ 需要你的回答',
    body: input.detail !== undefined ? `${input.question}\n\n${input.detail}` : input.question,
    actions,
    correlationId: `question-${input.questionId}`,
  }
}

export interface TurnDoneInput {
  readonly sessionId: string
  readonly turn: number
}

/** Builds a lightweight "reply finished" notification, one per completed turn. */
export function turnDoneRequest(input: TurnDoneInput): NotificationRequest {
  return {
    priority: 'normal',
    kind: 'turn-done',
    title: '✅ 回复完成',
    body: `会话: ${input.sessionId}\n第 ${input.turn} 轮`,
    correlationId: `turn-${input.sessionId}-${input.turn}`,
  }
}

export interface TurnFailedInput {
  readonly error: string
  readonly sessionId?: string
}

export function turnFailedRequest(input: TurnFailedInput): NotificationRequest {
  return {
    priority: 'urgent',
    kind: 'turn-failed',
    title: '⚠️ Agent 出错',
    body: input.sessionId !== undefined
      ? `会话: ${input.sessionId}\n错误: ${input.error}`
      : `错误: ${input.error}`,
    correlationId: `turn-${input.sessionId ?? Date.now()}`,
  }
}

/** Demo trigger: fire a synthetic event from the CLI (see src/demo). */
export type { NotificationKind }
