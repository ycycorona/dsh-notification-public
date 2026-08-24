import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NotificationSettingsSchema } from '../src/plugin/config.ts'
import { LocalNotificationService } from '../src/plugin/notification-local.ts'
import { TelegramRequestError } from '../src/providers/telegram-bot.ts'
import type { TelegramBotLike, TelegramBotStartOptions } from '../src/providers/telegram-bot.ts'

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
    logger: { warn: vi.fn(), info: vi.fn() },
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

  it('logs one retry warning and one recovery message per state transition', async () => {
    const bot = fakeBot()
    const retryable = new TelegramRequestError(
      'Telegram API getUpdates api HTTP 502 code 502: Bad Gateway',
      'getUpdates',
      'api',
      true,
      502,
      502,
    )
    bot.start.mockImplementation(async (options?: TelegramBotStartOptions) => {
      options?.onConnectionStateChange?.('retrying', retryable)
      options?.onConnectionStateChange?.('retrying', retryable)
      options?.onConnectionStateChange?.('polling')
    })
    const { ctx } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: async () => 'tok',
      telegramBotFactory: () => bot,
      systemDispatcher: { available: true, send: async () => {} },
    })

    await service.startTelegram()

    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    expect(ctx.logger.info).toHaveBeenCalledWith('notification: telegram long polling recovered')
  })

  it('does not create a bot when the configured credential is missing', async () => {
    const factory = vi.fn(() => fakeBot())
    const { ctx } = fakeCtx()
    const service = new LocalNotificationService(ctx, fullConfig(), {
      resolveCredential: async () => undefined,
      telegramBotFactory: factory,
      systemDispatcher: { available: true, send: async () => {} },
    })

    await expect(service.startTelegram()).resolves.toBeUndefined()

    expect(factory).not.toHaveBeenCalled()
    expect(service.availableChannels()).toContain('telegram')
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('credential could not be resolved'))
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
