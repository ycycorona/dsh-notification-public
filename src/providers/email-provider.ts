/**
 * Email provider — SMTP (research §4.2).
 *
 * MVP uses the zero-dependency SMTP client. Future work can add a managed
 * email API (Resend/Postmark) transport behind the same provider interface.
 * Credentials (user/password) are passed from the `credentials` seam in the
 * harness integration; here they come from config.
 */
import type { EmailConfig } from '../core/config.ts'
import type {
  NotificationProvider,
  NotificationResult,
  PreparedDelivery,
} from '../core/types.ts'
import { SmtpClient, SmtpError } from './smtp-client.ts'

export interface EmailProviderOptions {
  readonly config: EmailConfig
  /**
   * Resolve a credential reference per send. When provided, `config.user` and
   * `config.password` are treated as reference names (not literal values) and
   * resolved immediately before connecting.
   */
  readonly resolveCredential?: (ref: string) => Promise<string | undefined>
}

export class EmailProvider implements NotificationProvider {
  readonly channel = 'email' as const
  private readonly config: EmailConfig
  private readonly resolveCredential?: (ref: string) => Promise<string | undefined>

  constructor(options: EmailProviderOptions) {
    this.config = options.config
    this.resolveCredential = options.resolveCredential
  }

  get available(): boolean {
    return this.config.host !== '' && this.config.to.length > 0
  }

  async deliver(delivery: PreparedDelivery): Promise<NotificationResult> {
    const to = delivery.target !== undefined ? [delivery.target] : this.config.to
    if (to.length === 0) {
      return { channel: 'email', ok: false, error: 'no email recipient configured' }
    }
    const subject = `${delivery.title}${delivery.correlationId !== undefined ? ` [${delivery.correlationId}]` : ''}`
    const text = `${delivery.body}\n\n— dsh-notification`
    try {
      let user = this.config.user
      let password = this.config.password
      if (this.resolveCredential !== undefined) {
        if (user !== undefined) user = await this.resolveCredential(user)
        if (password !== undefined) password = await this.resolveCredential(password)
      }
      const client = await SmtpClient.connect({
        host: this.config.host,
        port: this.config.port,
        secure: this.config.secure,
        user,
        password,
        startTls: !this.config.secure,
      })
      await client.sendMail({ from: this.config.from, to, subject, text })
      return { channel: 'email', ok: true }
    } catch (error) {
      const message = error instanceof SmtpError || error instanceof Error ? error.message : String(error)
      return { channel: 'email', ok: false, error: message }
    }
  }
}
