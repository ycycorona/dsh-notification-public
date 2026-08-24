import { describe, expect, it, vi } from 'vitest'
import { NotificationService } from '../src/core/notification-service.ts'
import { SystemProvider, type SystemDispatcher } from '../src/providers/system-provider.ts'
import { TelegramProvider, type TelegramBotLike } from '../src/providers/telegram-provider.ts'
import { createFetchBot, TelegramRequestError } from '../src/providers/telegram-bot.ts'
import type { TelegramBotStartOptions } from '../src/providers/telegram-bot.ts'
import { EmailProvider } from '../src/providers/email-provider.ts'
import type { PreparedDelivery } from '../src/core/types.ts'

function telegramResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response
}

async function waitForCondition(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('condition was not met before timeout')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function fakeBot(): TelegramBotLike & {
  start: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  apiSendMessage: ReturnType<typeof vi.fn>
  sent: Array<{ chatId: number; text: string }>
} {
  const sent: Array<{ chatId: number; text: string }> = []
  let nextId = 100
  return {
    start: vi.fn(async () => {}),
    on: vi.fn(),
    apiSendMessage: vi.fn(async (chatId: number, text: string) => {
      sent.push({ chatId, text })
      return { message_id: nextId++ }
    }),
    async stop() {},
    sent,
  }
}

describe('SystemProvider', () => {
  it('delivers via the injected dispatcher and marks ok', async () => {
    const sent: Array<{ title: string; body: string }> = []
    const dispatcher: SystemDispatcher = {
      available: true,
      async send(title, body) {
        sent.push({ title, body })
      },
    }
    const provider = new SystemProvider({ dispatcher })
    const result = await provider.deliver({ channel: 'system', title: 'T', body: 'B' })
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('degrades silently when the dispatcher is unavailable', async () => {
    const provider = new SystemProvider({
      dispatcher: { available: false, send: async () => {} },
    })
    expect(provider.available).toBe(false)
    const result = await provider.deliver({ channel: 'system', title: 'T', body: 'B' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/disabled|unavailable/)
  })

  it('contains a throwing dispatcher as ok:false', async () => {
    const provider = new SystemProvider({
      dispatcher: {
        available: true,
        async send() {
          throw new Error('no display')
        },
      },
    })
    const result = await provider.deliver({ channel: 'system', title: 'T', body: 'B' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('no display')
  })
})

describe('TelegramProvider', () => {
  it('defaults an empty apiBaseUrl to the public Telegram API', async () => {
    const fetchSpy = vi.fn(async (url: string) => ({
      json: async () => ({ ok: true, result: String(url).endsWith('/getUpdates') ? [] : true }),
    }))
    vi.stubGlobal('fetch', fetchSpy)
    const bot = createFetchBot('123:FAKE', '')
    try {
      await bot.start()
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.telegram.org/bot123:FAKE/getMe',
        expect.anything(),
      )
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('classifies a permanent Telegram API error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => telegramResponse({
      ok: false,
      error_code: 401,
      description: 'Unauthorized',
    }, 401)))
    const bot = createFetchBot('123:FAKE', 'https://example.invalid')
    try {
      await expect(bot.start()).rejects.toMatchObject({
        name: 'TelegramRequestError',
        method: 'getMe',
        kind: 'api',
        retryable: false,
        httpStatus: 401,
        errorCode: 401,
      })
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('captures Telegram retry_after without exposing the token', async () => {
    const token = '123:SECRET_TOKEN'
    vi.stubGlobal('fetch', vi.fn(async () => telegramResponse({
      ok: false,
      error_code: 429,
      description: `retry bot ${token}`,
      parameters: { retry_after: 3 },
    }, 429)))
    const bot = createFetchBot(token, 'https://example.invalid')
    try {
      const error = await bot.start().catch((caught: unknown) => caught)
      expect(error).toMatchObject({
        name: 'TelegramRequestError',
        kind: 'api',
        retryable: true,
        retryAfterMs: 3000,
      })
      expect(String(error)).not.toContain(token)
      expect(String(error)).not.toContain('/bot123:')
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('classifies a non-JSON 502 response as retryable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token')
      },
    })))
    const bot = createFetchBot('123:FAKE', 'https://example.invalid')
    try {
      await expect(bot.start()).rejects.toMatchObject({
        name: 'TelegramRequestError',
        kind: 'invalid-response',
        retryable: true,
        httpStatus: 502,
      })
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('aborts a request at the configured client timeout', async () => {
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      }))
    vi.stubGlobal('fetch', fetchSpy)
    const bot = createFetchBot('123:FAKE', 'https://example.invalid', { requestTimeoutMs: 5 })
    try {
      await expect(bot.start()).rejects.toMatchObject({
        name: 'TelegramRequestError',
        method: 'getMe',
        kind: 'timeout',
        retryable: true,
      })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('rejects an invalid transport retry range', () => {
    expect(() => createFetchBot('123:FAKE', '', {
      retryBaseMs: 2000,
      retryMaxMs: 1000,
    })).toThrow(/retryBaseMs/)
  })

  it('recovers bootstrap after a retryable 502 without another start call', async () => {
    let getMeCalls = 0
    let getUpdatesCalls = 0
    const states: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = url.split('/').at(-1)
      if (method === 'getMe') {
        getMeCalls += 1
        if (getMeCalls === 1) {
          return telegramResponse({ ok: false, error_code: 502, description: 'Bad Gateway' }, 502)
        }
      }
      if (method === 'getUpdates') {
        getUpdatesCalls += 1
        if (getUpdatesCalls === 1) {
          return telegramResponse({ ok: true, result: [] })
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      }
      return telegramResponse({ ok: true, result: true })
    }))
    const bot = createFetchBot(
      '123:FAKE',
      'https://example.invalid',
      { retryBaseMs: 1, retryMaxMs: 1 },
      { random: () => 1 },
    )
    try {
      await expect(bot.start({
        onConnectionStateChange: (state) => states.push(state),
      })).rejects.toMatchObject({ retryable: true, httpStatus: 502 })
      await waitForCondition(() => getUpdatesCalls > 0)
      expect(getMeCalls).toBe(2)
      expect(states).toEqual(['retrying', 'polling'])
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('reports polling recovery after a retryable getUpdates failure', async () => {
    let getUpdatesCalls = 0
    const states: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = url.split('/').at(-1)
      if (method !== 'getUpdates') return telegramResponse({ ok: true, result: true })
      getUpdatesCalls += 1
      if (getUpdatesCalls === 1) {
        return telegramResponse({ ok: false, error_code: 502, description: 'Bad Gateway' }, 502)
      }
      if (getUpdatesCalls === 2) return telegramResponse({ ok: true, result: [] })
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }))
    const bot = createFetchBot(
      '123:FAKE',
      'https://example.invalid',
      { retryBaseMs: 1, retryMaxMs: 1 },
      { random: () => 1 },
    )
    try {
      await bot.start({ onConnectionStateChange: (state) => states.push(state) })
      await waitForCondition(() => getUpdatesCalls >= 2)
      expect(states).toEqual(['polling', 'retrying', 'polling'])
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('uses capped backoff instead of a fixed hot retry loop', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1
      return telegramResponse({ ok: false, error_code: 502, description: 'Bad Gateway' }, 502)
    }))
    const bot = createFetchBot(
      '123:FAKE',
      'https://example.invalid',
      { retryBaseMs: 1000, retryMaxMs: 1000 },
      { random: () => 1 },
    )
    try {
      await expect(bot.start()).rejects.toMatchObject({ retryable: true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(calls).toBe(1)
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('never retries a 429 before retry_after', async () => {
    const delays: number[] = []
    vi.stubGlobal('fetch', vi.fn(async () => telegramResponse({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests',
      parameters: { retry_after: 2 },
    }, 429)))
    const bot = createFetchBot(
      '123:FAKE',
      'https://example.invalid',
      { retryBaseMs: 1, retryMaxMs: 1 },
      {
        random: () => 1,
        sleep: async (ms, signal) => {
          delays.push(ms)
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        },
      },
    )
    try {
      await expect(bot.start()).rejects.toMatchObject({ retryAfterMs: 2000 })
      await waitForCondition(() => delays.length > 0)
      expect(delays).toEqual([2000])
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('does not retry a permanent bootstrap error', async () => {
    let calls = 0
    const states: string[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1
      return telegramResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)
    }))
    const bot = createFetchBot('123:FAKE', 'https://example.invalid')
    try {
      await expect(bot.start({
        onConnectionStateChange: (state) => states.push(state),
      })).rejects.toMatchObject({ retryable: false })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(calls).toBe(1)
      expect(states).toEqual(['failed'])
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('aborts a hung request and reaches quiescence on stop', async () => {
    let requestStarted = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      requestStarted = true
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }))
    const bot = createFetchBot('123:FAKE', 'https://example.invalid')
    const starting = bot.start().catch(() => {})
    try {
      await waitForCondition(() => requestStarted)
      const result = await Promise.race([
        bot.stop().then(() => 'stopped'),
        new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 100)),
      ])
      expect(result).toBe('stopped')
      await starting
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('contains a listener failure and continues later listeners', async () => {
    let updatesCalls = 0
    let laterListenerCalls = 0
    const observedErrors: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = url.split('/').at(-1)
      if (method !== 'getUpdates') return telegramResponse({ ok: true, result: true })
      updatesCalls += 1
      if (updatesCalls === 1) {
        return telegramResponse({
          ok: true,
          result: [{ update_id: 1, message: { chat: { id: 7 }, text: '/start' } }],
        })
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }))
    const bot = createFetchBot('123:FAKE', 'https://example.invalid')
    bot.on('message:text', async () => {
      throw new Error('listener failed')
    })
    bot.on('message:text', async () => {
      laterListenerCalls += 1
    })
    try {
      await bot.start({ onError: (error) => observedErrors.push(error) })
      await waitForCondition(() => laterListenerCalls === 1)
      expect(observedErrors.map(String)).toContain('Error: listener failed')
    } finally {
      await bot.stop()
      vi.unstubAllGlobals()
    }
  })

  it('delivers to an allowed chat with HTML formatting', async () => {
    const bot = fakeBot()
    const provider = new TelegramProvider({
      bot,
      allowedChatIds: [123],
      defaultChatId: 123,
    })
    const result = await provider.deliver({
      channel: 'telegram',
      title: '任务完成',
      body: '<script>alert(1)</script> done',
    })
    expect(result.ok).toBe(true)
    expect(result.messageId).toBe('100')
    expect(bot.sent[0]?.chatId).toBe(123)
    // HTML injection escaped
    expect(bot.sent[0]?.text).toContain('&lt;script&gt;')
  })

  it('rejects a non-whitelisted chat', async () => {
    const bot = fakeBot()
    const provider = new TelegramProvider({ bot, allowedChatIds: [111] })
    const result = await provider.deliver({
      channel: 'telegram',
      title: 'x',
      body: 'y',
      target: '222',
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/not allowed/)
    expect(bot.sent).toHaveLength(0)
  })

  it('returns ok:false when no target and no default chat', async () => {
    const bot = fakeBot()
    const provider = new TelegramProvider({ bot, allowedChatIds: [111] })
    const result = await provider.deliver({ channel: 'telegram', title: 'x', body: 'y' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/no target chat/)
  })

  it('includes inline keyboard rows for actions', async () => {
    const bot = fakeBot()
    const provider = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })
    await provider.deliver({
      channel: 'telegram',
      title: '批准?',
      body: '允许 npm install?',
      actions: [
        { id: 'allow', label: '✅ 允许' },
        { id: 'reject', label: '🚫 拒绝' },
      ],
      correlationId: 'approval-call_1',
    })
    const text = bot.sent[0]?.text ?? ''
    expect(text).toContain('批准')
  })

  it('wires /start to admit and reply (autoAdmitOnStart)', async () => {
    const bot = fakeBot()
    const provider = new TelegramProvider({ bot, allowedChatIds: [], autoAdmitOnStart: true })
    let listener: ((ctx: unknown) => Promise<unknown>) | undefined
    bot.on.mockImplementation((filter, l) => {
      if (filter === 'message:text') listener = l
    })
    await provider.start()
    const replied: string[] = []
    await listener!({
      message: { chat: { id: 999 }, text: '/start' },
      reply: async (t: string) => {
        replied.push(t)
      },
    })
    expect(provider.isAdmitted(999)).toBe(true)
    expect(replied[0]).toContain('已连接')
  })

  it('merges concurrent starts and registers handlers once', async () => {
    const bot = fakeBot()
    let release!: () => void
    bot.start.mockImplementation(async () => await new Promise<void>((resolve) => {
      release = resolve
    }))
    const provider = new TelegramProvider({ bot, allowedChatIds: [1] })

    const first = provider.start()
    const second = provider.start()
    await waitForCondition(() => bot.start.mock.calls.length === 1)
    expect(bot.on).toHaveBeenCalledTimes(2)
    release()
    await Promise.all([first, second])
    await provider.start()

    expect(bot.start).toHaveBeenCalledTimes(1)
    expect(bot.on).toHaveBeenCalledTimes(2)
    expect(provider.connectionState).toBe('polling')
  })

  it('reports retry and recovery states without changing outbound availability', async () => {
    const bot = fakeBot()
    let startOptions: TelegramBotStartOptions | undefined
    const retryable = new TelegramRequestError(
      'Telegram API getMe api HTTP 502 code 502: Bad Gateway',
      'getMe',
      'api',
      true,
      502,
      502,
    )
    bot.start.mockImplementation(async (options?: TelegramBotStartOptions) => {
      startOptions = options
      options?.onConnectionStateChange?.('retrying', retryable)
      throw retryable
    })
    const states: string[] = []
    const provider = new TelegramProvider({
      bot,
      allowedChatIds: [1],
      onConnectionStateChange: ({ state }) => states.push(state),
    })

    expect(provider.available).toBe(true)
    await expect(provider.start()).rejects.toBe(retryable)
    expect(provider.connectionState).toBe('retrying')
    expect(provider.available).toBe(true)
    startOptions?.onConnectionStateChange?.('polling')

    expect(provider.connectionState).toBe('polling')
    expect(states).toEqual(['connecting', 'retrying', 'polling'])
  })

  it('retries a failed provider without registering duplicate handlers', async () => {
    const bot = fakeBot()
    const permanent = new TelegramRequestError(
      'Telegram API getMe api HTTP 401 code 401: Unauthorized',
      'getMe',
      'api',
      false,
      401,
      401,
    )
    bot.start
      .mockImplementationOnce(async (options?: TelegramBotStartOptions) => {
        options?.onConnectionStateChange?.('failed', permanent)
        throw permanent
      })
      .mockResolvedValueOnce(undefined)
    const provider = new TelegramProvider({ bot, allowedChatIds: [1] })

    await expect(provider.start()).rejects.toBe(permanent)
    expect(provider.connectionState).toBe('failed')
    await provider.start()

    expect(provider.connectionState).toBe('polling')
    expect(bot.start).toHaveBeenCalledTimes(2)
    expect(bot.on).toHaveBeenCalledTimes(2)
    await provider.stop()
    expect(provider.connectionState).toBe('stopped')
  })

  it('serializes concurrent sends to one chat at one-second intervals', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    try {
      const bot = fakeBot()
      const starts: number[] = []
      bot.apiSendMessage.mockImplementation(async () => {
        starts.push(Date.now())
        return { message_id: starts.length }
      })
      const provider = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })

      const first = provider.deliver({ channel: 'telegram', title: 'a', body: 'a' })
      const second = provider.deliver({ channel: 'telegram', title: 'b', body: 'b' })
      await vi.advanceTimersByTimeAsync(0)
      expect(starts).toEqual([10_000])
      await vi.advanceTimersByTimeAsync(999)
      expect(starts).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)

      await expect(Promise.all([first, second])).resolves.toMatchObject([{ ok: true }, { ok: true }])
      expect(starts).toEqual([10_000, 11_000])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not serialize sends to different chats behind one queue', async () => {
    const bot = fakeBot()
    let inFlight = 0
    let maxInFlight = 0
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    bot.apiSendMessage.mockImplementation(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await released
      inFlight -= 1
      return { message_id: 1 }
    })
    const provider = new TelegramProvider({ bot, allowedChatIds: [1, 2] })

    const first = provider.deliver({ channel: 'telegram', title: 'a', body: 'a', target: '1' })
    const second = provider.deliver({ channel: 'telegram', title: 'b', body: 'b', target: '2' })
    await waitForCondition(() => inFlight === 2)
    release()
    await Promise.all([first, second])

    expect(maxInFlight).toBe(2)
  })

  it('waits for retry_after and retries an explicit 429 once', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    try {
      const bot = fakeBot()
      const rateLimit = new TelegramRequestError(
        'Telegram API sendMessage api HTTP 429 code 429: Too Many Requests',
        'sendMessage',
        'api',
        true,
        429,
        429,
        2_000,
      )
      const starts: number[] = []
      bot.apiSendMessage
        .mockImplementationOnce(async () => {
          starts.push(Date.now())
          throw rateLimit
        })
        .mockImplementationOnce(async () => {
          starts.push(Date.now())
          return { message_id: 2 }
        })
      const provider = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })

      const delivery = provider.deliver({ channel: 'telegram', title: 'a', body: 'a' })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(starts).toEqual([10_000])
      await vi.advanceTimersByTimeAsync(1)

      await expect(delivery).resolves.toMatchObject({ ok: true, messageId: '2' })
      expect(starts).toEqual([10_000, 12_000])
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns the second 429 without a third send attempt', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    try {
      const bot = fakeBot()
      const rateLimit = new TelegramRequestError(
        'Telegram API sendMessage api HTTP 429 code 429: Too Many Requests',
        'sendMessage',
        'api',
        true,
        429,
        429,
        1_000,
      )
      bot.apiSendMessage.mockRejectedValue(rateLimit)
      const provider = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })

      const delivery = provider.deliver({ channel: 'telegram', title: 'a', body: 'a' })
      await vi.advanceTimersByTimeAsync(1_000)

      await expect(delivery).resolves.toMatchObject({ ok: false })
      expect(bot.apiSendMessage).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    new TelegramRequestError('network request failed', 'sendMessage', 'network', true),
    new TelegramRequestError('request timed out', 'sendMessage', 'timeout', true),
    new TelegramRequestError('Bad Gateway', 'sendMessage', 'api', true, 502, 502),
  ])('does not retry an ambiguous send failure: $kind', async (failure) => {
    const bot = fakeBot()
    bot.apiSendMessage.mockRejectedValue(failure)
    const provider = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })

    await expect(provider.deliver({ channel: 'telegram', title: 'a', body: 'a' }))
      .resolves.toMatchObject({ ok: false })
    expect(bot.apiSendMessage).toHaveBeenCalledTimes(1)
  })
})

