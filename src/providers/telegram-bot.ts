/**
 * Zero-dependency Telegram Bot client over the Bot HTTP API.
 *
 * Replaces the grammY dependency with a small fetch-based long-polling
 * client: `getMe` (token validation), `deleteWebhook`, `getUpdates` (long
 * polling), and `sendMessage` (HTML parse mode + inline keyboard). The
 * `TelegramBotLike` seam keeps the provider testable without a network or a
 * real token.
 */

/** A single inline button row. */
export interface InlineKey {
  readonly text: string
  readonly callbackData: string
}

/** Send-message parameters the seam understands. */
export interface SendOptions {
  readonly parseMode?: 'HTML'
  readonly replyMarkup?: { readonly inlineKeyboard: readonly (readonly InlineKey[])[] }
}

/** Deployment-varying transport and retry settings for the fetch bot. */
export interface TelegramBotTransportOptions {
  /** Client-side timeout for Bot API methods other than `getUpdates`. */
  readonly requestTimeoutMs: number
  /** Telegram server-side long-poll timeout. */
  readonly longPollTimeoutSeconds: number
  /** Initial delay used by the T21 reconnect supervisor. */
  readonly retryBaseMs: number
  /** Maximum delay used by the T21 reconnect supervisor. */
  readonly retryMaxMs: number
}

/** Default transport settings used when a caller omits an override. */
export const TELEGRAM_TRANSPORT_DEFAULTS: TelegramBotTransportOptions = {
  requestTimeoutMs: 10_000,
  longPollTimeoutSeconds: 30,
  retryBaseMs: 1_000,
  retryMaxMs: 30_000,
}

/** Machine-readable failure categories produced by the Telegram transport. */
export type TelegramRequestErrorKind =
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'http'
  | 'api'
  | 'invalid-response'

/** Sanitized Bot API failure with fields required by retry policy. */
export class TelegramRequestError extends Error {
  readonly name = 'TelegramRequestError'

