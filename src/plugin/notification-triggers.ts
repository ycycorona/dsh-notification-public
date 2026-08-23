/**
 * Notification trigger Consumers: subscribe real harness extension points and
 * emit `NotificationRequest`s through `ctx.notifications`.
 *
 * The plugin uses structural views of the seams it consumes so it stays a
 * lightweight standalone Consumer without importing each Service Definition
 * package's concrete types.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  approvalRequest,
  jobDoneRequest,
  scheduleReminderRequest,
} from '../triggers/trigger-adapters.ts'
import type { NotificationRequest } from '../core/types.ts'

export const name = 'notification-triggers'
export const inject = ['notifications', 'jobs']

/** Terminal job statuses the trigger notifies about. */
type TerminalJobStatus = 'completed' | 'killed' | 'failed'

interface JobDoneSnapshot {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: TerminalJobStatus
  readonly output?: string
}

interface ApprovalRequestPayload {
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
}

interface ScheduleChangePayload {
  readonly operation: 'create' | 'delete' | 'dispatch'
  readonly id: string
}

/** Structural view of the seams this plugin consumes. */
interface TriggerContext {
  readonly notifications: { readonly notify: (request: NotificationRequest) => Promise<unknown> }
  readonly jobs?: {
    readonly onJobDone: (listener: (snapshot: JobDoneSnapshot) => void) => () => void
  }
  on(name: 'approval/request', listener: (request: ApprovalRequestPayload, next: () => unknown) => unknown): () => boolean
  on(name: 'schedule/change', listener: (change: ScheduleChangePayload) => unknown): () => boolean
}

export function apply(ctx: Context): void {
  const tctx = ctx as unknown as TriggerContext
  const notify = (request: NotificationRequest): void => {
    void tctx.notifications.notify(request)
  }

  tctx.jobs?.onJobDone((snapshot) => {
    notify(jobDoneRequest({
      jobId: snapshot.id,
      kind: snapshot.kind,
      label: snapshot.label,
      status: snapshot.status === 'failed' ? 'failed' : 'finished',
      outputSnippet: snapshot.output,
    }))
  })

  // approval/request is a waterfall: fire the notification, then delegate.
  tctx.on('approval/request', (request, next) => {
    notify(approvalRequest({
      toolName: request.toolName,
      reason: request.reason ?? '',
      callId: request.callId,
    }))
    return next()
  })

  tctx.on('schedule/change', (change) => {
    if (change.operation === 'dispatch') {
      notify(scheduleReminderRequest({
        scheduleId: change.id,
        prompt: '定时任务已到期',
      }))
    }
  })
  // `userQuestions` is intentionally deferred: a Telegram answerer is a separate
  // line, and registering a non-functional provider would break the harness.
}
