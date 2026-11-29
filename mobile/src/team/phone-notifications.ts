import { useEffect, useRef } from 'react'
import { AppState, NativeModules } from 'react-native'
import * as Notifications from 'expo-notifications'
import { onPrefsChange, readPrefs, writePrefs } from '../store.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { t } from '../ui/i18n.ts'
import { useTeam } from './context.tsx'
import { messageNotification, pendingNotifications, selectNotifications, type PhoneNotification } from './notifications.ts'

const CHANNEL = 'dsbot-team-updates'
const linkService = NativeModules.DSBotPhoneLink as { setEnabled(enabled: boolean): void } | undefined

function createChannel() {
  return Notifications.setNotificationChannelAsync(CHANNEL, {
    name: t('Team updates'),
    importance: Notifications.AndroidImportance.DEFAULT,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
  })
}

export async function setPhoneNotifications(enabled: boolean): Promise<boolean> {
  if (enabled) {
    await createChannel()
    const permission = await Notifications.getPermissionsAsync()
    if (!permission.granted && !(await Notifications.requestPermissionsAsync()).granted) return false
  }
  await writePrefs({ notifications: enabled ? 'on' : 'off' })
  return true
}

export function usePhoneNotifications(hostId: string) {
  const { team, onFeed } = useTeam()
  const enabled = useRef(false)
  const pending = useRef<{ hostId: string; seen: Set<string> } | undefined>(undefined)

  useEffect(() => {
    let generation = 0
    const sync = async () => {
      const current = ++generation
      try {
        const prefs = await readPrefs()
        const allowed = prefs.notifications === 'on' && (await Notifications.getPermissionsAsync()).granted
        if (current !== generation) return
        enabled.current = allowed
        linkService?.setEnabled(allowed)
      } catch {
        if (current !== generation) return
        enabled.current = false
        linkService?.setEnabled(false)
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
      linkService?.setEnabled(false)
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
    for (const { title, body, target } of selected) {
      void Notifications.scheduleNotificationAsync({
        content: { title, body, data: { hostId, target } },
        trigger: { channelId: CHANNEL },
      }).catch(() => {})
    }
  }
  const delivery = useRef(deliver)
  delivery.current = deliver

  useEffect(() => {
    const seen = new Set<string>()
    return onFeed?.((event, data, boot) => {
      if (event !== 'notice') return
      const message = messageNotification(boot, data)
      if (message === undefined) return
      delivery.current([message], seen)
      seen.add(message.key)
      if (seen.size > 200) seen.delete(seen.values().next().value!)
    })
  }, [onFeed, hostId])

  useEffect(() => {
    if (team === null) return
    const events = pendingNotifications(team)
    if (pending.current?.hostId !== hostId) {
      pending.current = { hostId, seen: new Set(events.map(event => event.key)) }
      return
    }
    delivery.current(events, pending.current.seen)
    for (const event of events) pending.current.seen.add(event.key)
  }, [team, hostId])
}

export function notificationDestination(value: unknown): { hostId: string; target: ChatTarget } | undefined {
  const data = value as { hostId?: unknown; target?: { kind?: unknown; id?: unknown } } | null
  if (typeof data?.hostId !== 'string' || typeof data.target?.id !== 'string' || data.target.id === '') return undefined
  const { kind, id } = data.target
  if (kind !== 'bot' && kind !== 'room') return undefined
  return { hostId: data.hostId, target: { kind, id } }
}
