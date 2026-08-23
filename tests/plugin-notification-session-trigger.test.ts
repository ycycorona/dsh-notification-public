import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  apply,
  Config,
  toNotificationRequest,
  type SessionTriggerConfig,
} from '../src/plugin/notification-session-trigger.ts'
import type { SessionNotificationEvent } from '../src/triggers/session-classifier.ts'
import type { NotificationRequest } from '../src/core/types.ts'

const ALL_ENABLED: SessionTriggerConfig = {
  approvalPendingEnabled: true,
  questionPendingEnabled: true,
  taskSucceededEnabled: true,
  taskFailedEnabled: true,
  subagentTaskEndedEnabled: true,
}

function fakeTriggerContext() {
  const sessionListeners: Array<(session: { id: string; header: { origin?: 'subagent'; delegationDepth?: number } }, event: { type: string; seq: number; time: number; data: unknown }) => unknown> = []
  const notified: NotificationRequest[] = []
  const ctx = {
    notifications: { notify: vi.fn(async (request: NotificationRequest) => { notified.push(request) }) },
    on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
      if (event === 'session/event') sessionListeners.push(listener as never)
      return () => true
    }),
  } as unknown as Context
  return { ctx, sessionListeners, notified }
}

function event(type: string, seq: number, data: unknown, time = 1700000000000) {
  return { type, seq, time, data }
}

describe('toNotificationRequest', () => {
  const base: SessionNotificationEvent = {
    type: 'task-succeeded',
    sessionId: 'sess-1',
    occurredAt: 1700000000000,
    turn: 2,
    eventId: 'sess-1:5:turn/end',
  }

  it('maps task-succeeded to turn-done', () => {
    expect(toNotificationRequest(base, ALL_ENABLED)).toMatchObject({ kind: 'turn-done', title: '✅ 任务完成' })
  })

  it('maps subagent-finished to subagent-finished with outcome', () => {
    const sub: SessionNotificationEvent = { ...base, type: 'subagent-finished', outcome: 'failure' }
    expect(toNotificationRequest(sub, ALL_ENABLED)).toMatchObject({ kind: 'subagent-finished', priority: 'urgent', title: '⚠️ 子代理失败' })
  })

  it('returns undefined when a kind is disabled', () => {
    expect(toNotificationRequest(base, { ...ALL_ENABLED, taskSucceededEnabled: false })).toBeUndefined()
  })

  it('maps approval-required to approval-request', () => {
    const approval: SessionNotificationEvent = { ...base, type: 'approval-required', turn: undefined }
    expect(toNotificationRequest(approval, ALL_ENABLED)).toMatchObject({ kind: 'approval-request', priority: 'urgent' })
  })
})

describe('notification-session-trigger', () => {
  it('Config schema defaults every toggle to true', () => {
    expect(Config({})).toEqual({
      approvalPendingEnabled: true,
      questionPendingEnabled: true,
      taskSucceededEnabled: true,
      taskFailedEnabled: true,
      subagentTaskEndedEnabled: true,
    })
    expect(Config({ taskSucceededEnabled: false }).taskSucceededEnabled).toBe(false)
  })

  it('subscribes session/event and notifies a completed turn', () => {
    const t = fakeTriggerContext()
    apply(t.ctx, ALL_ENABLED)
    expect(t.ctx.on).toHaveBeenCalledWith('session/event', expect.any(Function))
    t.sessionListeners[0]!(
      { id: 'sess-1', header: {} },
      event('turn/end', 5, { turn: 2, reason: { kind: 'completed' } }),
    )
    expect(t.notified).toHaveLength(1)
    expect(t.notified[0]).toMatchObject({ kind: 'turn-done', title: '✅ 任务完成' })
  })

  it('does not notify disabled kinds', () => {
    const t = fakeTriggerContext()
    apply(t.ctx, { ...ALL_ENABLED, taskSucceededEnabled: false })
    t.sessionListeners[0]!(
      { id: 'sess-1', header: {} },
      event('turn/end', 5, { turn: 2, reason: { kind: 'completed' } }),
    )
    expect(t.notified).toHaveLength(0)
  })
})
