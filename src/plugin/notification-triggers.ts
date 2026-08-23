/**
 * Notification trigger Consumers for background jobs and schedule reminders.
 *
 * Conversation-lifecycle notifications (approval, structured questions, task
 * success/failure, subagent completion) are handled by
 * `notification-session-trigger`, which reads the authoritative `session/event`
 * firehose. This plugin keeps the live-service triggers that have no durable
 * session equivalent.
 */
import type { Context } from '@deepseek-ai/cordis'
import { jobDoneRequest, scheduleReminderRequest } from '../triggers/trigger-adapters.ts'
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

  tctx.on('schedule/change', (change) => {
    if (change.operation === 'dispatch') {
      notify(scheduleReminderRequest({
        scheduleId: change.id,
        prompt: '定时任务已到期',
      }))
    }
  })
}
