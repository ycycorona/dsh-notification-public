/**
 * Notification settings schema + credential references.
 *
 * Replaces the MVP `.env` direct-read: the schema carries credential
 * *references* (`role('credential-ref')`) rather than literal secrets, and
 * the local provider resolves them through `ctx.credentials` per operation.
 */
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

/** Settings namespace this plugin's local provider registers. */
export const NOTIFICATIONS_SETTINGS_NAMESPACE = 'notifications'

/** Credential references the local provider resolves at each send. */
export const TELEGRAM_BOT_TOKEN_REF: CredentialRef = credentialRef('DSH_NOTIFY_TELEGRAM_BOT_TOKEN')
export const EMAIL_USER_REF: CredentialRef = credentialRef('DSH_NOTIFY_EMAIL_USER')
export const EMAIL_PASSWORD_REF: CredentialRef = credentialRef('DSH_NOTIFY_EMAIL_PASSWORD')

/** Normalized settings the local provider consumes (flat; sections may be nested later). */
export interface NotificationSettings {
  readonly systemEnabled: boolean
  readonly telegramBotTokenRef: string
  readonly telegramAllowedChatIds: readonly number[]
  readonly telegramDefaultChatId: number
  readonly telegramApiBaseUrl: string
  readonly telegramRequestTimeoutMs: number
  readonly telegramLongPollTimeoutSeconds: number
  readonly telegramRetryBaseMs: number
  readonly telegramRetryMaxMs: number
  readonly emailHost: string
  readonly emailPort: number
  readonly emailSecure: boolean
  readonly emailUserRef: string
  readonly emailPasswordRef: string
  readonly emailFrom: string
  readonly emailTo: readonly string[]
}

/**
 * Settings schema. Secret-bearing fields store references, never values;
 * `role('credential-ref')` tells the settings surface these are reference
 * names, and `credentialRef()` enforces the POSIX-identifier grammar.
 */
export const NotificationSettingsSchema = z.object({
  systemEnabled: z.boolean().default(true),
  telegramBotTokenRef: z.string().role('credential-ref').default(''),
  telegramAllowedChatIds: z.array(z.number()).default([]),
  telegramDefaultChatId: z.number().default(0),
  telegramApiBaseUrl: z.string().default(''),
  telegramRequestTimeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(10_000),
  telegramLongPollTimeoutSeconds: z.number().step(1).min(1).max(2_147_473).default(30),
  telegramRetryBaseMs: z.number().step(1).min(1).max(2_147_483_647).default(1_000),
  telegramRetryMaxMs: z.number().step(1).min(1).max(2_147_483_647).default(30_000),
  emailHost: z.string().default(''),
  emailPort: z.number().default(587),
  emailSecure: z.boolean().default(false),
  emailUserRef: z.string().role('credential-ref').default(''),
  emailPasswordRef: z.string().role('credential-ref').default(''),
  emailFrom: z.string().default(''),
  emailTo: z.array(z.string()).default([]),
})
