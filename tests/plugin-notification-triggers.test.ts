import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/plugin/notification-triggers.ts'
import type { NotificationRequest } from '../src/core/types.ts'

interface JobDoneSnapshot {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: 'completed' | 'killed' | 'failed'
  readonly output?: string
}

function fakeTriggerContext() {
  const jobListeners: Array<(snapshot: JobDoneSnapshot) => void> = []
  const approvalListeners: Array<(request: { toolName: string; callId?: string; reason?: string }, next: () => unknown) => unknown> = []
  const scheduleListeners: Array<(change: { operation: string; id: string }) => unknown> = []
  const turnStoppingListeners: Array<(payload: { agent: { id: string }; turn: number }) => unknown> = []
  const agentErrorListeners: Array<(payload: { agent: { id: string }; error: unknown }) => unknown> = []
  const notified: NotificationRequest[] = []

  const ctx = {
    notifications: {
      notify: vi.fn(async (request: NotificationRequest) => {
        notified.push(request)
      }),
    },
    jobs: {
      onJobDone: vi.fn((listener: (snapshot: JobDoneSnapshot) => void) => {
        jobListeners.push(listener)
        return () => {}
      }),
    },
    on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
      if (event === 'approval/request') approvalListeners.push(listener as never)
      if (event === 'schedule/change') scheduleListeners.push(listener as never)
      if (event === 'agent/turn-stopping') turnStoppingListeners.push(listener as never)
      if (event === 'agent/error') agentErrorListeners.push(listener as never)
      return () => true
    }),
  } as unknown as Context

  return { ctx, jobListeners, approvalListeners, scheduleListeners, turnStoppingListeners, agentErrorListeners, notified }
}

describe('notification-triggers', () => {
  it('subscribes jobs, approval, and schedule on apply', () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    expect(t.ctx.jobs.onJobDone).toHaveBeenCalled()
    expect(t.ctx.on).toHaveBeenCalledWith('approval/request', expect.any(Function))
    expect(t.ctx.on).toHaveBeenCalledWith('schedule/change', expect.any(Function))
    expect(t.ctx.on).toHaveBeenCalledWith('agent/turn-stopping', expect.any(Function))
    expect(t.ctx.on).toHaveBeenCalledWith('agent/error', expect.any(Function))
  })

  it('emits a job-done notification for a completed job', async () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    t.jobListeners[0]!({ id: 'bash-1', kind: 'bash', label: 'pnpm build', status: 'completed' })
    expect(t.notified).toHaveLength(1)
    expect(t.notified[0]).toMatchObject({ kind: 'job-done', aggregateKey: 'job:bash-1' })
  })

  it('escalates a failed job to urgent job-failed', async () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    t.jobListeners[0]!({ id: 'bash-2', kind: 'bash', label: 'pnpm build', status: 'failed', output: 'boom' })
    expect(t.notified[0]).toMatchObject({ kind: 'job-failed', priority: 'urgent' })
  })

  it('emits an approval notification and delegates via next()', async () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    const next = vi.fn(() => 'delegated')
    const result = await t.approvalListeners[0]!({ toolName: 'shell_bash', reason: 'npm install', callId: 'c1' }, next)
    expect(result).toBe('delegated')
    expect(next).toHaveBeenCalled()
    expect(t.notified[0]).toMatchObject({ kind: 'approval-request', priority: 'urgent', correlationId: 'approval-c1' })
  })

  it('emits a schedule reminder only on dispatch', async () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    t.scheduleListeners[0]!({ operation: 'create', id: 's-1' })
    expect(t.notified).toHaveLength(0)
    t.scheduleListeners[0]!({ operation: 'dispatch', id: 's-1' })
    expect(t.notified).toHaveLength(1)
    expect(t.notified[0]).toMatchObject({ kind: 'schedule-reminder', aggregateKey: 'schedule:s-1' })
  })

  it('emits a turn-done notification when a turn stops', async () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    t.turnStoppingListeners[0]!({ agent: { id: 'sess-1' }, turn: 3 })
    expect(t.notified).toHaveLength(1)
    expect(t.notified[0]).toMatchObject({ kind: 'turn-done', correlationId: 'turn-sess-1-3' })
  })

  it('emits a turn-failed notification on agent error', async () => {
    const t = fakeTriggerContext()
    apply(t.ctx)
    t.agentErrorListeners[0]!({ agent: { id: 'sess-1' }, error: new Error('boom') })
    expect(t.notified).toHaveLength(1)
    expect(t.notified[0]).toMatchObject({ kind: 'turn-failed', priority: 'urgent' })
  })
})
