import { createElement as h, useEffect, useState } from 'react'
import { Switch } from './bot-settings.ts'
import { t } from './i18n.ts'
import { NOTIFY_KEY, badgeOf, noticeText, notificationRows, readNotifyPrefs, writeNotifyPrefs } from './notify.ts'

const shellNotify = notice => Promise.resolve(bridge()?.notify?.(notice)).catch(() => {})
const bridge = () => (typeof window === 'undefined' ? undefined : (window as any).dsBotApp)
const prefsNow = () => readNotifyPrefs(typeof localStorage === 'undefined' ? null : localStorage.getItem(NOTIFY_KEY))
const savePrefs = (next) => {
  try { localStorage.setItem(NOTIFY_KEY, JSON.stringify(next)) } catch {}
  return next
}

const listeners = new Set<() => void>()
let current = prefsNow()
export function useNotifyPrefs() {
  const [, bump] = useState(0)
  useEffect(() => {
    const run = () => bump(value => value + 1)
    listeners.add(run)
    return () => { listeners.delete(run) }
  }, [])
  return current
}
export function changeNotify(change) {
  current = savePrefs(writeNotifyPrefs(current, change))
  for (const run of listeners) run()
  return current
}

export function NotificationWatcher({ useSessions, useSessionStatus, useRoster, useWork, actions }) {
  const work = useWork(value => value)
  const roster = useRoster(value => value)
  const statuses = useSessionStatus(map => map)
  const viewing = useSessions(list => (Object.values(list.byId) as any[]).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)
  useEffect(() => {
    const shell = bridge()
    shell?.onOpenSession?.((sessionId) => { actions.openSession?.(sessionId) })
    return undefined
  }, [])
  useEffect(() => {
    bridge()?.setBadge?.(badgeOf(notificationRows({ statuses, roster, approvals: work.approvals })))
  }, [statuses, roster, work])
  useEffect(() => actions.onSurfaceEvent((event, data) => {
    if (!data.push?.includes('web')) return
    const kind = event === 'card.open' ? 'question'
      : event === 'reply' || ((event === 'room.line' || event === 'thread.line') && data.line?.kind === undefined && data.botId !== undefined)
        ? 'reply' : undefined
    if (kind === undefined) return
    const chat = roster.roomsById?.[data.roomId] ?? roster.byId?.[data.botId]
    if (chat === undefined) return
    const prefs = prefsNow()
    if (!prefs.enabled || prefs.muted[chat.id] === true) return
    const focused = document.hasFocus?.() !== false && document.visibilityState !== 'hidden'
    if (focused && (viewing === data.sessionId || viewing === chat.sessionId)) return
    void shellNotify({ sessionId: chat.id, ...noticeText({ title: chat.name, kind }) })
  }), [actions, viewing, roster])
  return null
}

export function NotificationsRow() {
  const prefs = useNotifyPrefs()
  const [permission, setPermission] = useState(undefined)
  useEffect(() => {
    let stopped = false
    void Promise.resolve(bridge()?.notifyStatus?.()).then((value) => { if (!stopped) setPermission(value) }).catch(() => {})
    return () => { stopped = true }
  }, [])
  const denied = permission === 'denied'
  return h('div', { className: 'bt-set-row' },
    h('div', { className: 'bt-set-copy' },
      h('span', null, t('Notifications')),
      h('span', { className: 'bt-set-hint' }, t('Tell me when a Bot answers while I am looking elsewhere.')),
      denied ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('System notifications are turned off for DS Bot. Unread marks still show them.')) : null),
    h('div', { className: 'bt-set-control' }, h(Switch, {
      label: t('Notifications'), on: prefs.enabled === true,
      onChange: next => changeNotify({ enabled: next }),
    })))
}

export function isMuted(id) {
  return prefsNow().muted[id] === true
}
export function toggleMuted(id) {
  return changeNotify({ mute: { id, on: !isMuted(id) } })
}
