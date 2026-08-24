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
  includeSessionTitle: true,
}

function fakeTriggerContext() {
  const sessionListeners: Array<(session: {
    id: string
    header: { origin?: 'subagent'; delegationDepth?: number }
    events?: Array<{ type: string; seq: number; time: number; data: unknown }>
  }, event: { type: string; seq: number; time: number; data: unknown }) => unknown> = []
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

  it.each([
    ['approval-required', undefined, undefined],
    ['question-required', undefined, undefined],
    ['task-succeeded', 2, undefined],
    ['task-failed', 2, undefined],
    ['subagent-finished', 2, 'success'],
  ] as const)('adds the session title to %s notifications', (type, turn, outcome) => {
    const notificationEvent: SessionNotificationEvent = {
      ...base,
      type,
      turn,
      outcome,
    }
    expect(toNotificationRequest(notificationEvent, ALL_ENABLED, 'Quarterly report')).toMatchObject({
      body: type === 'task-succeeded' || type === 'task-failed'
        ? '标题: Quarterly report\n会话: sess-1\n第 2 轮'
        : '标题: Quarterly report\n会话: sess-1',
    })
  })

  it('preserves the old body when the title is absent or disabled', () => {
    expect(toNotificationRequest(base, ALL_ENABLED)?.body).toBe('会话: sess-1\n第 2 轮')
    expect(toNotificationRequest(
      base,
      { ...ALL_ENABLED, includeSessionTitle: false },
      'Quarterly report',
    )?.body).toBe('会话: sess-1\n第 2 轮')
  })

  it('normalizes and truncates a title before display', () => {
    const title = `  Quarterly\n\t report  ${'🙂'.repeat(210)}`
    const expected = `Quarterly report ${'🙂'.repeat(183)}`
    expect(toNotificationRequest(base, ALL_ENABLED, title)?.body).toBe(
      `标题: ${expected}\n会话: sess-1\n第 2 轮`,
    )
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
      includeSessionTitle: true,
    })
    expect(Config({ taskSucceededEnabled: false }).taskSucceededEnabled).toBe(false)
    expect(Config({ includeSessionTitle: false }).includeSessionTitle).toBe(false)
  })

  it('subscribes session/event and notifies a completed turn', () => {
    const t = fakeTriggerContext()
    apply(t.ctx, ALL_ENABLED)
    expect(t.ctx.on).toHaveBeenCalledWith('session/event', expect.any(Function))
    const completed = event('turn/end', 5, { turn: 2, reason: { kind: 'completed' } })
    t.sessionListeners[0]!({
      id: 'sess-1',
      header: {},
      events: [event('session/title', 4, { title: 'Profile validation' }), completed],
    }, completed)
    expect(t.notified).toHaveLength(1)
    expect(t.notified[0]).toMatchObject({
      kind: 'turn-done',
      title: '✅ 任务完成',
      body: '标题: Profile validation\n会话: sess-1\n第 2 轮',
    })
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
