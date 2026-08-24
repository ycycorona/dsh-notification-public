import { describe, expect, it } from 'vitest'
import { loadConfig, loadEnvFile, parseRoutingOverride } from '../src/core/config.ts'

describe('loadEnvFile', () => {
  it('parses KEY=VALUE lines, comments, and quoted values', () => {
    const env = loadEnvFile('.env.example') // file exists; real parse sanity
    expect(env['DSH_NOTIFY_SYSTEM_ENABLED']).toBe('true')
  })
})

describe('loadConfig', () => {
  it('defaults system to enabled when nothing is set', () => {
    const config = loadConfig('.env.nonexistent', {})
    expect(config.system.enabled).toBe(true)
    expect(config.telegram).toBeUndefined()
    expect(config.email).toBeUndefined()
  })

  it('disables system on explicit false', () => {
    const config = loadConfig('.env.nonexistent', {
      DSH_NOTIFY_SYSTEM_ENABLED: 'false',
    })
    expect(config.system.enabled).toBe(false)
  })

  it('parses telegram token, allowed chat ids, and default chat', () => {
    const config = loadConfig('.env.nonexistent', {
      DSH_NOTIFY_TELEGRAM_BOT_TOKEN: '123:abc',
      DSH_NOTIFY_TELEGRAM_ALLOWED_CHAT_IDS: '111,222',
      DSH_NOTIFY_TELEGRAM_DEFAULT_CHAT_ID: '111',
    })
    expect(config.telegram?.botToken).toBe('123:abc')
    expect(config.telegram?.allowedChatIds).toEqual([111, 222])
    expect(config.telegram?.defaultChatId).toBe(111)
    expect(config.telegram?.requestTimeoutMs).toBe(10_000)
    expect(config.telegram?.longPollTimeoutSeconds).toBe(30)
    expect(config.telegram?.retryBaseMs).toBe(1_000)
    expect(config.telegram?.retryMaxMs).toBe(30_000)
  })

  it('parses telegram transport overrides', () => {
    const config = loadConfig('.env.nonexistent', {
      DSH_NOTIFY_TELEGRAM_BOT_TOKEN: '123:abc',
      DSH_NOTIFY_TELEGRAM_REQUEST_TIMEOUT_MS: '9000',
      DSH_NOTIFY_TELEGRAM_LONG_POLL_TIMEOUT_SECONDS: '20',
      DSH_NOTIFY_TELEGRAM_RETRY_BASE_MS: '500',
      DSH_NOTIFY_TELEGRAM_RETRY_MAX_MS: '5000',
    })
    expect(config.telegram).toMatchObject({
      requestTimeoutMs: 9000,
      longPollTimeoutSeconds: 20,
      retryBaseMs: 500,
      retryMaxMs: 5000,
    })
  })

  it('rejects an invalid telegram transport integer', () => {
    expect(() => loadConfig('.env.nonexistent', {
      DSH_NOTIFY_TELEGRAM_BOT_TOKEN: '123:abc',
      DSH_NOTIFY_TELEGRAM_REQUEST_TIMEOUT_MS: '0',
    })).toThrow(/REQUEST_TIMEOUT_MS/)
  })

  it('leaves telegram undefined when no token', () => {
    const config = loadConfig('.env.nonexistent', {})
    expect(config.telegram).toBeUndefined()
  })
})

describe('parseRoutingOverride', () => {
  it('parses a priority→channels override', () => {
    const routing = parseRoutingOverride('urgent=telegram,system;normal=telegram;low=email')
    expect(routing?.['urgent']).toEqual(['telegram', 'system'])
    expect(routing?.['normal']).toEqual(['telegram'])
    expect(routing?.['low']).toEqual(['email'])
  })

  it('returns undefined for empty/absent input', () => {
    expect(parseRoutingOverride(undefined)).toBeUndefined()
    expect(parseRoutingOverride('')).toBeUndefined()
  })

  it('drops invalid channel names', () => {
    const routing = parseRoutingOverride('urgent=telegram,bogus')
    expect(routing?.['urgent']).toEqual(['telegram'])
  })
})
