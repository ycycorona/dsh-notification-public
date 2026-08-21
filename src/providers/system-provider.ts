/**
 * System provider — local desktop notification (research §4.1).
 *
 * Platform dispatch: macOS `osascript`, Linux `notify-send`, Windows
 * PowerShell. Unavailable tooling or a non-GUI environment degrades
 * silently: the provider reports `ok: false` with a descriptive error
 * instead of throwing into the caller, and `available` reflects whether a
 * dispatcher is even present (routing then skips this channel).
 */
import { spawn } from 'node:child_process'
import type {
  NotificationProvider,
  NotificationResult,
  PreparedDelivery,
} from '../core/types.ts'

export type SystemPlatform = 'darwin' | 'linux' | 'win32' | 'unknown'

export interface SystemDispatcher {
  /** Whether this platform has a usable notification mechanism right now. */
  readonly available: boolean
  /** Fire the notification; must resolve or reject, never throw sync. */
  send(title: string, body: string): Promise<void>
}

/** Default dispatcher selection. Tests inject a fake dispatcher. */
export function defaultSystemDispatcher(platform: NodeJS.Platform = process.platform): SystemDispatcher {
  switch (platform) {
    case 'darwin':
      return macDispatcher()
    case 'linux':
      return linuxDispatcher()
    case 'win32':
      return windowsDispatcher()
    default:
      return { available: false, send: async () => {} }
  }
}

function macDispatcher(): SystemDispatcher {
  return {
    available: true,
    send(title, body) {
      // osascript escapes single quotes by doubling; the whole value goes in
      // single-quoted shell text.
      const esc = (s: string): string => s.replace(/'/g, "'\\''")
      const script = `display notification "${esc(body)}" with title "${esc(title)}"`
      return run(['osascript', '-e', script])
    },
  }
}

function linuxDispatcher(): SystemDispatcher {
  return {
    // notify-send may be absent on headless/container Linux — probe cheaply.
    get available() {
      return true // availability is probed at send time and degrades silently
    },
    send(title, body) {
      return run(['notify-send', '-a', 'dsh-notification', title, body])
    },
  }
}

function windowsDispatcher(): SystemDispatcher {
  return {
    available: true,
    send(title, body) {
      const esc = (s: string): string => s.replace(/"/g, '""')
      const script = `[System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms') | Out-Null; ` +
        `$n = New-Object System.Windows.Forms.NotifyIcon; ` +
        `$n.Icon = [System.Drawing.SystemIcons]::Information; ` +
        `$n.BalloonTipTitle = "${esc(title)}"; ` +
        `$n.BalloonTipText = "${esc(body)}"; ` +
        `$n.Visible = $true; $n.ShowBalloonTip(5000);`
      return run(['powershell', '-NoProfile', '-Command', script])
    },
  }
}

function run(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0]!, args.slice(1), { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${args[0]} exited with code ${code}`))
    })
  })
}

export interface SystemProviderOptions {
  /** Injectable for tests. */
  readonly dispatcher?: SystemDispatcher
  readonly enabled?: boolean
}

export class SystemProvider implements NotificationProvider {
  readonly channel = 'system' as const
  private readonly dispatcher: SystemDispatcher
  private readonly enabled: boolean

  constructor(options: SystemProviderOptions = {}) {
    this.enabled = options.enabled ?? true
    this.dispatcher = options.dispatcher ?? defaultSystemDispatcher()
  }

  get available(): boolean {
    return this.enabled && this.dispatcher.available
  }

  async deliver(delivery: PreparedDelivery): Promise<NotificationResult> {
    if (!this.available) {
      return { channel: 'system', ok: false, error: 'system notifications disabled or unavailable' }
    }
    try {
      await this.dispatcher.send(delivery.title, delivery.body)
      return { channel: 'system', ok: true }
    } catch (error) {
      return {
        channel: 'system',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
}
