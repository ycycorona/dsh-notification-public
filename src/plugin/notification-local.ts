/**
 * Local notification provider: assembles the system / email / telegram
 * channels behind the `ctx.notifications` seam, resolves credentials through
 * `ctx.credentials`, and tears down long polling via `ctx.effect`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { NotificationService } from './notifications.ts'
import { NotificationService as NotificationBus } from '../core/notification-service.ts'
import { NotificationSettingsSchema, type NotificationSettings } from './config.ts'
import { SystemProvider } from '../providers/system-provider.ts'
import type { SystemDispatcher } from '../providers/system-provider.ts'
import { EmailProvider } from '../providers/email-provider.ts'
import { TelegramProvider } from '../providers/telegram-provider.ts'
import { createFetchBot } from '../providers/telegram-bot.ts'
import type { TelegramBotLike } from '../providers/telegram-bot.ts'
import type { TelegramBotTransportOptions } from '../providers/telegram-bot.ts'
import type { EmailConfig } from '../core/config.ts'
import type {
  NotificationChannel,
  NotificationOutcome,
  NotificationProvider,
  NotificationRequest,
} from '../core/types.ts'

export const name = 'notification-local'
export const inject = ['credentials']
export const Config = NotificationSettingsSchema

export type CredentialResolver = (ref: CredentialRef) => Promise<string | undefined>
export type TelegramBotFactory = (
  token: string,
  apiBaseUrl: string | undefined,
  options: TelegramBotTransportOptions,
) => TelegramBotLike

/** Test seam for injecting fake credentials, bots, and dispatchers. */
export interface LocalDeps {
  readonly resolveCredential?: CredentialResolver
  readonly telegramBotFactory?: TelegramBotFactory
  readonly systemDispatcher?: SystemDispatcher
}

export class LocalNotificationService extends NotificationService {
  private readonly bus: NotificationBus
  private readonly telegram?: TelegramProvider
  private readonly resolveCredential: CredentialResolver

  constructor(ctx: Context, config: NotificationSettings, deps: LocalDeps = {}) {
    super(ctx)
    this.resolveCredential = deps.resolveCredential
      ?? ((ref) => ctx.credentials.resolve(ref).then((resolved) => resolved?.value))

    this.bus = new NotificationBus({
      policy: { minIntervalMs: 1000, aggregateWindowMs: 5000, maxPerTargetPerMinute: 60 },
    })

    this.bus.register(new SystemProvider({
      enabled: config.systemEnabled,
      dispatcher: deps.systemDispatcher,
    }))

    if (config.emailHost !== '') {
      const emailConfig: EmailConfig = {
        host: config.emailHost,
        port: config.emailPort,
        secure: config.emailSecure,
        user: config.emailUserRef !== '' ? config.emailUserRef : undefined,
        password: config.emailPasswordRef !== '' ? config.emailPasswordRef : undefined,
        from: config.emailFrom,
        to: config.emailTo,
      }
      this.bus.register(new EmailProvider({
        config: emailConfig,
        resolveCredential: (ref) => this.resolveCredential(credentialRef(ref)),
      }))
    }

    if (config.telegramBotTokenRef !== '') {
      const tokenRef = credentialRef(config.telegramBotTokenRef)
      const botPromise = this.resolveCredential(tokenRef).then((token) =>
        (deps.telegramBotFactory ?? createFetchBot)(token ?? '', config.telegramApiBaseUrl, {
          requestTimeoutMs: config.telegramRequestTimeoutMs,
          longPollTimeoutSeconds: config.telegramLongPollTimeoutSeconds,
          retryBaseMs: config.telegramRetryBaseMs,
          retryMaxMs: config.telegramRetryMaxMs,
        }),
      )
      const provider = new TelegramProvider({
        botFactory: () => botPromise,
        allowedChatIds: config.telegramAllowedChatIds,
        defaultChatId: config.telegramDefaultChatId === 0 ? undefined : config.telegramDefaultChatId,
      })
      this.telegram = provider
      this.bus.register(provider)
    }

    ctx.effect(() => () => this.dispose(), 'notification teardown')
  }

  register(provider: NotificationProvider): () => void {
    return this.bus.register(provider)
  }

  notify(request: NotificationRequest): Promise<NotificationOutcome> {
    return this.bus.notify(request)
  }

  availableChannels(): readonly NotificationChannel[] {
    return this.bus.availableChannels
  }

  /** Resolve the token and start telegram long polling (idempotent). */
  async startTelegram(): Promise<void> {
    try {
      await this.telegram?.start()
    } catch (error) {
      // A transient Telegram outage must not take down the whole harness.
      // The provider is still configured, so delivery keeps attempting (and
      // reports `ok: false` until the API recovers); only long polling is lost.
      this.ctx.logger.warn(`notification: telegram startup failed, continuing without long polling: ${String(error)}`)
    }
  }

  async dispose(): Promise<void> {
    await this.bus.dispose()
  }
}

/** Cordis entry point: register the service and start telegram if configured. */
export async function apply(ctx: Context, config: NotificationSettings): Promise<void> {
  const service = new LocalNotificationService(ctx, config)
  await service.startTelegram()
}
