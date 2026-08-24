/**
 * Notification capability seam — core vocabulary.
 *
 * This mirrors the design in notification-plugin-research.md: a Service
 * Definition (`NotificationService`), swappable Providers (system / email /
 * telegram), and trigger-source Consumers that emit `NotificationRequest`s.
 * The seam is channel-neutral; a Provider implements exactly one delivery
 * channel and never knows which trigger produced the request.
 */

/** Delivery priority — drives channel routing and aggregation policy. */
export type NotificationPriority = 'urgent' | 'normal' | 'low'

/**
 * What kind of event produced the request. Consumers (trigger adapters) own
 * the `kind` values; routing rules can target channels per kind.
 */
export type NotificationKind =
  | 'job-done'
  | 'job-failed'
  | 'schedule-reminder'
  | 'approval-request'
  | 'user-question'
  | 'turn-done'
  | 'turn-failed'
  | 'subagent-finished'
  | 'system-error'
  | 'custom'

/** The delivery channels the seam knows about. */
export type NotificationChannel = 'system' | 'email' | 'telegram'

/** A single interactive action a Telegram inline keyboard (or other channel) renders. */
export interface NotificationAction {
  /** Stable id the provider echoes back on activation (e.g. an approval grant). */
  readonly id: string
  /** Button label shown to the user. */
  readonly label: string
  /** One of a fixed vocabulary; providers may render differently by style. */
  readonly style?: 'primary' | 'danger' | 'default'
}

/** The user-visible envelope a Consumer asks the seam to deliver. */
export interface NotificationRequest {
  /** Urgency class; defaults to 'normal'. */
  readonly priority?: NotificationPriority
  /** What produced the request — routing rules key on this. */
  readonly kind: NotificationKind
  /** One-line subject / title (required by every channel). */
  readonly title: string
  /** Full body text. Providers may truncate to their channel limit. */
  readonly body: string
  /**
   * Explicit recipients. Absent means "default target(s) from config".
   * `chatId` is a Telegram chat id; `email` is a mail address; `system` is
   * the local machine and ignores targets.
   */
  readonly target?: Partial<Record<NotificationChannel, string>>
  /** Optional interactive actions (approval, question answers, …). */
  readonly actions?: readonly NotificationAction[]
  /**
   * Coalescing key: requests sharing a key within the aggregation window are
   * merged into one delivery instead of one per request. Absent disables
   * aggregation for this request.
   */
  readonly aggregateKey?: string
  /** Optional semantic tag so consumers can correlate a later action callback. */
  readonly correlationId?: string
}

/** Per-channel delivery result. */
export interface NotificationResult {
  readonly channel: NotificationChannel
  readonly ok: boolean
  /** Stable message id when the channel provides one (telegram message id). */
  readonly messageId?: string
  readonly error?: string
}

/** A delivery attempt across all routed channels. */
export interface NotificationOutcome {
  readonly request: NotificationRequest
  readonly results: readonly NotificationResult[]
  /** true when every routed channel delivered, false when any failed. */
  readonly allOk: boolean
  /** Channels this request was routed to. */
  readonly routed: readonly NotificationChannel[]
}

/** A single deliverable unit after aggregation (one per channel). */
export interface PreparedDelivery {
  readonly channel: NotificationChannel
  readonly title: string
  readonly body: string
  readonly actions?: readonly NotificationAction[]
  readonly target?: string
  readonly correlationId?: string
}

/** What a provider implements. One instance per channel. */
export interface NotificationProvider {
  readonly channel: NotificationChannel
  /** Whether routing should attempt delivery; each provider defines readiness. */
  readonly available: boolean
  /** Deliver one prepared unit. Must reject on failure; must not throw sync. */
  deliver(delivery: PreparedDelivery): Promise<NotificationResult>
  /** Provider-specific cleanup on service shutdown. */
  dispose?(): Promise<void> | void
}

/** Configuration for the routing/aggregation policy (deployment-varying, per research §5.2.6). */
export interface NotificationPolicyConfig {
  /** Minimum interval between two deliveries to the same target in ms. */
  readonly minIntervalMs?: number
  /** Aggregation window in ms for requests sharing an aggregateKey. */
  readonly aggregateWindowMs?: number
  /** Hard cap of deliveries per target per minute (Telegram's ~1/s respected). */
  readonly maxPerTargetPerMinute?: number
}

export const NOTIFICATION_PRIORITY_ORDER: readonly NotificationPriority[] = [
  'urgent',
  'normal',
  'low',
]
