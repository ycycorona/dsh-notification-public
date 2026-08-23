import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'

const root = fileURLToPath(new URL('..', import.meta.url))

interface Manifest {
  dsh?: { bundle?: { patch?: string } }
  exports?: Record<string, unknown>
}

interface PatchEntry {
  insert?: Array<{ id?: string; name?: string }>
}

function manifest(): Manifest {
  return JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as Manifest
}

describe('dsh-notification bundle', () => {
  it('declares a parseable patch through dsh.bundle.patch', () => {
    expect(manifest().dsh?.bundle?.patch).toBe('./cordis.patch.yml')

    const parsed = yaml.load(
      readFileSync(`${root}/cordis.patch.yml`, 'utf8'),
    ) as PatchEntry[]
    expect(Array.isArray(parsed)).toBe(true)

    const rows = parsed.flatMap((patch) => patch.insert ?? [])
    expect(rows.map((row) => row.id)).toEqual(['notifications', 'notification-triggers', 'notification-session-trigger'])
    expect(rows.find((row) => row.id === 'notifications')?.name).toBe('dsh-notification/notification-local')
    expect(rows.find((row) => row.id === 'notification-triggers')?.name).toBe('dsh-notification/notification-triggers')
    expect(rows.find((row) => row.id === 'notification-session-trigger')?.name).toBe('dsh-notification/notification-session-trigger')
  })

  it('exports the plugin subpaths the patch references', () => {
    const exports = manifest().exports ?? {}
    expect(exports).toHaveProperty('./notification-local')
    expect(exports).toHaveProperty('./notification-triggers')
    expect(exports).toHaveProperty('./notification-session-trigger')
    expect(exports).toHaveProperty('./cordis.patch.yml')
  })
})
