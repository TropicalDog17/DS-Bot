import type { TeamState } from '../connection.ts'
import { pendingItemsOf } from '../nav/pending.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { t } from '../ui/i18n.ts'

export function androidNotificationStatus(sdk: number, granted: boolean): 'Allowed' | 'Allow' | undefined {
  if (sdk < 33) return undefined
  return granted ? 'Allowed' : 'Allow'
}

export type NotificationTarget = ChatTarget | { kind: 'board'; id: string }

export interface PhoneNotification {
  key: string
  target: NotificationTarget
  title: string
  body: string
  own?: boolean
  cardKey?: string
}

export function messageNotification(boot: string, value: unknown): PhoneNotification | undefined {
  const notice = value as {
    kind?: string; seq?: number; botId?: string; roomId?: string
    name?: string; title?: string; text?: string; role?: string; own?: boolean; rootSeq?: number
  } | null
  if ((notice?.kind !== 'message' && notice?.kind !== 'group') || !Number.isSafeInteger(notice.seq)) return undefined
  const target: NotificationTarget = notice.kind === 'group'
    ? { kind: 'room', id: notice.roomId ?? '', ...(Number.isInteger(notice.rootSeq) ? { rootSeq: notice.rootSeq } : {}) }
    : { kind: 'bot', id: notice.botId ?? '' }
  if (typeof target.id !== 'string' || target.id === '') return undefined
  const title = notice.kind === 'group' ? notice.title : notice.name
  return {
    key: `notice:${boot}:${notice.seq}`,
    target,
    title: typeof title === 'string' && title !== '' ? title : 'DS Bot',
    body: typeof notice.text === 'string' && notice.text !== '' ? notice.text : t('New reply'),
    own: notice.own === true || notice.role === 'user',
  }
}

export function cardNotification(value: unknown): PhoneNotification | undefined {
  const notice = value as { key?: string; kind?: string; botId?: string; roomId?: string; name?: string; title?: string; text?: string; cardId?: string; rootSeq?: number } | null
  if (typeof notice?.key !== 'string' || typeof notice.kind !== 'string' || notice.kind === 'view') return undefined
  const target: NotificationTarget = notice.kind === 'board'
    ? { kind: 'board', id: notice.cardId ?? '' }
    : notice.roomId === undefined ? { kind: 'bot', id: notice.botId ?? '' } : { kind: 'room', id: notice.roomId, ...(Number.isInteger(notice.rootSeq) ? { rootSeq: notice.rootSeq } : {}) }
  if (target.id === '') return undefined
  return {
    key: notice.key, cardKey: notice.key, target, title: notice.title ?? notice.name ?? 'DS Bot',
    body: notice.kind === 'approval' ? t('A request needs your approval')
      : notice.kind === 'secret' ? t('A secret request needs your attention')
        : notice.text || t('A question needs your answer'),
  }
}

export function pendingNotifications(team: TeamState): PhoneNotification[] {
  return pendingItemsOf(team).flatMap(item => {
    const roomId = item.kind === 'approval' ? item.roomId : undefined
    const target: NotificationTarget = roomId ? { kind: 'room', id: roomId } : { kind: 'bot', id: item.botId }
    const bot = team.bots.find(entry => entry.id === item.botId)
    const room = team.rooms?.find(entry => entry.id === roomId)
    const title = room?.name ?? bot?.name ?? 'DS Bot'
    const body = item.kind === 'question' ? t('A question needs your answer')
      : item.kind === 'approval' ? t('A request needs your approval')
      : item.kind === 'secret' ? t('A secret request needs your attention')
      : undefined
    return body === undefined ? [] : [{ key: item.key, target, title, body }]
  })
}

export function selectNotifications(
  events: readonly PhoneNotification[],
  { enabled, background, seen }: {
    enabled: boolean
    background: boolean
    seen: ReadonlySet<string>
  },
): PhoneNotification[] {
  if (!enabled || !background) return []
  const added = new Set<string>()
  return events.filter(event => {
    if (event.own || seen.has(event.key) || added.has(event.key)) return false
    added.add(event.key)
    return true
  })
}

export interface NotificationSwitchState {
  /** The switch position: notifications are on only when the preference and the system both allow them. */
  on: boolean
  /** A preference still says on while the system blocks notifications, so it must be written back as off. */
  reset: boolean
}

// Android keeps the preference after the user revokes the permission in its settings,
// so the switch reads the system permission instead of the stale preference.
export function notificationSwitchState(preferredOn: boolean, allowed: boolean): NotificationSwitchState {
  return { on: preferredOn && allowed, reset: preferredOn && !allowed }
}

/** A permission hint stays on screen until Android allows notifications, so a resume cannot hide it. */
export function keepNotificationHint(hint: string | undefined, allowed: boolean): string | undefined {
  return allowed ? undefined : hint
}

/** The native phone-link service runs only for a paired, non-demo computer. */
export function phoneLinkActive(demo: boolean, computer: { hostDeviceId?: string } | null): boolean {
  return !demo && computer !== null
}

export interface NotificationEnableResult {
  on: boolean
  /** Shown under the switch when the system refuses the permission the user just asked for. */
  hint?: string
}

export function notificationEnableResult(allowed: boolean): NotificationEnableResult {
  return allowed
    ? { on: true }
    : { on: false, hint: t('Notifications are off for DS Bot. Allow notifications in Android settings to get updates in the background.') }
}
