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
}

export class EmailProvider implements NotificationProvider {
  readonly channel = 'email' as const
  private readonly config: EmailConfig

  constructor(options: EmailProviderOptions) {
    this.config = options.config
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
      const client = await SmtpClient.connect({
        host: this.config.host,
        port: this.config.port,
        secure: this.config.secure,
        user: this.config.user,
        password: this.config.password,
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