  constructor(
    message: string,
    readonly method: string,
    readonly kind: TelegramRequestErrorKind,
    readonly retryable: boolean,
    readonly httpStatus?: number,
    readonly errorCode?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

/** The Telegram surface the provider needs — injectable for tests. */
export interface TelegramBotLike {
  readonly start: (options?: { onStart?: (info: unknown) => void }) => Promise<void>
  readonly on: (filter: string, listener: (ctx: unknown) => unknown | Promise<unknown>) => void
  readonly apiSendMessage: (chatId: number, text: string, params?: SendOptions) => Promise<{ message_id: number }>
  readonly stop: (reason?: string) => Promise<void>
}

/** The update subset the poller reads. */
interface TelegramUpdate {
  readonly update_id: number
  readonly message?: { readonly chat: { readonly id: number }; readonly text?: string }
  readonly callback_query?: {
    readonly id: string
    readonly data?: string
    readonly message?: { readonly chat: { readonly id: number } }
  }
}

interface TelegramApiPayload<T = unknown> {
  readonly ok: boolean
  readonly result?: T
  readonly description?: string
  readonly error_code?: number
  readonly parameters?: { readonly retry_after?: number }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Build a real fetch-based Bot behind the seam. `start()` validates the token
 * and clears any webhook, then begins long polling in the background; it does
 * not await the (never-ending) polling loop.
 */
export function createFetchBot(
  token: string,
  apiBaseUrl?: string,
  options: Partial<TelegramBotTransportOptions> = {},
): TelegramBotLike {
  const base = apiBaseUrl !== undefined && apiBaseUrl !== '' ? apiBaseUrl : 'https://api.telegram.org'
  const transport = resolveTransportOptions(options)
  const listeners = new Map<string, Set<(ctx: unknown) => unknown | Promise<unknown>>>()
  let offset = 0
  let running = false
  let polling: Promise<void> | undefined

  async function call<T>(
    method: string,
    body: Record<string, unknown>,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    const timeoutMs = method === 'getUpdates'
      ? transport.longPollTimeoutSeconds * 1000 + transport.requestTimeoutMs
      : transport.requestTimeoutMs
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = externalSignal === undefined
      ? timeoutSignal
      : AbortSignal.any([externalSignal, timeoutSignal])

    let response: Response
    try {
      response = await fetch(`${base}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
    } catch {
      // Never surface the request URL: it embeds the bot token.
      if (timeoutSignal.aborted && externalSignal?.aborted !== true) {
        throw requestError(method, 'timeout', true, 'request timed out')
      }
      if (externalSignal?.aborted === true) {
        throw requestError(method, 'aborted', false, 'request was aborted')
      }
      throw requestError(method, 'network', true, 'network request failed')
    }

    const httpStatus = typeof response.status === 'number' && response.status > 0
      ? response.status
      : 200
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw requestError(
        method,
        'invalid-response',
        isRetryableStatus(httpStatus),
        'response was not valid JSON',
        httpStatus,
      )
    }

    if (!isTelegramPayload(payload)) {
      throw requestError(
        method,
        'invalid-response',
        isRetryableStatus(httpStatus),
        'response did not contain a Telegram API result',
        httpStatus,
      )
    }

    const effectiveCode = payload.error_code ?? httpStatus
    if (payload.ok !== true || response.ok === false) {
      const description = sanitizeDescription(payload.description, token)
      throw requestError(
        method,
        payload.ok === false ? 'api' : 'http',
        isRetryableStatus(effectiveCode),
        description,
        httpStatus,
        payload.error_code,
        normalizeRetryAfter(payload.parameters?.retry_after),
      )
    }
    return payload.result as T
  }

  async function send(chatId: number, text: string, params?: SendOptions): Promise<{ message_id: number }> {
    const body: Record<string, unknown> = { chat_id: chatId, text }
    if (params?.parseMode !== undefined) body.parse_mode = params.parseMode
    if (params?.replyMarkup !== undefined) {
      body.reply_markup = {
        inline_keyboard: params.replyMarkup.inlineKeyboard.map((row) =>
          row.map((button) => ({ text: button.text, callback_data: button.callbackData })),
        ),
      }
    }
    return call<{ message_id: number }>('sendMessage', body)
  }

  async function dispatch(filter: string, ctx: unknown): Promise<void> {
    const set = listeners.get(filter)
    if (set === undefined) return
    for (const listener of set) {
      await listener(ctx)
    }
  }

  async function poll(): Promise<void> {
    while (running) {
      try {
        const updates = await call<TelegramUpdate[]>('getUpdates', {
          offset,
          timeout: transport.longPollTimeoutSeconds,
        })
        for (const update of updates) {
          offset = update.update_id + 1
          if (update.message?.text !== undefined) {
            const chatId = update.message.chat.id
            await dispatch('message:text', {
              message: update.message,
              reply: (text: string) => send(chatId, text),
            })
          }
          if (update.callback_query !== undefined) {
            const query = update.callback_query
            await dispatch('callback_query:data', {
              callbackQuery: query,
              answerCallbackQuery: (text?: string) =>
                call<boolean>('answerCallbackQuery', {
                  callback_query_id: query.id,
                  ...(text === undefined ? {} : { text }),
                }),
            })
          }
        }
      } catch {
        // Long-poll timeout or a transient network error: keep polling unless stopped.
        if (!running) break
        await sleep(50)
      }
    }
  }

  return {
    async start(options) {
      await call('getMe', {})
      await call('deleteWebhook', { drop_pending_updates: false })
      running = true
      options?.onStart?.(undefined)
      polling = poll()
      void polling
    },
    on(filter, listener) {
      let set = listeners.get(filter)
      if (set === undefined) {
        set = new Set()
        listeners.set(filter, set)
      }
      set.add(listener)
    },
    apiSendMessage: send,
    async stop() {
      running = false
      await polling?.catch(() => {})
    },
  }
}

const MAX_TIMER_DELAY_MS = 2_147_483_647

function resolveTransportOptions(
  options: Partial<TelegramBotTransportOptions>,
): TelegramBotTransportOptions {
  const resolved = { ...TELEGRAM_TRANSPORT_DEFAULTS, ...options }
  assertPositiveInteger('requestTimeoutMs', resolved.requestTimeoutMs)
  assertPositiveInteger('longPollTimeoutSeconds', resolved.longPollTimeoutSeconds)
  assertPositiveInteger('retryBaseMs', resolved.retryBaseMs)
  assertPositiveInteger('retryMaxMs', resolved.retryMaxMs)
  if (resolved.requestTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`requestTimeoutMs must be <= ${MAX_TIMER_DELAY_MS}`)
  }
  const longPollDeadline = resolved.longPollTimeoutSeconds * 1000 + resolved.requestTimeoutMs
  if (!Number.isSafeInteger(longPollDeadline) || longPollDeadline > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`longPollTimeoutSeconds plus requestTimeoutMs must fit a ${MAX_TIMER_DELAY_MS}ms timer`)
  }
  if (resolved.retryBaseMs > resolved.retryMaxMs) {
    throw new RangeError('retryBaseMs must be <= retryMaxMs')
  }
  return resolved
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`)
  }
}

function isTelegramPayload(value: unknown): value is TelegramApiPayload {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { ok?: unknown }).ok === 'boolean'
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500
}

function normalizeRetryAfter(seconds: number | undefined): number | undefined {
  if (!Number.isSafeInteger(seconds) || seconds === undefined || seconds < 0) return undefined
  const milliseconds = seconds * 1000
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined
}

function sanitizeDescription(description: string | undefined, token: string): string {
  if (description === undefined || description === '') return 'request failed'
  const withoutToken = token === '' ? description : description.split(token).join('[redacted]')
  return withoutToken
    .replace(/https?:\/\/\S+\/bot[^/\s]+/giu, '[redacted Telegram URL]')
    .slice(0, 300)
}

function requestError(
  method: string,
  kind: TelegramRequestErrorKind,
  retryable: boolean,
  detail: string,
  httpStatus?: number,
  errorCode?: number,
  retryAfterMs?: number,
): TelegramRequestError {
  const statusText = httpStatus === undefined ? '' : ` HTTP ${httpStatus}`
  const codeText = errorCode === undefined ? '' : ` code ${errorCode}`
  return new TelegramRequestError(
    `Telegram API ${method} ${kind}${statusText}${codeText}: ${detail}`,
    method,
    kind,
    retryable,
    httpStatus,
    errorCode,
    retryAfterMs,
  )
}
