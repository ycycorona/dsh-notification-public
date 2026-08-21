/**
 * NotificationService — the seam's Service Definition implementation.
 *
 * Responsibilities (research §5.2):
 * - provider registration (one per channel, effects-owned)
 * - priority-aware channel routing (urgent → telegram+system, low → email, …)
 * - aggregation (coalesce same-key requests in a window), throttling
 *   (min interval per target), and de-duplication (identical deliveries)
 * - failure isolation: provider errors never throw into the caller; the
 *   caller is never awaited for more than the delivery latency
 *
 * The service knows nothing about the harness agent-loop; it is a plain
 * channel-neutral bus that trigger-source consumers feed.
 */
import type {
  NotificationChannel,
  NotificationKind,
  NotificationOutcome,
  NotificationPolicyConfig,
  NotificationPriority,
  NotificationProvider,
  NotificationRequest,
  NotificationResult,
  PreparedDelivery,
} from './types.ts'

/** Default routing table — the research §4.4 recommended mapping. */
const DEFAULT_ROUTING: Record<NotificationPriority, readonly NotificationChannel[]> = {
  urgent: ['telegram', 'system'],
  normal: ['telegram'],
  low: ['email'],
}

export interface NotificationServiceOptions {
  /** Deployment config. */
  readonly policy?: NotificationPolicyConfig
  /** Override the priority→channels table. */
  readonly routing?: Record<NotificationPriority, readonly NotificationChannel[]>
  /** Clock for testing throttle/aggregation windows. */
  readonly now?: () => number
}

interface AggregationBucket {
  readonly key: string
  readonly expiresAt: number
  readonly request: NotificationRequest
  /** Running merged body (aggregation cannot mutate the readonly request). */
  body: string
  count: number
}

interface TargetRecord {
  lastDeliveryAt: number
  /** Rolling minute counter for maxPerTargetPerMinute. */
  minuteBucket: number
  minuteCount: number
}

export class NotificationService {
  private readonly providers = new Map<NotificationChannel, NotificationProvider>()
  private readonly routing: Record<NotificationPriority, readonly NotificationChannel[]>
  private readonly policy: Required<NotificationPolicyConfig>
  private readonly now: () => number
  private readonly aggregation = new Map<string, AggregationBucket>()
  private readonly targets = new Map<string, TargetRecord>()
  /** Dedupe keys with their expiry; entries age out with the aggregate window. */
  private readonly seenDeliveries = new Map<string, number>()

  constructor(options: NotificationServiceOptions = {}) {
    this.routing = options.routing ?? DEFAULT_ROUTING
    this.policy = {
      minIntervalMs: options.policy?.minIntervalMs ?? 1000,
      aggregateWindowMs: options.policy?.aggregateWindowMs ?? 5000,
      maxPerTargetPerMinute: options.policy?.maxPerTargetPerMinute ?? 60,
    }
    this.now = options.now ?? Date.now
  }

  /** Register a provider; replaces any existing provider on the same channel. */
  register(provider: NotificationProvider): () => void {
    this.providers.set(provider.channel, provider)
    return () => {
      if (this.providers.get(provider.channel) === provider) {
        this.providers.delete(provider.channel)
      }
    }
  }

  getProvider(channel: NotificationChannel): NotificationProvider | undefined {
    return this.providers.get(channel)
  }

  get availableChannels(): readonly NotificationChannel[] {
    return [...this.providers.keys()].filter((c) => this.providers.get(c)?.available)
  }

