/**
 * End-to-end Telegram integration test against a LOCAL fake Bot API server.
 *
 * This exercises the REAL fetch Bot + long polling + sendMessage path without
 * a real Telegram token or network: the fake server implements getUpdates
 * (long polling) and sendMessage (returns a message_id). The test:
 *  1. starts a fake Bot API HTTP server on an ephemeral port
 *  2. creates a real fetch Bot pointed at it (apiRoot)
 *  3. wires it through createFetchBot + TelegramProvider
 *  4. simulates a user sending /start (server pushes an update)
 *  5. asserts the provider's sendMessage actually hit the server with
 *     correct chat_id, HTML text, and inline keyboard
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createFetchBot, TelegramProvider } from '../src/providers/telegram-provider.ts'

interface FakeUpdate {
  update_id: number
  message?: { chat: { id: number }; text?: string }
}

interface FakeServer {
  server: Server
  baseUrl: string
  sent: Array<Record<string, unknown>>
  pushUpdate: (u: FakeUpdate) => void
  failNextGetMe: (status?: number, count?: number) => void
  failNextGetUpdates: (status?: number, count?: number) => void
  getCallCount: (method: 'getMe' | 'getUpdates') => number
}

async function startFakeBotApi(): Promise<FakeServer> {
  const sent: Array<Record<string, unknown>> = []
  let pendingUpdates: FakeUpdate[] = []
  let getMeFailures = 0
  let getMeFailureStatus = 502
  let getUpdatesFailures = 0
  let getUpdatesFailureStatus = 502
  let getMeCalls = 0
  let getUpdatesCalls = 0

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (req.method === 'POST' && url.endsWith('/getMe')) {
      getMeCalls += 1
      // The fetch bot calls getMe during start() to validate the token.
      if (getMeFailures > 0) {
        getMeFailures -= 1
        res.statusCode = getMeFailureStatus
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          ok: false,
          error_code: getMeFailureStatus,
          description: getMeFailureStatus === 401 ? 'Unauthorized' : 'Bad Gateway',
        }))
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, result: { id: 123, is_bot: true, first_name: 'fake', username: 'fake_bot' } }))
      return
    }
    if (req.method === 'POST' && url.endsWith('/deleteWebhook')) {
    // The fetch bot clears any webhook before starting long polling.
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, result: true }))
      return
    }
    if (req.method === 'POST' && url.endsWith('/getUpdates')) {
      getUpdatesCalls += 1
      if (getUpdatesFailures > 0) {
        getUpdatesFailures -= 1
        res.statusCode = getUpdatesFailureStatus
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          ok: false,
          error_code: getUpdatesFailureStatus,
          description: getUpdatesFailureStatus === 409 ? 'Conflict' : 'Bad Gateway',
        }))
        return
      }
      // Long polling: return pending updates (or empty array).
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, result: pendingUpdates }))
      pendingUpdates = []
      return
    }
    if (req.method === 'POST' && url.endsWith('/sendMessage')) {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        let parsed: Record<string, unknown> = {}
        try {
          parsed = JSON.parse(body)
        } catch {
          /* malformed */
        }
        sent.push(parsed)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ ok: true, result: { message_id: sent.length * 7 + 100, ...parsed } }))
      })
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    sent,
    pushUpdate(u) {
      pendingUpdates.push(u)
    },
    failNextGetMe(status = 502, count = 1) {
      getMeFailureStatus = status
      getMeFailures = count
    },
    failNextGetUpdates(status = 502, count = 1) {
      getUpdatesFailureStatus = status
      getUpdatesFailures = count
    },
    getCallCount(method) {
      return method === 'getMe' ? getMeCalls : getUpdatesCalls
    },
  }
}

let fake: FakeServer

beforeEach(async () => {
  startErrors.length = 0
  fake = await startFakeBotApi()
})

afterEach(async () => {
  expect(startErrors).toEqual([])
  await new Promise<void>((resolve) => fake.server.close(() => resolve()))
})