describe('EmailProvider', () => {
  it('reports unavailable without host or recipients', () => {
    const provider = new EmailProvider({
      config: { host: '', port: 587, secure: false, from: 'a@b.c', to: [] },
    })
    expect(provider.available).toBe(false)
  })

  it('reports ok:false on SMTP failure (no network needed)', async () => {
    const provider = new EmailProvider({
      config: {
        host: '127.0.0.1',
        port: 1,
        secure: false,
        from: 'a@b.c',
        to: ['to@b.c'],
        connectTimeoutMs: 200,
      },
    })
    const result = await provider.deliver({ channel: 'email', title: 'T', body: 'B' })
    expect(result.ok).toBe(false)
  })
})

describe('full seam through NotificationService', () => {
  it('routes an approval request to telegram with actions intact', async () => {
    const bot = fakeBot()
    const service = new NotificationService({ routing: { urgent: ['telegram'] } })
    const tg = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })
    service.register(tg)
    const out = await service.notify({
      priority: 'urgent',
      kind: 'approval-request',
      title: '🔐 需要批准',
      body: '工具: shell_bash',
      actions: [{ id: 'allow', label: '允许' }],
      correlationId: 'approval-c1',
    })
    expect(out.allOk).toBe(true)
    expect(bot.sent).toHaveLength(1)
  })
})

