/**
 * Minimal SMTP client (RFC 5321) over node:net/node:tls — zero dependencies.
 *
 * Chosen over adding a stale SMTP package: SMTP is a stable external protocol
 * constant (research §4.2) and the project's convention prefers maintained deps
 * that delete owned code — no maintained dependency exists that we'd rather
 * own here. Supports plain SMTP, AUTH LOGIN, and STARTTLS upgrade.
 */
import { connect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { Socket } from 'node:net'

export interface SmtpMessage {
  readonly from: string
  readonly to: readonly string[]
  readonly subject: string
  readonly text: string
}

export interface SmtpTransportOptions {
  readonly host: string
  readonly port: number
  /** true = TLS from the first byte (465); false = plain + optional STARTTLS. */
  readonly secure: boolean
  readonly user?: string
  readonly password?: string
  /** Use STARTTLS upgrade when the server advertises it (587/25). */
  readonly startTls?: boolean
  readonly connectTimeoutMs?: number
}

export class SmtpError extends Error {}

interface SmtpReply {
  readonly code: number
  readonly lines: readonly string[]
}

/** One SMTP conversation. Not pooled: notification volume is low. */
export class SmtpClient {
  private socket: Socket | undefined
  private buffer = ''
  private failed: Error | undefined
  private pendingReply: Array<{ resolve: (r: SmtpReply) => void; reject: (e: Error) => void }> = []

  private constructor(private readonly options: SmtpTransportOptions) {}

  static connect(options: SmtpTransportOptions): Promise<SmtpClient> {
    return new Promise((resolve, reject) => {
      const client = new SmtpClient(options)
      const sock = options.secure
        ? tlsConnect({ host: options.host, port: options.port, servername: options.host })
        : connect({ host: options.host, port: options.port })
      sock.setEncoding('utf8')
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new SmtpError(`SMTP connect to ${options.host}:${options.port} timed out`))
      }, options.connectTimeoutMs ?? 10_000)
      sock.once('connect', () => {
        clearTimeout(timer)
        client.socket = sock
        sock.on('data', (chunk) => client.onData(chunk))
        sock.on('error', (err) => client.fail(err instanceof Error ? err : new SmtpError(String(err))))
        sock.on('close', () => client.fail(new SmtpError('SMTP connection closed')))
        resolve(client)
      })
      sock.once('error', (err) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new SmtpError(String(err)))
      })
    })
  }

  private upgradeToTls(): Promise<void> {
    return new Promise((resolve, reject) => {
      const plain = this.socket
      if (plain === undefined) {
        reject(new SmtpError('no socket to upgrade'))
        return
      }
      const secure = tlsConnect({ socket: plain, servername: this.options.host })
      secure.setEncoding('utf8')
      this.socket = secure
      secure.on('data', (chunk) => this.onData(chunk))
      secure.on('error', (err) => this.fail(err instanceof Error ? err : new SmtpError(String(err))))
      secure.on('close', () => this.fail(new SmtpError('SMTP TLS connection closed')))
      secure.once('secureConnect', () => resolve())
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '')
      this.buffer = this.buffer.slice(idx + 1)
      const m = /^(\d{3})([ -])(.*)$/.exec(line)
      if (m === null) continue
      const code = Number(m[1]!)
      if (m[2] === ' ') {
        this.settle({ code, lines: [line] })
      }
    }
  }

  private settle(reply: SmtpReply): void {
    const waiter = this.pendingReply.shift()
    if (waiter !== undefined) waiter.resolve(reply)
  }

  private fail(err: Error): void {
    if (this.failed !== undefined) return
    this.failed = err
    for (const waiter of this.pendingReply.splice(0)) waiter.reject(err)
    this.socket?.destroy()
  }

  private awaitReply(): Promise<SmtpReply> {
    if (this.failed !== undefined) return Promise.reject(this.failed)
    return new Promise<SmtpReply>((resolve, reject) => {
      this.pendingReply.push({ resolve, reject })
    })
  }

  private send(line: string): void {
    if (this.socket === undefined) throw new SmtpError('no socket')
    this.socket.write(line + '\r\n')
  }

  private async expect(codes: readonly number[]): Promise<SmtpReply> {
    const reply = await this.awaitReply()
    if (!codes.includes(reply.code)) {
      throw new SmtpError(`SMTP unexpected reply ${reply.code}: ${reply.lines.join(' ')}`)
    }
    return reply
  }

  async sendMail(message: SmtpMessage): Promise<void> {
    if (message.to.length === 0) throw new SmtpError('no recipients')
    try {
      await this.expect([220])
      this.send(`EHLO ${this.options.host}`)
      const ehlo = await this.expect([250])
      const advertised = ehlo.lines.join('\n').toLowerCase()

      if (this.options.startTls && !this.options.secure && advertised.includes('starttls')) {
        this.send('STARTTLS')
        await this.expect([220])
        await this.upgradeToTls()
        this.send(`EHLO ${this.options.host}`)
        await this.expect([250])
      }

      if (this.options.user !== undefined && this.options.password !== undefined) {
        this.send('AUTH LOGIN')
        await this.expect([334])
        this.send(Buffer.from(this.options.user, 'utf8').toString('base64'))
        await this.expect([334])
        this.send(Buffer.from(this.options.password, 'utf8').toString('base64'))
        await this.expect([235])
      }

      this.send(`MAIL FROM:<${message.from}>`)
      await this.expect([250])
      for (const rcpt of message.to) {
        this.send(`RCPT TO:<${rcpt}>`)
        await this.expect([250, 251])
      }
      this.send('DATA')
      await this.expect([354])

      const crlf = (s: string): string => s.replace(/\r?\n/g, '\r\n')
      const payload = [
        `From: <${message.from}>`,
        `To: ${message.to.map((t) => `<${t}>`).join(', ')}`,
        `Subject: ${encodeHeader(message.subject)}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        crlf(message.text),
      ].join('\r\n')

      const stuffed = payload
        .split('\r\n')
        .map((l) => (l.startsWith('.') ? '.' + l : l))
        .join('\r\n')
      this.send(stuffed + '\r\n.')
      await this.expect([250])

      this.send('QUIT')
      await this.expect([221])
    } finally {
      this.socket?.destroy()
    }
  }
}

/** RFC 2047-style UTF-8 base64 header encoding for non-ASCII subjects. */
function encodeHeader(value: string): string {
  if (/^[\x00-\x7f]*$/.test(value)) return value
  const b64 = Buffer.from(value, 'utf8').toString('base64')
  return `=?UTF-8?B?${b64}?=`
}
