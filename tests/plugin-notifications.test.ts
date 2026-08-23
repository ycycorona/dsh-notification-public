import { describe, expect, it, vi } from 'vitest'
import { NotificationService } from '../src/plugin/notifications.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { NotificationProvider } from '../src/core/types.ts'

class ConcreteService extends NotificationService {
  register(_provider: NotificationProvider): () => void {
    return () => {}
  }

  async notify() {
    throw new Error('not implemented in test')
  }

  availableChannels() {
    return []
  }
}

describe('NotificationService seam', () => {
  it('refuses direct instantiation (abstract seam)', () => {
    const Seam = NotificationService as unknown as new (ctx: Context) => NotificationService
    expect(() => new Seam(undefined as unknown as Context)).toThrow(/abstract notification seam/)
  })

  it('registers a concrete implementation under ctx.notifications', () => {
    const provide = vi.fn()
    const ctx = { reflect: { provide } } as unknown as Context
    const service = new ConcreteService(ctx)
    expect(service.name).toBe('notifications')
    expect(provide).toHaveBeenCalled()
  })
})