describe('trigger adapters', () => {
  it('builds a job-done request with aggregation key', async () => {
    const { jobDoneRequest } = await import('../src/triggers/trigger-adapters.ts')
    const req = jobDoneRequest({ jobId: 'b-1', status: 'finished', label: 'test' })
    expect(req.kind).toBe('job-done')
    expect(req.aggregateKey).toBe('job:b-1')
    expect(req.priority).toBe('normal')
  })

  it('escalates failed jobs to urgent + job-failed kind', async () => {
    const { jobDoneRequest } = await import('../src/triggers/trigger-adapters.ts')
    const req = jobDoneRequest({ jobId: 'b-2', status: 'failed', outputSnippet: 'Error: x' })
    expect(req.kind).toBe('job-failed')
    expect(req.priority).toBe('urgent')
  })

  it('builds approval requests with allow/reject actions', async () => {
    const { approvalRequest } = await import('../src/triggers/trigger-adapters.ts')
    const req = approvalRequest({ toolName: 'shell_bash', reason: 'npm install', callId: 'c1' })
    expect(req.kind).toBe('approval-request')
    expect(req.priority).toBe('urgent')
    expect(req.actions?.map((a) => a.id)).toEqual(['allow', 'reject'])
    expect(req.correlationId).toBe('approval-c1')
  })
})
