/**
 * Session-event notification Consumer: subscribes `session/event`, classifies
 * durable events into privacy-safe notification events, and routes the enabled
 * kinds through `ctx.notifications`. An optional session title comes only from
 * the durable log and is normalized before it enters the notification body.
 *
 * It uses the structural `session/event` firehose (the authoritative durable
 * event stream) instead of scattered live-event subscriptions, so one listener
 * and one pure classifier cover approval, structured questions, task
 * success/failure, and subagent completion.
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  classify,
  sessionTitleOf,
  type SessionEventView,
  type SessionNotificationEvent,
  type SessionView,
} from '../triggers/session-classifier.ts'
import type { NotificationRequest } from '../core/types.ts'

export const name = 'notification-session-trigger'
export const inject = ['notifications']

/** Per-kind enablement toggles (deployment-varying, defaults all on). */
export const Config = z.object({
  approvalPendingEnabled: z.boolean().default(true),
  questionPendingEnabled: z.boolean().default(true),
  taskSucceededEnabled: z.boolean().default(true),
  taskFailedEnabled: z.boolean().default(true),
  subagentTaskEndedEnabled: z.boolean().default(true),
  includeSessionTitle: z.boolean().default(true),
})

/** Resolved enablement toggles. */
export interface SessionTriggerConfig {
  readonly approvalPendingEnabled: boolean
  readonly questionPendingEnabled: boolean
  readonly taskSucceededEnabled: boolean
  readonly taskFailedEnabled: boolean
  readonly subagentTaskEndedEnabled: boolean
  readonly includeSessionTitle: boolean
}

/** Structural view of the seams this Consumer uses. */
interface TriggerContext {
  readonly notifications: { readonly notify: (request: NotificationRequest) => Promise<unknown> }
  on(name: 'session/event', listener: (session: SessionView, event: SessionEventView) => unknown): () => boolean
}

/** Maximum title length in Unicode code points after whitespace normalization. */
const MAX_NOTIFICATION_TITLE_LENGTH = 200

/** Normalize a logged title for one-line notification display. */
function notificationTitle(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const singleLine = title.replace(/\s+/gu, ' ').trim()
  if (singleLine.length === 0) return undefined
  return [...singleLine].slice(0, MAX_NOTIFICATION_TITLE_LENGTH).join('')
}

/** Build the shared body prefix while preserving the title-free format. */
function notificationBody(
  event: SessionNotificationEvent,
  includeTitle: boolean,
  sessionTitle: string | undefined,
  includeTurn: boolean,
): string {
  const lines: string[] = []
  const title = includeTitle ? notificationTitle(sessionTitle) : undefined
  if (title !== undefined) lines.push(`标题: ${title}`)
  lines.push(`会话: ${event.sessionId}`)
  if (includeTurn) lines.push(`第 ${event.turn} 轮`)
  return lines.join('\n')
}

/**
 * Map one classified notification event to a delivery request, or `undefined`
 * when its kind is disabled. Bodies optionally carry the latest logged session
 * title, but never chat, question, approval, or tool parameters.
 * @param event - the normalized notification event.
 * @param config - per-kind enablement toggles.
 * @param sessionTitle - optional last-wins title from the durable session log.
 * @returns the delivery request, or `undefined` when the kind is disabled.
 */
export function toNotificationRequest(
  event: SessionNotificationEvent,
  config: SessionTriggerConfig,
  sessionTitle?: string,
): NotificationRequest | undefined {
  switch (event.type) {
    case 'approval-required':
      if (!config.approvalPendingEnabled) return undefined
      return {
        priority: 'urgent',
        kind: 'approval-request',
        title: '🔐 需要你的审批',
        body: notificationBody(event, config.includeSessionTitle, sessionTitle, false),
        correlationId: event.eventId,
      }
    case 'question-required':
      if (!config.questionPendingEnabled) return undefined
      return {
        priority: 'urgent',
        kind: 'user-question',
        title: '❓ 需要你的回答',
        body: notificationBody(event, config.includeSessionTitle, sessionTitle, false),
        correlationId: event.eventId,
      }
    case 'task-succeeded':
      if (!config.taskSucceededEnabled) return undefined
      return {
        priority: 'normal',
        kind: 'turn-done',
        title: '✅ 任务完成',
        body: notificationBody(event, config.includeSessionTitle, sessionTitle, true),
        correlationId: event.eventId,
      }
    case 'task-failed':
      if (!config.taskFailedEnabled) return undefined
      return {
        priority: 'urgent',
        kind: 'turn-failed',
        title: '⚠️ 任务失败',
        body: notificationBody(event, config.includeSessionTitle, sessionTitle, true),
        correlationId: event.eventId,
      }
    case 'subagent-finished': {
      if (!config.subagentTaskEndedEnabled) return undefined
      const success = event.outcome === 'success'
      return {
        priority: success ? 'normal' : 'urgent',
        kind: 'subagent-finished',
        title: success ? '✅ 子代理完成' : '⚠️ 子代理失败',
        body: notificationBody(event, config.includeSessionTitle, sessionTitle, false),
        correlationId: event.eventId,
      }
    }
  }
}

/** Cordis entry point: classify session events and notify enabled kinds. */
export function apply(ctx: Context, config: SessionTriggerConfig): void {
  const tctx = ctx as unknown as TriggerContext
  tctx.on('session/event', (session, event) => {
    const classified = classify(session, event)
    if (classified === undefined) return
    const request = toNotificationRequest(classified, config, sessionTitleOf(session))
    if (request === undefined) return
    void tctx.notifications.notify(request)
  })
}