  /**
   * Route and deliver one request. Never throws: provider failures surface as
   * `ok: false` results. Aggregation happens here (requests with the same
   * aggregateKey in the window are merged into the first request's delivery).
   */
  async notify(request: NotificationRequest): Promise<NotificationOutcome> {
    const priority = request.priority ?? 'normal'
    const channels = this.routing[priority] ?? DEFAULT_ROUTING[priority]

    // Aggregation: same key within the window coalesces into the bucket's
    // original request; the merged body is summarized. The bucket's own body
    // field carries the merge because the request is immutable.
    if (request.aggregateKey !== undefined) {
      const bucket = this.aggregation.get(request.aggregateKey)
      if (bucket !== undefined && this.now() < bucket.expiresAt) {
        bucket.count += 1
        bucket.body = summarize(bucket.request.body, bucket.count)
        return {
          request: { ...bucket.request, body: bucket.body },
          results: [],
          allOk: true,
          routed: [],
        }
      }
      this.aggregation.set(request.aggregateKey, {
        key: request.aggregateKey,
        expiresAt: this.now() + this.policy.aggregateWindowMs,
        request,
        body: request.body,
        count: 1,
      })
    }

    const deliveries = channels
      .filter((c) => this.providers.get(c)?.available)
      .map((c) => this.prepare(request, c))
      .filter((d): d is PreparedDelivery => d !== undefined)

    // De-duplication: the same logical event fanning out more than once is a
    // no-op. The key includes the request's aggregateKey/correlationId so two
    // distinct events with identical payloads are NOT collapsed — dedupe
    // guards against re-delivery of the same event, never against the same text.
    const unique = deliveries.filter((d) => {
      const key = dedupeKey(request, d.channel)
      const t = this.now()
      const expiresAt = this.seenDeliveries.get(key)
      if (expiresAt !== undefined && t < expiresAt) return false
      this.seenDeliveries.set(key, t + this.policy.aggregateWindowMs)
      return true
    })

    const results: NotificationResult[] = []
    for (const delivery of unique) {
      if (!this.allowByThrottle(delivery)) {
        results.push({ channel: delivery.channel, ok: false, error: 'throttled' })
        continue
      }
      try {
        const result = await this.providers.get(delivery.channel)!.deliver(delivery)
        results.push(result)
      } catch (error) {
        // Failure isolation: a provider crash never rejects the caller.
        results.push({
          channel: delivery.channel,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      request,
      results,
      allOk: results.every((r) => r.ok),
      routed: unique.map((d) => d.channel),
    }
  }

  /** Serialize a raw request to one channel's deliverable (pure, overridable). */
  protected prepare(request: NotificationRequest, channel: NotificationChannel): PreparedDelivery | undefined {
    const provider = this.providers.get(channel)
    if (provider === undefined || !provider.available) return undefined
    const target = request.target?.[channel]
    return {
      channel,
      title: request.title,
      body: request.body,
      actions: request.actions,
      target,
      correlationId: request.correlationId,
    }
  }

  /** Throttle by min-interval and per-minute cap, keyed by channel+target. */
  private allowByThrottle(delivery: PreparedDelivery): boolean {
    const target = `${delivery.channel}:${delivery.target ?? 'default'}`
    const t = this.now()
    // -Infinity marks "never sent" so the very first delivery at t=0 (and on
    // any synthetic clock) is not misread as within the min interval.
    const record = this.targets.get(target) ?? { lastDeliveryAt: Number.NEGATIVE_INFINITY, minuteBucket: -1, minuteCount: 0 }
    const minuteBucket = Math.floor(t / 60_000)
    if (record.minuteBucket !== minuteBucket) {
      record.minuteBucket = minuteBucket
      record.minuteCount = 0
    }
    if (t - record.lastDeliveryAt < this.policy.minIntervalMs) return false
    if (record.minuteCount >= this.policy.maxPerTargetPerMinute) return false
    record.lastDeliveryAt = t
    record.minuteCount += 1
    this.targets.set(target, record)
    return true
  }

  /** Drop aggregation and throttle state; provider disposers still run on dispose(). */
  async dispose(): Promise<void> {
    this.aggregation.clear()
    this.targets.clear()
    this.seenDeliveries.clear()
    for (const provider of this.providers.values()) {
      try {
        await provider.dispose?.()
      } catch {
        // dispose failures are logged by the caller, never thrown here
      }
    }
    this.providers.clear()
  }
}

function summarize(body: string, count: number): string {
  return count > 1 ? `${body}\n(+${count - 1} more aggregated)` : body
}

function dedupeKey(request: NotificationRequest, channel: NotificationChannel): string {
  const semantic = request.aggregateKey ?? request.correlationId ?? `${request.kind}|${request.title}|${request.body}`
  return `${channel}|${semantic}`
}

/** Convenience: a channel that has no provider resolves to a typed failure. */
export function unavailable(channel: NotificationChannel, error: string): NotificationResult {
  return { channel, ok: false, error }
}

/** Reserved for future harness wiring: the kind of event a trigger maps to. */
export type { NotificationKind, NotificationPriority }
