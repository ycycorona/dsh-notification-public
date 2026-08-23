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
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Build a real fetch-based Bot behind the seam. `start()` validates the token
 * and clears any webhook, then begins long polling in the background; it does
 * not await the (never-ending) polling loop.
 */
export function createFetchBot(token: string, apiBaseUrl?: string): TelegramBotLike {
  const base = apiBaseUrl !== undefined && apiBaseUrl !== '' ? apiBaseUrl : 'https://api.telegram.org'
  const listeners = new Map<string, Set<(ctx: unknown) => unknown | Promise<unknown>>>()
  let offset = 0
  let running = false
  let polling: Promise<void> | undefined

  async function call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const response = await fetch(`${base}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {
      // Never surface the request URL: it embeds the bot token.
      throw new Error(`Telegram API ${method} request failed`)
    })
    const payload = (await response.json()) as TelegramApiPayload<T>
    if (!payload.ok) {
      throw new Error(`Telegram API ${method} failed: ${payload.description ?? 'unknown error'}`)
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
        const updates = await call<TelegramUpdate[]>('getUpdates', { offset, timeout: 30 })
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
