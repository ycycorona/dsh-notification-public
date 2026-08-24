import { describe, expect, it } from 'vitest'
import {
  classify,
  sessionTitleOf,
  type SessionEventView,
  type SessionView,
} from '../src/triggers/session-classifier.ts'

function session(overrides: Partial<SessionView['header']> = {}): SessionView {
  return {
    id: 'sess-1',
    header: { ...overrides },
  }
}

function event(type: string, seq: number, data: unknown, time = 1700000000000): SessionEventView {
  return { type, seq, time, data }
}

describe('session-classifier', () => {
  it('folds the last logged session title', () => {
    const events = [
      event('session/title', 1, { title: 'First title' }),
      event('user/message', 2, {}),
      event('session/title', 3, { title: 'Latest title' }),
    ]
    expect(sessionTitleOf({ ...session(), events })).toBe('Latest title')
  })

  it('returns undefined without a usable last title', () => {
    expect(sessionTitleOf(session())).toBeUndefined()
    expect(sessionTitleOf({ ...session(), events: [] })).toBeUndefined()
    expect(sessionTitleOf({
      ...session(),
      events: [
        event('session/title', 1, { title: 'Earlier title' }),
        event('session/title', 2, { title: '   ' }),
      ],
    })).toBeUndefined()
  })

  it('classifies approval/asked as approval-required', () => {
    const result = classify(session(), event('approval/asked', 1, { id: 'a1', toolName: 'shell_bash' }))
    expect(result).toMatchObject({ type: 'approval-required', sessionId: 'sess-1' })
    expect(result?.eventId).toBe('sess-1:1:approval/asked')
  })

  it('classifies the ask_user_question tool call as question-required', () => {
    const result = classify(session(), event('tool/call', 2, { turn: 1, name: 'ask_user_question' }))
    expect(result).toMatchObject({ type: 'question-required', turn: 1 })
  })

  it('ignores unrelated tool calls', () => {
    expect(classify(session(), event('tool/call', 2, { turn: 1, name: 'shell_bash' }))).toBeUndefined()
  })

  it('classifies a completed top-level turn as task-succeeded', () => {
    const result = classify(session(), event('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }))
    expect(result).toMatchObject({ type: 'task-succeeded', turn: 1, sessionId: 'sess-1' })
  })

  it('classifies an errored top-level turn as task-failed', () => {
    const result = classify(session(), event('turn/end', 3, { turn: 1, reason: { kind: 'error' } }))
    expect(result).toMatchObject({ type: 'task-failed', turn: 1 })
  })

  it('classifies a completed subagent turn via origin', () => {
    const result = classify(session({ origin: 'subagent' }), event('turn/end', 4, { turn: 2, reason: { kind: 'completed' } }))
    expect(result).toMatchObject({ type: 'subagent-finished', outcome: 'success', turn: 2 })
  })

  it('classifies an errored subagent turn via delegationDepth', () => {
    const result = classify(session({ delegationDepth: 1 }), event('turn/end', 4, { turn: 2, reason: { kind: 'error' } }))
    expect(result).toMatchObject({ type: 'subagent-finished', outcome: 'failure', turn: 2 })
  })

  it.each(['aborted', 'blocked', 'interrupted', 'max-tokens'])('silences turn/end reason %s', (kind) => {
    expect(classify(session(), event('turn/end', 5, { turn: 1, reason: { kind } }))).toBeUndefined()
  })

  it('silences unknown event types', () => {
    expect(classify(session(), event('assistant/message', 6, {}))).toBeUndefined()
  })
})
