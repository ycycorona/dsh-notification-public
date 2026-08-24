/**
 * Notification app — composition root for the MVP.
 *
 * Builds the NotificationService, mounts whichever providers are configured
 * (system always; email/telegram only when configured), and exposes a typed
 * `notify()` entry plus `stop()` for graceful shutdown. This is the surface
 * harness trigger-source adapters (jobs/schedule/approval) will feed.
 */
import type { NotificationConfig } from './core/config.ts'
import { parseRoutingOverride } from './core/config.ts'
import { NotificationService } from './core/notification-service.ts'
import type {
  NotificationOutcome,
  NotificationRequest,
  NotificationProvider,
} from './core/types.ts'
import { SystemProvider } from './providers/system-provider.ts'
import { EmailProvider } from './providers/email-provider.ts'
import { TelegramProvider, createFetchBot } from './providers/telegram-provider.ts'

export interface NotificationApp {
  readonly service: NotificationService
  readonly telegram?: TelegramProvider
  readonly notify: (request: NotificationRequest) => Promise<NotificationOutcome>
  readonly stop: () => Promise<void>
}

export async function createNotificationApp(config: NotificationConfig): Promise<NotificationApp> {
  const service = new NotificationService({
    policy: {
      minIntervalMs: 1000,
      aggregateWindowMs: 5000,
      maxPerTargetPerMinute: 60,
    },
    routing: parseRoutingOverride(config.routingOverride),
  })

  // System channel always mounts; disabled config makes it unavailable.
  service.register(new SystemProvider({ enabled: config.system.enabled }))

  let telegram: TelegramProvider | undefined
  if (config.telegram !== undefined) {
    const bot = createFetchBot(config.telegram.botToken, config.telegram.apiBaseUrl, {
      requestTimeoutMs: config.telegram.requestTimeoutMs,
      longPollTimeoutSeconds: config.telegram.longPollTimeoutSeconds,
      retryBaseMs: config.telegram.retryBaseMs,
      retryMaxMs: config.telegram.retryMaxMs,
    })
    telegram = new TelegramProvider({
      bot,
      allowedChatIds: config.telegram.allowedChatIds,
      defaultChatId: config.telegram.defaultChatId,
    })
    service.register(telegram)
  }

  if (config.email !== undefined) {
    service.register(new EmailProvider({ config: config.email }))
  }

  return {
    service,
    telegram,
    notify: (request) => service.notify(request),
    async stop() {
      await telegram?.stop()
      await service.dispose()
    },
  }
}

/** Convenience for trigger adapters: register extra providers at runtime. */
export function mountProvider(app: NotificationApp, provider: NotificationProvider): () => void {
  return app.service.register(provider)
}
