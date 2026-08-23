/**
 * Telegram provider — long-polling bot (research §4.3).
 *
 * MVP responsibilities:
 * - long polling (outbound; no public host, no TLS) via grammY
 * - `/start` captures the user's chat id and admits it to the whitelist
 * - `sendMessage` with optional inline keyboard for `actions`
 * - rate-limit friendliness: a per-target send queue keeps ≤1 msg/s
 * - failure isolation: send errors become `ok:false`, never reject the caller
 *
 * The provider depends on a minimal `TelegramBotLike` seam so tests can inject
 * a fake without a network or a real Bot token. `createFetchBot` builds the
 * zero-dependency fetch client behind that seam; `TelegramProvider` drives it.
 * The seam deliberately uses its own payload types so the provider never leaks
 * library types into the notification core.
 */
import type { NotificationProvider, NotificationResult, PreparedDelivery } from '../core/types.ts'
import { createFetchBot } from './telegram-bot.ts'
import type { SendOptions, TelegramBotLike } from './telegram-bot.ts'

export type { InlineKey, SendOptions, TelegramBotLike } from './telegram-bot.ts'
export { createFetchBot } from './telegram-bot.ts'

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
  /** Per-target last send timestamp; keeps ≤1 msg/s per chat. */
  private readonly lastSendAt = new Map<number, number>()
  private started = false

  constructor(options: TelegramProviderOptions) {
    this.bot = options.bot
    this.botFactory = options.botFactory
    this.allowed = new Set(options.allowedChatIds)
    this.defaultChatId = options.defaultChatId
    this.autoAdmitOnStart = options.autoAdmitOnStart ?? false
    this.onChatAdmitted = options.onChatAdmitted
  }

  get available(): boolean {
    return this.started || this.allowed.size > 0
  }

  isAdmitted(chatId: number): boolean {
    return this.allowed.has(chatId)
  }

  /** Start long polling and register handlers. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return
    const bot = this.bot ?? await this.botFactory?.()
    if (bot === undefined) {
      throw new Error('telegram bot is not configured (provide bot or botFactory)')
    }
    this.bot = bot
    this.started = true
    bot.on('message:text', async (raw) => {
      await this.handleMessage(raw)
    })
    bot.on('callback_query:data', async (raw) => {
      await this.handleCallback(raw)
    })
    await bot.start()
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false
    await this.bot?.stop()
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
      // Space sends so we never exceed the ~1 msg/s per-chat floor.
      await this.spaceSend(chatId)
      const sent = await this.requireBot().apiSendMessage(chatId, text, params)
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

  private async spaceSend(chatId: number): Promise<void> {
    const last = this.lastSendAt.get(chatId) ?? 0
    const elapsed = Date.now() - last
    const floorMs = 1000
    if (elapsed < floorMs) {
      await new Promise((r) => setTimeout(r, floorMs - elapsed))
    }
    this.lastSendAt.set(chatId, Date.now())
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
