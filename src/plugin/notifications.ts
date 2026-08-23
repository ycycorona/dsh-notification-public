/**
 * Notification Service Definition (`ctx.notifications`).
 *
 * Channel-neutral seam: trigger-source Consumers emit `NotificationRequest`s,
 * and a swappable Provider registers one delivery channel each (system /
 * email / telegram). This package is the abstract seam — load an
 * implementation (such as the local provider) instead of this module.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type {
  NotificationChannel,
  NotificationOutcome,
  NotificationProvider,
  NotificationRequest,
} from '../core/types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    notifications: NotificationService
  }
}

/**
 * Abstract notification registry. Subclass, implement the abstract methods,
 * and load the subclass as a plugin — it registers as `ctx.notifications`
 * (one implementation per context; loading a second throws).
 */
export abstract class NotificationService extends Service {
  constructor(ctx: Context) {
    // `abstract` erases at runtime, so a composition row naming this module
    // would register a service with no method implementations and fail far
    // from the misconfiguration. Fail loud at load instead.
    if (new.target === NotificationService) {
      throw new Error(
        '@deepseek-ai/dsh-notification is the abstract notification seam; load an implementation such as the local notification provider instead',
      )
    }
    super(ctx, 'notifications')
  }

  /** Register a provider; returns a disposer that unregisters it. */
  abstract register(provider: NotificationProvider): () => void

  /** Route and deliver one request. Never throws; failures become `ok: false` results. */
  abstract notify(request: NotificationRequest): Promise<NotificationOutcome>

  /** Channels with a registered, currently-available provider. */
  abstract availableChannels(): readonly NotificationChannel[]
}

export type {
  NotificationChannel,
  NotificationKind,
  NotificationOutcome,
  NotificationPriority,
  NotificationProvider,
  NotificationRequest,
} from '../core/types.ts'
