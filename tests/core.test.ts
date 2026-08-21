import { describe, expect, it, vi } from 'vitest'
import { NotificationService } from '../src/core/notification-service.ts'
import type { NotificationProvider, PreparedDelivery } from '../src/core/types.ts'

function fakeProvider(
  channel: 'system' | 'email' | 'telegram',
  opts: { available?: boolean; failWith?: Error } = {},
): NotificationProvider & { calls: PreparedDelivery[] } {
  const calls: PreparedDelivery[] = []
  return {
    channel,
    get available() {
      return opts.available ?? true
    },
    async deliver(delivery) {
      calls.push(delivery)
      if (opts.failWith !== undefined) throw opts.failWith
      return { channel, ok: true }
    },
    calls,
  }
}

describe('NotificationService routing', () => {
  it('routes urgent to telegram+system (default table)', async () => {
    const service = new NotificationService()
    const sys = fakeProvider('system')
    const tg = fakeProvider('telegram')
    service.register(sys)
    service.register(tg)
    const out = await service.notify({
      priority: 'urgent',
      kind: 'approval-request',
      title: '批准?',
      body: '…',
    })
    expect(out.allOk).toBe(true)
    expect(out.routed.sort()).toEqual(['system', 'telegram'])
  })

  it('routes low to email only by default', async () => {
    const service = new NotificationService()
    const sys = fakeProvider('system')
    const tg = fakeProvider('telegram')
    const email = fakeProvider('email')
    service.register(sys)
    service.register(tg)
    service.register(email)
    const out = await service.notify({
      priority: 'low',
      kind: 'custom',
      title: '摘要',
      body: '…',
    })
    expect(out.routed).toEqual(['email'])
  })

  it('respects a routing override', async () => {
    const service = new NotificationService({
      routing: { urgent: ['system'], normal: ['system'], low: ['email'] },
    })
    const sys = fakeProvider('system')
    service.register(sys)
    const out = await service.notify({
      priority: 'urgent',
      kind: 'custom',
      title: 'x',
      body: 'y',
    })
    expect(out.routed).toEqual(['system'])
  })

  it('skips unavailable providers', async () => {
    const service = new NotificationService()
    const tg = fakeProvider('telegram', { available: false })
    service.register(tg)
    const out = await service.notify({ kind: 'custom', title: 'x', body: 'y' })
    expect(out.routed).toEqual([])
    expect(out.allOk).toBe(true)
  })
})

describe('NotificationService failure isolation', () => {
  it('never throws when a provider fails; reports ok:false', async () => {
    const service = new NotificationService({ routing: { urgent: ['system'] } })
    const sys = fakeProvider('system', { failWith: new Error('boom') })
    service.register(sys)
    const out = await service.notify({ priority: 'urgent', kind: 'custom', title: 'x', body: 'y' })
    expect(out.allOk).toBe(false)
    expect(out.results[0]?.ok).toBe(false)
    expect(out.results[0]?.error).toContain('boom')
  })
})

describe('NotificationService aggregation & throttle', () => {
  it('aggregates same-key requests in the window', async () => {
    const clock = vi.fn(() => 0)
    const service = new NotificationService({ policy: { aggregateWindowMs: 5000 }, now: clock })
    const tg = fakeProvider('telegram')
    service.register(tg)
    const req = { kind: 'job-done' as const, title: '任务', body: 'v1', aggregateKey: 'job:1' }
    const first = await service.notify(req)
    expect(first.routed).toEqual(['telegram'])
    clock.mockReturnValue(1000)
    const second = await service.notify({ ...req, body: 'v2' })
    expect(second.routed).toEqual([])
    expect(tg.calls).toHaveLength(1)
  })

  it('expires aggregation after the window', async () => {
    let t = 0
    const service = new NotificationService({ policy: { aggregateWindowMs: 5000 }, now: () => t })
    const tg = fakeProvider('telegram')
    service.register(tg)
    const req = { kind: 'job-done' as const, title: '任务', body: 'v1', aggregateKey: 'job:2' }
    await service.notify(req)
    t = 6000
    await service.notify({ ...req, body: 'v2' })
    expect(tg.calls).toHaveLength(2)
  })

  it('dedupes identical deliveries', async () => {
    const service = new NotificationService({ routing: { urgent: ['system'] } })
    const sys = fakeProvider('system')
    service.register(sys)
    await service.notify({ priority: 'urgent', kind: 'custom', title: 'same', body: 'same' })
    await service.notify({ priority: 'urgent', kind: 'custom', title: 'same', body: 'same' })
    expect(sys.calls).toHaveLength(1)
  })

  it('throttles rapid sends to the same target (min interval)', async () => {
    const clock = vi.fn(() => 0)
    const service = new NotificationService({ policy: { minIntervalMs: 1000 }, now: clock })
    const tg = fakeProvider('telegram')
    service.register(tg)
    const req = { kind: 'custom' as const, title: 'a', body: 'b', aggregateKey: 'ev-1' }
    await service.notify(req)
    clock.mockReturnValue(500)
    const second = await service.notify({ ...req, aggregateKey: 'ev-2', title: 'a2' })
    expect(second.results[0]?.ok).toBe(false)
    expect(second.results[0]?.error).toBe('throttled')
  })
})
