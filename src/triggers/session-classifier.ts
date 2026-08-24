/**
 * Session-event classifier: maps the durable `session/event` firehose to
 * normalized, privacy-safe notification events.
 *
 * The classifier is a pure function over structural views of the session seam.
 * It uses explicit structural contracts only — `approval/asked`, the
 * `ask_user_question` tool name, and `turn/end` reason — and never inspects
 * chat text, question content, approval arguments, or tool arguments.
 * @module dsh-notification/session-classifier
 */

/** Notification event kinds the classifier produces (privacy-safe, no content). */
export type SessionNotificationType =
  | 'approval-required'
  | 'question-required'
  | 'task-succeeded'
  | 'task-failed'
  | 'subagent-finished'

/** Normalized notification event, free of chat/question/approval/tool content. */
export interface SessionNotificationEvent {
  readonly type: SessionNotificationType
  /** The session whose log produced the event. */
  readonly sessionId: string
  /** Unix epoch milliseconds of the durable source event. */
  readonly occurredAt: number
  /** Turn number when the source event is turn-scoped. */
  readonly turn?: number
  /** Terminal outcome, present only for `subagent-finished`. */
  readonly outcome?: 'success' | 'failure'
  /** Stable identity `session-id:sequence:event-type` for coalescing/de-dupe. */
  readonly eventId: string
}

/** Structural view of the session a classified event belongs to. */
export interface SessionView {
  readonly id: string
  readonly header: {
    /** Marked on sessions created as a subagent child. */
    readonly origin?: 'subagent'
    /** Recursion depth for a subagent child. */
    readonly delegationDepth?: number
  }
  /** Durable events already appended to the live session. */
  readonly events?: readonly SessionEventView[]
}

/** Structural view of one durable session event. */
export interface SessionEventView {
  readonly type: string
  /** Monotonic sequence number within the session. */
  readonly seq: number
  /** Unix epoch milliseconds. */
  readonly time: number
  readonly data: unknown
}

/** Narrow data view for `turn/end`. */
interface TurnEndData {
  readonly turn: number
  readonly reason: { readonly kind: string }
}

/** Narrow data view for `tool/call`. */
interface ToolCallData {
  readonly turn: number
  readonly name: string
}

/** Narrow data view for `session/title`. */
interface SessionTitleData {
  readonly title: string
}

/** The model-facing tool name that asks the user a structured question. */
const ASK_USER_QUESTION_TOOL = 'ask_user_question'

/** Whether a session is a subagent child, from its durable header metadata. */
function isSubagent(session: SessionView): boolean {
  return session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0
}

/**
 * Fold the last logged session title without consulting another service.
 * @param session - the live session whose durable events are authoritative.
 * @returns the latest non-empty title, or `undefined` when none is available.
 */
export function sessionTitleOf(session: SessionView): string | undefined {
  const events = session.events
  if (events === undefined) return undefined

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'session/title') continue
    const title = (event.data as Partial<SessionTitleData> | undefined)?.title
    return typeof title === 'string' && title.trim().length > 0 ? title : undefined
  }
  return undefined
}

/**
 * Classify one durable session event into a notification event, or `undefined`
 * when the event does not warrant a notification.
 * @param session - the session whose log grew.
 * @param event - the appended event, exactly as recorded.
 * @returns a normalized notification event, or `undefined` for a silent event.
 */
export function classify(session: SessionView, event: SessionEventView): SessionNotificationEvent | undefined {
  const base = {
    sessionId: session.id,
    occurredAt: event.time,
    eventId: `${session.id}:${event.seq}:${event.type}`,
  }

  switch (event.type) {
    case 'approval/asked':
      return { ...base, type: 'approval-required' }

    case 'tool/call': {
      const data = event.data as ToolCallData
      if (data?.name !== ASK_USER_QUESTION_TOOL) return undefined
      return { ...base, type: 'question-required', turn: data.turn }
    }

    case 'turn/end': {
      const data = event.data as TurnEndData
      const kind = data?.reason?.kind
      switch (kind) {
        case 'completed':
        case 'error': {
          const outcome: 'success' | 'failure' = kind === 'error' ? 'failure' : 'success'
          if (isSubagent(session)) {
            return { ...base, type: 'subagent-finished', turn: data.turn, outcome }
          }
          return {
            ...base,
            type: kind === 'error' ? 'task-failed' : 'task-succeeded',
            turn: data.turn,
          }
        }
        // max-tokens is deliberately silent: a truncated reply is not a
        // completed answer. Cancellation, blocking, and crash-orphan markers
        // are not actionable completion states.
        case 'max-tokens':
        case 'aborted':
        case 'blocked':
        case 'interrupted':
        default:
          return undefined
      }
    }

    default:
      return undefined
  }
}
