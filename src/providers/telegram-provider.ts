/**
 * Telegram provider — long-polling bot (research §4.3).
 *
 * MVP responsibilities:
 * - inbound long polling through the zero-dependency fetch bot
 * - `/start` captures the user's chat id and admits it to the whitelist
 * - `sendMessage` with optional inline keyboard for `actions`
 * - per-chat serialization with a one-second minimum send interval
 * - failure isolation: send errors become `ok:false`, never reject the caller
 *
 * The provider depends on a minimal `TelegramBotLike` seam so tests can inject
 * a fake without a network or a real Bot token. `createFetchBot` builds the
 * zero-dependency fetch client behind that seam; `TelegramProvider` drives it.
 * The seam deliberately uses its own payload types so the provider never leaks
 * library types into the notification core.
 */
import type { NotificationProvider, NotificationResult, PreparedDelivery } from '../core/types.ts'
import { createFetchBot, TelegramRequestError } from './telegram-bot.ts'
import type {
  SendOptions,
  TelegramBotConnectionState,
  TelegramBotLike,
} from './telegram-bot.ts'

export type { InlineKey, SendOptions, TelegramBotLike } from './telegram-bot.ts'
export { createFetchBot } from './telegram-bot.ts'

const TELEGRAM_CHAT_SEND_INTERVAL_MS = 1_000

/** Inbound Telegram long-polling state, independent from outbound availability. */
export type TelegramConnectionState =
  | 'stopped'
  | 'connecting'
  | 'polling'
  | 'retrying'
  | 'failed'

/** One distinct provider connection-state transition. */
export interface TelegramConnectionStateChange {
  readonly previousState: TelegramConnectionState
  readonly state: TelegramConnectionState
  readonly error?: unknown
}

export interface TelegramProviderOptions {
  /** A ready bot. Mutually exclusive with {@link botFactory}; takes precedence. */
  readonly bot?: TelegramBotLike
  /** Lazily build a bot (e.g. after resolving a credential). */
  readonly botFactory?: () => Promise<TelegramBotLike>
  /** Whitelist of admitted chat ids (the security fence). */
  readonly allowedChatIds: readonly number[]
  /** Chat to use when a request carries no explicit target. */
  readonly defaultChatId?: number
  /** Allow /start to admit any chat (dev convenience; off by default). */
  readonly autoAdmitOnStart?: boolean
  /** Optional listener for newly admitted chat ids (e.g. persist to settings). */
  readonly onChatAdmitted?: (chatId: number) => void
  /** Optional observer for distinct inbound connection-state transitions. */
  readonly onConnectionStateChange?: (change: TelegramConnectionStateChange) => void
}

/** Production convenience: build + start a real fetch bot provider. */
export async function startTelegramProvider(
  token: string,
  options: Omit<TelegramProviderOptions, 'bot'>,
): Promise<TelegramProvider> {
  const bot = createFetchBot(token)
  const provider = new TelegramProvider({ bot, ...options })
  await provider.start()
  return provider
}

export class TelegramProvider implements NotificationProvider {
  readonly channel = 'telegram' as const
  private readonly botFactory?: () => Promise<TelegramBotLike>
  private bot?: TelegramBotLike
  private readonly allowed: Set<number>
  private readonly defaultChatId?: number
  private readonly autoAdmitOnStart: boolean
  private readonly onChatAdmitted?: (chatId: number) => void
  private readonly onConnectionStateChange?: (change: TelegramConnectionStateChange) => void
  private readonly configured: boolean
  /** Per-target last send timestamp and queue tail keep sends ordered and spaced. */
  private readonly lastSendAt = new Map<number, number>()
  private readonly sendTails = new Map<number, Promise<void>>()
  private state: TelegramConnectionState = 'stopped'
  private startPromise?: Promise<void>
  private stopPromise?: Promise<void>
  private handlersBot?: TelegramBotLike

  constructor(options: TelegramProviderOptions) {
    this.bot = options.bot
    this.botFactory = options.botFactory
    this.allowed = new Set(options.allowedChatIds)
    this.defaultChatId = options.defaultChatId
    this.autoAdmitOnStart = options.autoAdmitOnStart ?? false
    this.onChatAdmitted = options.onChatAdmitted
    this.onConnectionStateChange = options.onConnectionStateChange
    this.configured = options.bot !== undefined || options.botFactory !== undefined
  }