describe('Telegram e2e (fake Bot API + real fetch bot)', () => {
  it('long-polls a /start update and admits the chat', async () => {
    const bot = createFetchBot('123:FAKE_TOKEN', fake.baseUrl)
    const provider = new TelegramProvider({ bot, allowedChatIds: [], autoAdmitOnStart: true })
    await startPolling(provider)

    // Simulate the user sending /start: push an update, then let the
    // poller pick it up.
    const uid = nextUpdateId()
    fake.pushUpdate({
      update_id: uid,
      message: { chat: { id: 424242 }, text: '/start' },
    })
    await waitFor(() => provider.isAdmitted(424242), 3000)

    expect(provider.isAdmitted(424242)).toBe(true)
    await provider.stop()
  })

  it('recovers long polling after an initial getMe 502', async () => {
    fake.failNextGetMe()
    const bot = createFetchBot(
      '123:FAKE_TOKEN',
      fake.baseUrl,
      { retryBaseMs: 5, retryMaxMs: 5 },
      { random: () => 1 },
    )
    const provider = new TelegramProvider({ bot, allowedChatIds: [], autoAdmitOnStart: true })
    void provider.start().catch(() => {})

    const uid = nextUpdateId()
    fake.pushUpdate({
      update_id: uid,
      message: { chat: { id: 515151 }, text: '/start' },
    })
    await waitFor(() => provider.isAdmitted(515151), 3000)

    expect(provider.isAdmitted(515151)).toBe(true)
    await provider.stop()
  })

  it.each([502, 409])('recovers after an established getUpdates request returns %i', async (status) => {
    const states: string[] = []
    const bot = createFetchBot(
      '123:FAKE_TOKEN',
      fake.baseUrl,
      { retryBaseMs: 5, retryMaxMs: 5 },
      { random: () => 1 },
    )
    const provider = new TelegramProvider({
      bot,
      allowedChatIds: [],
      autoAdmitOnStart: true,
      onConnectionStateChange: ({ state }) => states.push(state),
    })
    await startPolling(provider)

    fake.failNextGetUpdates(status)
    fake.pushUpdate({
      update_id: nextUpdateId(),
      message: { chat: { id: 616161 }, text: '/start' },
    })
    await waitFor(() => provider.isAdmitted(616161), 3000)

    expect(states).toContain('retrying')
    expect(provider.connectionState).toBe('polling')
    await provider.stop()
  })

  it('stops after a permanent getMe 401 without polling retries', async () => {
    fake.failNextGetMe(401)
    const bot = createFetchBot(
      '123:FAKE_TOKEN',
      fake.baseUrl,
      { retryBaseMs: 5, retryMaxMs: 5 },
      { random: () => 1 },
    )
    const provider = new TelegramProvider({ bot, allowedChatIds: [1] })

    await expect(provider.start()).rejects.toMatchObject({ retryable: false, errorCode: 401 })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(fake.getCallCount('getMe')).toBe(1)
    expect(fake.getCallCount('getUpdates')).toBe(0)
    expect(provider.connectionState).toBe('failed')
    await provider.stop()
  })

  it('sends a real sendMessage with HTML and inline keyboard to the fake API', async () => {
    const bot = createFetchBot('123:FAKE_TOKEN', fake.baseUrl)
    const provider = new TelegramProvider({ bot, allowedChatIds: [777], defaultChatId: 777 })
    await startPolling(provider)

    const result = await provider.deliver({
      channel: 'telegram',
      title: '任务完成',
      body: 'build 通过 <done>',
      actions: [{ id: 'allow', label: '✅ 允许' }],
      correlationId: 'approval-c1',
    })

    expect(result.ok).toBe(true)
    expect(result.messageId).toBeTruthy()

    const last = fake.sent[fake.sent.length - 1]
    expect(last).toBeTruthy()
    expect(last?.['chat_id']).toBe(777)
    const text = last?.['text'] as string
    expect(text).toContain('任务完成')
    expect(text).toContain('&lt;done&gt;') // HTML escaped
    const markup = last?.['reply_markup'] as { inline_keyboard: unknown[][] }
    expect(markup?.inline_keyboard?.[0]?.[0]).toMatchObject({
      text: '✅ 允许',
      callback_data: expect.stringContaining('approval-c1') as unknown,
    })

    await provider.stop()
  })

  it('rejects a non-whitelisted chat at the API level (no send)', async () => {
    const bot = createFetchBot('123:FAKE_TOKEN', fake.baseUrl)
    const provider = new TelegramProvider({ bot, allowedChatIds: [1], defaultChatId: 1 })
    const before = fake.sent.length
    const result = await provider.deliver({
      channel: 'telegram',
      title: 'x',
      body: 'y',
      target: '999', // not whitelisted
    })
    expect(result.ok).toBe(false)
    expect(fake.sent.length).toBe(before) // no HTTP call happened
  })
})

let _uid = 0
function nextUpdateId(): number {
  _uid += 1
  return _uid
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('waitFor timeout')
}

/**
 * Start long polling WITHOUT awaiting it to settle: the fetch bot's start()
 * runs the polling loop forever, so awaiting it would hang. We kick it off in
 * the background and wait a beat for getMe/deleteWebhook + the first getUpdates
 * to complete before the test proceeds. provider.stop() later ends the loop.
 */
const startErrors: unknown[] = []

async function startPolling(provider: TelegramProvider): Promise<void> {
  // Background: bot.start() loops forever; a setup rejection (e.g. getMe 404)
  // is captured into startErrors so the test can assert it never happened
  // instead of crashing with an unhandled rejection.
  void provider.start().catch((err: unknown) => {
    startErrors.push(err)
  })
  // Give the background loop a moment to finish setup and begin polling.
  await new Promise((r) => setTimeout(r, 300))
}
