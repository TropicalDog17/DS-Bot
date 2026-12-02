import { useEffect, useRef } from 'react'
import { AppState, NativeModules } from 'react-native'
import * as Notifications from 'expo-notifications'
import { onPrefsChange, readPrefs, writePrefs } from '../store.ts'
import { t } from '../ui/i18n.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { useTeam } from './context.tsx'
import {
  cardNotification, chatReadBy, messageNotification, notificationSwitchState, selectNotifications, type PhoneNotification, type NotificationTarget,
} from './notifications.ts'

const CHANNEL = 'dsbot-team-updates'
const linkService = NativeModules.DSBotPhoneLink as { setEnabled(enabled: boolean): void } | undefined

function setLink(enabled: boolean, linked: boolean) {
  linkService?.setEnabled(enabled && linked)
}

function createChannel() {
  return Notifications.setNotificationChannelAsync(CHANNEL, {
    name: t('Team updates'),
    importance: Notifications.AndroidImportance.DEFAULT,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
  })
}

async function notificationsAllowed(): Promise<boolean> {
  return (await Notifications.getPermissionsAsync()).granted
}

export interface PhoneNotificationAccess {
  /** The Settings switch: the preference is on and the system allows notifications. */
  on: boolean
  /** The system allows notifications, whatever the preference says. */
  allowed: boolean
}

// Settings and the app's resume both call this, so a permission revoked in Android
// settings turns the switch off, clears the stale preference and stops the service.
export async function syncPhoneNotifications(linked: boolean): Promise<PhoneNotificationAccess> {
  const allowed = await notificationsAllowed()
  const { on, reset } = notificationSwitchState((await readPrefs()).notifications === 'on', allowed)
  if (reset) {
    await writePrefs({ notifications: 'off' })
    setLink(false, linked)
  }
  return { on, allowed }
}

export async function setPhoneNotifications(enabled: boolean, linked: boolean): Promise<boolean> {
  if (enabled) {
    await createChannel()
    if (!(await notificationsAllowed()) && !(await Notifications.requestPermissionsAsync()).granted) {
      await writePrefs({ notifications: 'off' })
      setLink(false, linked)
      return false
    }
  }
  await writePrefs({ notifications: enabled ? 'on' : 'off' })
  setLink(enabled, linked)
  return true
}

export function usePhoneNotifications(hostId: string) {
  const { team, onFeed } = useTeam()
  const enabled = useRef(false)
  const closed = useRef(new Set<string>())
  const withdrawId = async (id: string) => {
    await Promise.allSettled([
      Notifications.cancelScheduledNotificationAsync(id),
      Notifications.dismissNotificationAsync(id),
    ])
  }
  const withdraw = (key: string) => withdrawId(`dsbot:${hostId}:${key}`)
  const withdrawRead = async (chat: ChatTarget) => {
    const requests = await Promise.all([
      Notifications.getPresentedNotificationsAsync().then(items => items.map(item => item.request)),
      Notifications.getAllScheduledNotificationsAsync(),
    ]).then(groups => groups.flat()).catch(() => [])
    for (const request of requests) {
      const { hostId: owner, cardKey, target } = (request.content.data ?? {}) as { hostId?: unknown; cardKey?: unknown; target?: { kind?: unknown; id?: unknown } }
      if (owner === hostId && cardKey === undefined && target?.kind === chat.kind && target.id === chat.id) void withdrawId(request.identifier)
    }
  }

  useEffect(() => {
    let generation = 0
    const sync = async () => {
      const current = ++generation
      try {
        // ShellB mounts this hook only for a paired, non-demo computer.
        const { on } = await syncPhoneNotifications(true)
        if (current !== generation) return
        enabled.current = on
        setLink(on, true)
      } catch {
        if (current !== generation) return
        enabled.current = false
        setLink(false, true)
      }
    }
    void sync()
    const unsubscribe = onPrefsChange(() => void sync())
    const appState = AppState.addEventListener('change', state => { if (state === 'active') void sync() })
    return () => {
      generation += 1
      unsubscribe()
      appState.remove()
      enabled.current = false
      setLink(false, true)
    }
  }, [])

  useEffect(() => {
    Notifications.setNotificationHandler({
      handleNotification: async () => {
        const show = enabled.current && AppState.currentState === 'background'
        return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false }
      },
    })
    return () => Notifications.setNotificationHandler(null)
  }, [])

  const deliver = (events: PhoneNotification[], seen: ReadonlySet<string>) => {
    const selected = selectNotifications(events, {
      enabled: enabled.current, background: AppState.currentState === 'background', seen,
    })
    for (const { title, body, target, cardKey } of selected) {
      if (cardKey !== undefined && closed.current.has(cardKey)) continue
      void Notifications.scheduleNotificationAsync({
        ...(cardKey === undefined ? {} : { identifier: `dsbot:${hostId}:${cardKey}` }),
        content: { title, body, data: { hostId, target, ...(cardKey === undefined ? {} : { cardKey }) } },
        trigger: { channelId: CHANNEL },
      }).then(() => {
        if (cardKey !== undefined && closed.current.has(cardKey)) void withdraw(cardKey)
      }).catch(() => {})
    }
  }
  const delivery = useRef(deliver)
  delivery.current = deliver

  useEffect(() => {
    const seen = new Set<string>()
    closed.current.clear()
    return onFeed?.((event, data, boot) => {
      if (event === 'card.closed' && typeof data?.key === 'string') {
        closed.current.add(data.key)
        if (closed.current.size > 500) closed.current.delete(closed.current.values().next().value!)
        void withdraw(data.key)
        return
      }
      const read = chatReadBy(event, data)
      if (read !== undefined) {
        void withdrawRead(read)
        return
      }
      if (event !== 'notice') return
      const message = cardNotification(data) ?? messageNotification(boot, data)
      if (message === undefined) return
      delivery.current([message], seen)
      seen.add(message.key)
      if (seen.size > 200) seen.delete(seen.values().next().value!)
    })
  }, [onFeed, hostId])

  useEffect(() => {
    if (team?.openCardKeys === undefined) return
    const open = new Set(team.openCardKeys)
    void Promise.all([
      Notifications.getPresentedNotificationsAsync().then(items => items.map(item => item.request)),
      Notifications.getAllScheduledNotificationsAsync(),
    ]).then(groups => {
      for (const request of groups.flat()) {
        const { hostId: owner, cardKey } = request.content.data ?? {}
        if (owner === hostId && typeof cardKey === 'string' && !open.has(cardKey)) void withdraw(cardKey)
      }
    }).catch(() => {})
  }, [team?.openCardKeys, hostId])
}

export function notificationDestination(value: unknown): { hostId: string; target: NotificationTarget } | undefined {
  const data = value as { hostId?: unknown; target?: { kind?: unknown; id?: unknown; rootSeq?: unknown } } | null
  if (typeof data?.hostId !== 'string' || typeof data.target?.id !== 'string' || data.target.id === '') return undefined
  const { kind, id } = data.target
  if (kind !== 'bot' && kind !== 'room' && kind !== 'board') return undefined
  const root = data.target?.rootSeq
  if (kind === 'room' && typeof root === 'number' && Number.isInteger(root)) return { hostId: data.hostId, target: { kind, id, rootSeq: root } }
  return { hostId: data.hostId, target: { kind, id } }
}