  /** Whether outbound Telegram delivery is configured, regardless of polling health. */
  get available(): boolean {
    return this.configured
  }

  /** Current inbound long-polling lifecycle state. */
  get connectionState(): TelegramConnectionState {
    return this.state
  }

  isAdmitted(chatId: number): boolean {
    return this.allowed.has(chatId)
  }

  /**
   * Start long polling; concurrent calls share one attempt and one handler set.
   * A retryable first failure rejects this call while the bot supervisor keeps
   * reconnecting and reports later state transitions.
   */
  async start(): Promise<void> {
    await this.stopPromise
    if (this.state === 'polling' || this.state === 'retrying') return
    if (this.startPromise !== undefined) return this.startPromise
    const attempt = this.startOnce()
    this.startPromise = attempt
    try {
      await attempt
    } finally {
      if (this.startPromise === attempt) this.startPromise = undefined
    }
  }

  private async startOnce(): Promise<void> {
    this.setConnectionState('connecting')
    try {
      const bot = this.bot ?? await this.botFactory?.()
      if (bot === undefined) {
        throw new Error('telegram bot is not configured (provide bot or botFactory)')
      }
      this.bot = bot
      this.registerHandlers(bot)
      await bot.start({
        onConnectionStateChange: (state, error) => this.handleBotConnectionState(state, error),
      })
      if (this.state === 'connecting') this.setConnectionState('polling')
    } catch (error) {
      if (this.state === 'connecting') this.setConnectionState('failed', error)
      throw error
    }
  }

  private registerHandlers(bot: TelegramBotLike): void {
    if (this.handlersBot === bot) return
    this.handlersBot = bot
    bot.on('message:text', async (raw) => {
      await this.handleMessage(raw)
    })
    bot.on('callback_query:data', async (raw) => {
      await this.handleCallback(raw)
    })
  }

  /** Stop the active supervisor after any in-flight start attempt settles. */
  async stop(): Promise<void> {
    if (this.stopPromise !== undefined) return this.stopPromise
    const stopping = this.stopOnce()
    this.stopPromise = stopping
    try {
      await stopping
    } finally {
      if (this.stopPromise === stopping) this.stopPromise = undefined
    }
  }

  private async stopOnce(): Promise<void> {
    await this.startPromise?.catch(() => {})
    await this.bot?.stop()
    this.setConnectionState('stopped')
  }

  async dispose(): Promise<void> {
    await this.stop()
  }

