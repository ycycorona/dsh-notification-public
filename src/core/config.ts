/**
 * Configuration model — deployment-varying choices, aligned with the harness
 * `credentials`/`settings` seams. MVP reads from environment / .env; the
 * research §5.2.7 maps these onto `ctx.credentials` references and a
 * `settings` namespace when integrated into the harness.
 */
import type { NotificationChannel } from './types.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export interface TelegramConfig {
  /** Bot token from BotFather. */
  readonly botToken: string
  /** Comma-separated allowed chat ids — security fence (research §5.2.7). */
  readonly allowedChatIds: readonly number[]
  /** Default target chat when a request carries none. */
  readonly defaultChatId?: number
  /** Override Bot API base URL (self-hosted telegram-bot-api). */
  readonly apiBaseUrl?: string
  /** Client-side timeout for short Bot API requests. */
  readonly requestTimeoutMs: number
  /** Telegram server-side `getUpdates` timeout. */
  readonly longPollTimeoutSeconds: number
  /** Reconnect backoff base. */
  readonly retryBaseMs: number
  /** Reconnect backoff cap. */
  readonly retryMaxMs: number
}

export interface EmailConfig {
  readonly host: string
  readonly port: number
  /** true for TLS (465), false for STARTTLS upgrade on 587/25. */
  readonly secure: boolean
  readonly user?: string
  /** SMTP password / app password — a credential reference in harness terms. */
  readonly password?: string
  readonly from: string
  /** Comma-separated default recipients. */
  readonly to: readonly string[]
}

export interface SystemConfig {
  /** Whether the local desktop channel is enabled (default true). */
  readonly enabled: boolean
}

export interface NotificationConfig {
  readonly telegram?: TelegramConfig
  readonly email?: EmailConfig
  readonly system: SystemConfig
  /** Priority→channels routing override, e.g. "normal=telegram,email". */
  readonly routingOverride?: string
}

const TRUE = new Set(['1', 'true', 'yes', 'on'])
function truthy(value: string | undefined): boolean {
  return value !== undefined && TRUE.has(value.toLowerCase())
}

/** Minimal .env parser (no dependency; supports export-less KEY=VALUE lines). */
export function loadEnvFile(path = '.env'): Record<string, string> {
  const out: Record<string, string> = {}
  let text: string | undefined
  try {
    text = readFileSync(resolve(path), 'utf8')
  } catch {
    return out
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

function envOr(env: Record<string, string>, processEnv: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = processEnv[key]
  if (v !== undefined && v !== '') return v
  const w = env[key]
  if (w !== undefined && w !== '') return w
  return undefined
}

function parseChatIds(value: string | undefined): readonly number[] {
  if (value === undefined) return []
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map((s) => {
      const n = Number(s)
      if (!Number.isSafeInteger(n)) throw new Error(`invalid chat id in list: "${s}"`)
      return n
    })
}

/** Build config from process env + optional .env file. Never throws on missing secrets. */
export function loadConfig(
  envFile = '.env',
  processEnv: NodeJS.ProcessEnv = process.env,
): NotificationConfig {
  const env = loadEnvFile(envFile)
  const get = (key: string): string | undefined => envOr(env, processEnv, key)

  const system: SystemConfig = {
    enabled: truthy(get('DSH_NOTIFY_SYSTEM_ENABLED') ?? 'true'),
  }

  const botToken = get('DSH_NOTIFY_TELEGRAM_BOT_TOKEN')
  const telegram: TelegramConfig | undefined = botToken === undefined
    ? undefined
    : {
        botToken,
        allowedChatIds: parseChatIds(get('DSH_NOTIFY_TELEGRAM_ALLOWED_CHAT_IDS')),
        defaultChatId: (() => {
          const v = get('DSH_NOTIFY_TELEGRAM_DEFAULT_CHAT_ID')
          if (v === undefined) return undefined
          const n = Number(v)
          if (!Number.isSafeInteger(n)) throw new Error(`invalid default chat id: "${v}"`)
          return n
        })(),
        apiBaseUrl: get('DSH_NOTIFY_TELEGRAM_API_BASE_URL'),
        requestTimeoutMs: parsePositiveInteger(
          get('DSH_NOTIFY_TELEGRAM_REQUEST_TIMEOUT_MS') ?? '10000',
          'DSH_NOTIFY_TELEGRAM_REQUEST_TIMEOUT_MS',
        ),
        longPollTimeoutSeconds: parsePositiveInteger(
          get('DSH_NOTIFY_TELEGRAM_LONG_POLL_TIMEOUT_SECONDS') ?? '30',
          'DSH_NOTIFY_TELEGRAM_LONG_POLL_TIMEOUT_SECONDS',
        ),
        retryBaseMs: parsePositiveInteger(
          get('DSH_NOTIFY_TELEGRAM_RETRY_BASE_MS') ?? '1000',
          'DSH_NOTIFY_TELEGRAM_RETRY_BASE_MS',
        ),
        retryMaxMs: parsePositiveInteger(
          get('DSH_NOTIFY_TELEGRAM_RETRY_MAX_MS') ?? '30000',
          'DSH_NOTIFY_TELEGRAM_RETRY_MAX_MS',
        ),
      }

  const smtpHost = get('DSH_NOTIFY_EMAIL_HOST')
  const email: EmailConfig | undefined = smtpHost === undefined
    ? undefined
    : {
        host: smtpHost,
        port: Number(get('DSH_NOTIFY_EMAIL_PORT') ?? '587'),
        secure: truthy(get('DSH_NOTIFY_EMAIL_SECURE') ?? 'false'),
        user: get('DSH_NOTIFY_EMAIL_USER'),
        password: get('DSH_NOTIFY_EMAIL_PASSWORD'),
        from: get('DSH_NOTIFY_EMAIL_FROM') ?? 'dsh-notification@localhost',
        to: (get('DSH_NOTIFY_EMAIL_TO') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== ''),
      }

  return {
    telegram,
    email,
    system,
    routingOverride: get('DSH_NOTIFY_ROUTING'),
  }
}

function parsePositiveInteger(value: string, key: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`invalid positive integer for ${key}: "${value}"`)
  }
  return parsed
}

/** Parse a "urgent=telegram,system;normal=telegram;low=email" override string. */
export function parseRoutingOverride(
  override: string | undefined,
): Record<string, readonly NotificationChannel[]> | undefined {
  if (override === undefined || override.trim() === '') return undefined
  const out: Record<string, readonly NotificationChannel[]> = {}
  for (const pair of override.split(';')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const priority = pair.slice(0, eq).trim()
    const channels = pair
      .slice(eq + 1)
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is NotificationChannel => s === 'system' || s === 'email' || s === 'telegram')
    if (channels.length > 0) out[priority] = channels
  }
  return out
}
