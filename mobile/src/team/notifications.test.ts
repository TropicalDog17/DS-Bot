import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TeamState } from '../connection.ts'
import { androidNotificationStatus, keepNotificationHint, messageNotification, notificationEnableResult, notificationSwitchState, pendingNotifications, phoneLinkActive, selectNotifications } from './notifications.ts'

test('androidNotificationStatus reports runtime state on API 33+ and avoids misreporting below API 33', () => {
  // Below API 33 there is no POST_NOTIFICATIONS runtime permission, so system-disabled
  // notifications cannot be read via PermissionsAndroid and must not claim "Allowed".
  assert.equal(androidNotificationStatus(31, true), undefined)
  assert.equal(androidNotificationStatus(32, false), undefined)
  assert.equal(androidNotificationStatus(33, false), 'Allow')
  assert.equal(androidNotificationStatus(36, true), 'Allowed')
})

const botReply = { seq: 1, kind: 'message', botId: 'writer', name: 'Writer', text: 'Draft ready' }
const roomReply = { seq: 2, kind: 'group', botId: 'writer', roomId: 'launch', title: 'Launch', text: 'Review ready' }
const background = { enabled: true, background: true, seen: new Set<string>() }

test('new replies, questions, answerable approvals and pending secret requests notify in the background', () => {
  const team: TeamState = {
    revision: 1,
    bots: [{ id: 'writer', name: 'Writer', sessionId: 'session' }],
    rooms: [{ id: 'launch', name: 'Launch', members: ['writer'] }],
    questions: { session: { id: 'question', question: 'Ship the draft?' } },
    work: { approvals: [
      { id: 'allow', sessionId: 'session', botId: 'writer', roomId: 'launch', tool: 'publish', reason: '' },
      { id: 'read-only', sessionId: 'session', botId: 'writer', tool: 'publish', reason: '', answerable: false },
    ] },
    secretRequests: { writer: [
      { id: 'request', name: 'Private name', status: 'pending' },
      { id: 'settled', status: 'allowed' },
    ] },
  }
  const events = [messageNotification('boot', botReply)!, messageNotification('boot', roomReply)!, ...pendingNotifications(team)]
  assert.deepEqual(selectNotifications(events, background).map(({ key, target, title, body }) => [key, target, title, body]), [
    ['notice:boot:1', { kind: 'bot', id: 'writer' }, 'Writer', 'Draft ready'],
    ['notice:boot:2', { kind: 'room', id: 'launch' }, 'Launch', 'Review ready'],
    ['q-question', { kind: 'bot', id: 'writer' }, 'Writer', 'A question needs your answer'],
    ['a-allow', { kind: 'room', id: 'launch' }, 'Launch', 'A request needs your approval'],
    ['s-request', { kind: 'bot', id: 'writer' }, 'Writer', 'A secret request needs your attention'],
  ])
})

test('foreground and disabled suppress notifications', () => {
  const bot = messageNotification('boot', botReply)!
  const room = messageNotification('boot', roomReply)!
  assert.deepEqual(selectNotifications([bot, room], { ...background, background: false }), [])
  assert.deepEqual(selectNotifications([bot, room], { ...background, enabled: false }), [])
})

test('duplicate notices and user messages are suppressed while a new boot can reuse a sequence', () => {
  const msg = messageNotification('boot', botReply)!
  const newBoot = messageNotification('new-boot', botReply)!
  const user = messageNotification('boot', { ...roomReply, role: 'user' })!
  const own = messageNotification('boot', { ...roomReply, seq: 3, own: true })!
  assert.deepEqual(selectNotifications([msg, msg, user, own, newBoot], background), [msg, newBoot])
  assert.deepEqual(selectNotifications([msg, newBoot], { ...background, seen: new Set([msg.key]) }), [newBoot])
  assert.equal(messageNotification('boot', { ...botReply, kind: 'done' }), undefined)
  assert.equal(messageNotification('boot', { ...roomReply, roomId: '' }), undefined)
})

test('a permission revoked in Android settings turns the switch off and clears the preference', () => {
  assert.deepEqual(notificationSwitchState(true, false), { on: false, reset: true })
  assert.deepEqual(notificationSwitchState(false, false), { on: false, reset: false })
  assert.deepEqual(notificationSwitchState(true, true), { on: true, reset: false })
})

test('turning the switch on after refusing the permission stays off and explains how to allow it', () => {
  assert.deepEqual(notificationEnableResult(false), {
    on: false,
    hint: 'Notifications are off for DS Bot. Allow notifications in Android settings to get updates in the background.',
  })
  assert.deepEqual(notificationEnableResult(true), { on: true })
})

test('the phone link runs only for a paired computer outside demo mode', () => {
  const computer = { hostDeviceId: 'host' }
  assert.equal(phoneLinkActive(true, computer), false)
  assert.equal(phoneLinkActive(false, null), false)
  assert.equal(phoneLinkActive(false, computer), true)
})

test('a permission hint survives a resume until Android allows notifications', () => {
  assert.equal(keepNotificationHint('Allow notifications in Android settings', false), 'Allow notifications in Android settings')
  assert.equal(keepNotificationHint('Allow notifications in Android settings', true), undefined)
})
