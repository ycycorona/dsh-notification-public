import { describe, expect, it } from 'vitest'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  EMAIL_PASSWORD_REF,
  NOTIFICATIONS_SETTINGS_NAMESPACE,
  NotificationSettingsSchema,
  TELEGRAM_BOT_TOKEN_REF,
} from '../src/plugin/config.ts'

interface SchemaField {
  meta?: { role?: string }
}

function fieldRoles(schema: unknown): Record<string, SchemaField> {
  return (schema as { dict: Record<string, SchemaField> }).dict
}

describe('notification settings schema', () => {
  it('validates and defaults a partial config', () => {
    const out = NotificationSettingsSchema({ systemEnabled: false })
    expect(out.systemEnabled).toBe(false)
    expect(out.telegramBotTokenRef).toBe('')
    expect(out.telegramAllowedChatIds).toEqual([])
    expect(out.telegramRequestTimeoutMs).toBe(10_000)
    expect(out.telegramLongPollTimeoutSeconds).toBe(30)
    expect(out.telegramRetryBaseMs).toBe(1_000)
    expect(out.telegramRetryMaxMs).toBe(30_000)
    expect(out.emailPort).toBe(587)
  })

  it('rejects non-positive telegram transport settings', () => {
    expect(() => NotificationSettingsSchema({ telegramRequestTimeoutMs: 0 })).toThrow()
    expect(() => NotificationSettingsSchema({ telegramLongPollTimeoutSeconds: 0 })).toThrow()
    expect(() => NotificationSettingsSchema({ telegramRetryBaseMs: 0 })).toThrow()
    expect(() => NotificationSettingsSchema({ telegramRetryMaxMs: 0 })).toThrow()
  })

  it('marks credential references with role("credential-ref")', () => {
    const dict = fieldRoles(NotificationSettingsSchema)
    expect(dict['telegramBotTokenRef']?.meta?.role).toBe('credential-ref')
    expect(dict['emailPasswordRef']?.meta?.role).toBe('credential-ref')
    expect(dict['emailUserRef']?.meta?.role).toBe('credential-ref')
  })

  it('marks literal secrets with role("secret") so describe/redaction omits the value', () => {
    const schema = z.object({ token: z.string().role('secret'), host: z.string() })
    expect(fieldRoles(schema)['token']?.meta?.role).toBe('secret')
  })

  it('credentialRef accepts POSIX names and rejects invalid ones', () => {
    expect(credentialRef('DSH_NOTIFY_TELEGRAM_BOT_TOKEN')).toBe('DSH_NOTIFY_TELEGRAM_BOT_TOKEN')
    expect(() => credentialRef('not a valid name!')).toThrow(TypeError)
    expect(TELEGRAM_BOT_TOKEN_REF).toBe('DSH_NOTIFY_TELEGRAM_BOT_TOKEN')
    expect(EMAIL_PASSWORD_REF).toBe('DSH_NOTIFY_EMAIL_PASSWORD')
    expect(NOTIFICATIONS_SETTINGS_NAMESPACE).toBe('notifications')
  })
})
