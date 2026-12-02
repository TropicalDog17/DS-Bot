import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { FeedHandler } from './link.ts'

const testModule = new URL(import.meta.url).href
let usePhoneNotifications: typeof import('./phone-notifications.ts').usePhoneNotifications
let hooks: ReturnType<typeof registerHooks>

const mockExports = (names: string[], scope = '') => names.map(name =>
  `export const ${name} = (...args) => globalThis.phoneNotificationTest${scope}.${name}(...args)`,
).join('\n')

before(async () => {
  const modules = new Map([
    ['react', mockExports(['useEffect', 'useRef'])],
    ['react-native', `export const AppState = { currentState: 'background', addEventListener: () => ({ remove() {} }) }; export const NativeModules = {}`],
    ['expo-notifications', mockExports([
      'cancelScheduledNotificationAsync', 'dismissNotificationAsync', 'getAllScheduledNotificationsAsync', 'getPermissionsAsync',
      'getPresentedNotificationsAsync', 'scheduleNotificationAsync', 'setNotificationHandler',
    ], '.notifications')],
    ['../store.ts', `export const readPrefs = async () => ({ notifications: 'on' }); export const onPrefsChange = () => () => {}; export const writePrefs = async () => {}`],
    ['../ui/i18n.ts', 'export const t = text => text'],
    ['./context.tsx', mockExports(['useTeam'])],
  ])
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== testModule && modules.has(specifier)) return { url: `mock:phone-notification:${specifier}`, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      const source = modules.get(url.replace(/^mock:phone-notification:/, ''))
      return source === undefined ? nextLoad(url, context) : { format: 'module', source, shortCircuit: true }
    },
  })
  ;({ usePhoneNotifications } = await import('./phone-notifications.ts'))
})

after(() => {
  hooks.deregister()
  Reflect.deleteProperty(globalThis, 'phoneNotificationTest')
})

const request = (hostId: string, cardKey?: string) => ({ content: { data: { hostId, cardKey } } })

function mount(t: TestContext) {
  const cleanups: (() => void)[] = []
  const cancelled: string[] = []
  const dismissed: string[] = []
  const scheduled: string[] = []
  const scheduling = Promise.withResolvers<string>()
  const presented: { request: { identifier?: string; content: { data: Record<string, unknown> } } }[] = []
  const pending: ReturnType<typeof request>[] = []
  let feed: FeedHandler | undefined
  const team: { openCardKeys?: string[] } = {}
  Reflect.set(globalThis, 'phoneNotificationTest', {
    useEffect(run: () => void | (() => void)) {
      const cleanup = run()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    useRef<T>(value: T) { return { current: value } },
    notifications: {
      async cancelScheduledNotificationAsync(id: string) { cancelled.push(id) },
      async dismissNotificationAsync(id: string) { dismissed.push(id) },
      async getAllScheduledNotificationsAsync() { return pending },
      async getPermissionsAsync() { return { granted: true } },
      async getPresentedNotificationsAsync() { return presented },
      scheduleNotificationAsync({ identifier }: { identifier: string }) { scheduled.push(identifier); return scheduling.promise },
      setNotificationHandler() {},
    },
    useTeam: () => ({ team, onFeed(listener: FeedHandler) { feed = listener; return () => { feed = undefined } } }),
  })
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  return {
    team, presented, pending, cancelled, dismissed, scheduled, scheduling,
    emit: (event: string, data: unknown) => feed?.(event, data, 'boot'),
  }
}

test('card.closed withdraws a phone notification even if scheduling is still in flight', async (t) => {
  const device = mount(t)
  usePhoneNotifications('host')
  await setImmediate()
  device.emit('notice', { key: 'q:launch', kind: 'question', botId: 'writer', text: 'Ship?' })
  const id = 'dsbot:host:q:launch'
  assert.deepEqual(device.scheduled, [id])
  device.emit('card.closed', { key: 'q:launch' })
  assert.deepEqual(device.cancelled, [id])
  assert.deepEqual(device.dismissed, [id])
  device.scheduling.resolve(id)
  await setImmediate()
  assert.deepEqual(device.cancelled, [id, id])
  assert.deepEqual(device.dismissed, [id, id])
})

test('the openCardKeys snapshot withdraws stale presented and scheduled cards for this host', async (t) => {
  const device = mount(t)
  device.team.openCardKeys = ['a:open']
  device.presented.push({ request: request('host', 'q:closed') }, { request: request('other', 'q:foreign') })
  device.pending.push(request('host', 'b:closed'), request('host', 'a:open'), request('host'))
  usePhoneNotifications('host')
  await setImmediate()
  assert.deepEqual(device.cancelled, ['dsbot:host:q:closed', 'dsbot:host:b:closed'])
  assert.deepEqual(device.dismissed, device.cancelled)
})

test('writing in a chat anywhere withdraws that chat\'s message notifications and leaves cards and other chats', async (t) => {
  const device = mount(t)
  const shown = (identifier: string, data: Record<string, unknown>) => ({ request: { identifier, content: { data: { hostId: 'host', ...data } } } })
  device.presented.push(
    shown('m1', { target: { kind: 'bot', id: 'writer' } }),
    shown('m2', { target: { kind: 'bot', id: 'scout' } }),
    shown('dsbot:host:q:ask', { target: { kind: 'bot', id: 'writer' }, cardKey: 'q:ask' }),
    shown('m3', { target: { kind: 'room', id: 'ops', rootSeq: 4 } }),
    { request: { identifier: 'm4', content: { data: { hostId: 'other', target: { kind: 'bot', id: 'writer' } } } } },
  )
  usePhoneNotifications('host')
  await setImmediate()
  device.emit('message', { botId: 'writer', sessionId: 'writer', item: { kind: 'assistant' } })
  device.emit('message', { botId: 'writer', sessionId: 'writer', item: { kind: 'user' } })
  await setImmediate()
  assert.deepEqual(device.dismissed, ['m1'])
  device.emit('room.line', { roomId: 'ops', line: { who: 'Writer', botId: 'writer', text: 'done' } })
  device.emit('thread.line', { roomId: 'ops', line: { who: 'User', text: 'thanks' } })
  await setImmediate()
  assert.deepEqual(device.dismissed, ['m1', 'm3'])
  assert.deepEqual(device.cancelled, device.dismissed)
})
