import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NotificationSettingsSchema } from '../src/plugin/config.ts'
import { LocalNotificationService } from '../src/plugin/notification-local.ts'
import type { TelegramBotLike } from '../src/providers/telegram-bot.ts'

function fakeBot(): TelegramBotLike & { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> } {
  return {
    start: vi.fn(async () => {}),
    on: vi.fn(),
    apiSendMessage: vi.fn(async () => ({ message_id: 1 })),
    stop: vi.fn(async () => {}),
  }
}

function fakeCtx() {
  const cleanups: Array<() => unknown> = []
  const ctx = {
    reflect: { provide: vi.fn() },
    logger: { warn: vi.fn() },
    effect: vi.fn((fn: () => unknown) => {
      const result = fn()
      if (typeof result === 'function') cleanups.push(result as () => unknown)
      return { dispose: vi.fn() }
    }),
    credentials: { resolve: vi.fn(async () => undefined) },
  } as unknown as Context
  return { ctx, cleanups }
}

function fullConfig() {
  return NotificationSettingsSchema({
    systemEnabled: true,
    telegramBotTokenRef: 'DSH_NOTIFY_TELEGRAM_BOT_TOKEN',
    telegramAllowedChatIds: [123],
    telegramDefaultChatId: 123,
    emailHost: 'smtp.example.com',
    emailTo: ['a@b.c'],
  })
}

describe('LocalNotificationService', () => {
  it('assembles the three configured channels', () => {
    const { ctx } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: async () => 'tok',
      telegramBotFactory: () => fakeBot(),
      systemDispatcher: { available: true, send: async () => {} },
    })
    const channels = service.availableChannels()
    expect(channels).toContain('system')
    expect(channels).toContain('email')
    expect(channels).toContain('telegram')
  })

  it('resolves the telegram token and starts long polling', async () => {
    const resolve = vi.fn(async () => 'resolved-token')
    const bot = fakeBot()
    const factory = vi.fn(() => bot)
    const { ctx } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: resolve,
      telegramBotFactory: factory,
      systemDispatcher: { available: true, send: async () => {} },
    })
    await service.startTelegram()
    expect(resolve).toHaveBeenCalledWith('DSH_NOTIFY_TELEGRAM_BOT_TOKEN')
    expect(factory).toHaveBeenCalledWith('resolved-token', '', {
      requestTimeoutMs: 10_000,
      longPollTimeoutSeconds: 30,
      retryBaseMs: 1_000,
      retryMaxMs: 30_000,
    })
    expect(bot.start).toHaveBeenCalled()
  })

  it('logs a warning and continues when telegram start fails', async () => {
    const bot = fakeBot()
    bot.start.mockRejectedValue(new Error('Telegram API getMe failed: Bad Gateway'))
    const { ctx } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: async () => 'tok',
      telegramBotFactory: () => bot,
      systemDispatcher: { available: true, send: async () => {} },
    })
    await expect(service.startTelegram()).resolves.toBeUndefined()
    expect(ctx.logger.warn).toHaveBeenCalled()
  })

  it('stops telegram when the effect cleanup runs', async () => {
    const bot = fakeBot()
    const { ctx, cleanups } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: async () => 'tok',
      telegramBotFactory: () => bot,
      systemDispatcher: { available: true, send: async () => {} },
    })
    await service.startTelegram()
    expect(cleanups).toHaveLength(1)
    await cleanups[0]!()
    expect(bot.stop).toHaveBeenCalled()
  })

  it('routes urgent through the assembled bus', async () => {
    const bot = fakeBot()
    const { ctx } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: async () => 'tok',
      telegramBotFactory: () => bot,
      systemDispatcher: { available: true, send: async () => {} },
    })
    await service.startTelegram()
    const out = await service.notify({ priority: 'urgent', kind: 'custom', title: 'x', body: 'y' })
    expect([...out.routed].sort()).toEqual(['system', 'telegram'])
    expect(out.allOk).toBe(true)
  })
})