  async deliver(delivery: PreparedDelivery): Promise<NotificationResult> {
    const chatId = this.resolveChatId(delivery.target)
    if (chatId === undefined) {
      return { channel: 'telegram', ok: false, error: 'no target chat and no default chat configured' }
    }
    if (!this.isAdmitted(chatId)) {
      return { channel: 'telegram', ok: false, error: `chat ${chatId} is not allowed; run /start from the bot first` }
    }
    try {
      const text = formatTelegramText(delivery)
      const params: SendOptions =
        delivery.actions !== undefined && delivery.actions.length > 0
          ? {
              parseMode: 'HTML',
              replyMarkup: {
                inlineKeyboard: delivery.actions.map((a) => [
                  { text: a.label, callbackData: actionPayload(delivery, a.id) },
                ]),
              },
            }
          : { parseMode: 'HTML' }
      const sent = await this.enqueueSend(chatId, () => this.sendWithRetry(chatId, text, params))
      return { channel: 'telegram', ok: true, messageId: String(sent.message_id) }
    } catch (error) {
      return {
        channel: 'telegram',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private requireBot(): TelegramBotLike {
    if (this.bot === undefined) {
      throw new Error('telegram bot is not started')
    }
    return this.bot
  }

  private resolveChatId(target: string | undefined): number | undefined {
    if (target !== undefined) {
      const n = Number(target)
      if (Number.isSafeInteger(n)) return n
    }
    return this.defaultChatId
  }

  private enqueueSend<T>(chatId: number, send: () => Promise<T>): Promise<T> {
    const previous = this.sendTails.get(chatId) ?? Promise.resolve()
    const result = previous.then(send)
    const tail = result.then(() => {}, () => {})
    this.sendTails.set(chatId, tail)
    void tail.then(() => {
      if (this.sendTails.get(chatId) === tail) this.sendTails.delete(chatId)
    })
    return result
  }

  private async sendWithRetry(
    chatId: number,
    text: string,
    params: SendOptions,
  ): Promise<{ message_id: number }> {
    try {
      return await this.sendAttempt(chatId, text, params)
    } catch (error) {
      if (!isRetryableSendRateLimit(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs))
      return this.sendAttempt(chatId, text, params)
    }
  }

  private async sendAttempt(
    chatId: number,
    text: string,
    params: SendOptions,
  ): Promise<{ message_id: number }> {
    const last = this.lastSendAt.get(chatId) ?? 0
    const elapsed = Date.now() - last
    if (elapsed < TELEGRAM_CHAT_SEND_INTERVAL_MS) {
      await new Promise((resolve) => setTimeout(resolve, TELEGRAM_CHAT_SEND_INTERVAL_MS - elapsed))
    }
    this.lastSendAt.set(chatId, Date.now())
    return this.requireBot().apiSendMessage(chatId, text, params)
  }

  private async handleMessage(raw: unknown): Promise<void> {
    const ctx = raw as { message?: { chat?: { id?: unknown } }; reply?: (text: string) => Promise<unknown> }
    const chatId = ctx.message?.chat?.id
    if (typeof chatId !== 'number') return
    const text = (raw as { message?: { text?: string } }).message?.text ?? ''
    if (text.startsWith('/start')) {
      if (this.autoAdmitOnStart) {
        this.admit(chatId)
      }
      const reply = this.isAdmitted(chatId)
        ? '✅ 已连接 dsh-notification。现在可以接收通知了。'
        : '⚠️ 当前 chat 未在白名单中。请将你的 chat id 加入 DSH_NOTIFY_TELEGRAM_ALLOWED_CHAT_IDS 后重启。'
      await ctx.reply?.(reply)
    } else {
      await ctx.reply?.('👋 我只会发送通知，不接受指令。使用 /start 开始。')
    }
  }

  private admit(chatId: number): void {
    if (this.allowed.has(chatId)) return
    this.allowed.add(chatId)
    this.onChatAdmitted?.(chatId)
  }

  private async handleCallback(raw: unknown): Promise<void> {
    const ctx = raw as {
      callbackQuery?: { data?: string; message?: { chat?: { id?: unknown } } }
      answerCallbackQuery?: (text?: string) => Promise<unknown>
    }
    const data = ctx.callbackQuery?.data
    if (typeof data !== 'string' || data === '') return
    // Ack immediately so Telegram doesn't resend the callback.
    await ctx.answerCallbackQuery?.('已收到')
    // MVP: actions are acknowledged only. Future wiring (approval grants)
    // maps callback data back to the harness approval/userQuestions answer.
  }

  private handleBotConnectionState(state: TelegramBotConnectionState, error?: unknown): void {
    this.setConnectionState(state, error)
  }

  private setConnectionState(state: TelegramConnectionState, error?: unknown): void {
    if (this.state === state) return
    const previousState = this.state
    this.state = state
    try {
      this.onConnectionStateChange?.({ previousState, state, error })
    } catch {
      // A state observer cannot break the provider lifecycle it observes.
    }
  }
}

function isRetryableSendRateLimit(error: unknown): error is TelegramRequestError & { retryAfterMs: number } {
  return error instanceof TelegramRequestError
    && (error.errorCode === 429 || error.httpStatus === 429)
    && error.retryAfterMs !== undefined
}

/** Stable prefix for action callback data so payloads survive routing. */
function actionPayload(delivery: PreparedDelivery, actionId: string): string {
  const corr = delivery.correlationId ?? 'n/a'
  return `act:${corr}:${actionId}`.slice(0, 64)
}

/** Format text with HTML parse mode; escape to avoid HTML injection. */
function formatTelegramText(delivery: PreparedDelivery): string {
  const title = delivery.title
  const body = delivery.body.length > 3500 ? delivery.body.slice(0, 3500) + '\n…(truncated)' : delivery.body
  return `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(body)}`
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
