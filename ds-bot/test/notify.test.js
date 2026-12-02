import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NOTIFY_KEY, badgeOf, noticeText, notificationRows, notificationKind, readNotifyPrefs, writeNotifyPrefs } from '../src/client/notify.ts'

const base = { enabled: true, muted: false, viewing: false, focused: false }
const reply = { event: 'reply', data: { push: ['web'] } }

test('a routed reply notifies only when the conversation is not being watched', () => {
  assert.equal(notificationKind({ ...base, ...reply }), 'reply')
  assert.equal(notificationKind({ ...base, ...reply, viewing: true, focused: true }), undefined)
  assert.equal(notificationKind({ ...base, ...reply, viewing: true }), 'reply')
})

test('the web adapter honors the push destination for questions and replies', () => {
  assert.equal(notificationKind({ ...base, event: 'card.open', data: { push: ['web', 'phone'], roomId: 'room' } }), 'question')
  assert.equal(notificationKind({ ...base, event: 'card.open', data: { push: ['phone'] } }), undefined)
  assert.equal(notificationKind({ ...base, event: 'reply', data: { push: ['im'] } }), undefined)
})

test('the web adapter can notify for a thread reply and ignores a user line', () => {
  const event = 'thread.line'
  assert.equal(notificationKind({ ...base, event, data: { push: ['web'], botId: 'bot' } }), 'reply')
  assert.equal(notificationKind({ ...base, event, data: { push: ['web'] } }), undefined)
})

test('the switches and the mute win over the event', () => {
  assert.equal(notificationKind({ ...base, ...reply, enabled: false }), undefined)
  assert.equal(notificationKind({ ...base, ...reply, muted: true }), undefined)
})

test('what goes out is the name and one line', () => {
  assert.deepEqual(noticeText({ title: 'Writer', kind: 'reply' }), { title: 'Writer', body: 'A new reply is waiting' })
  assert.deepEqual(noticeText({ title: 'Ops', kind: 'question' }), { title: 'Ops', body: 'Waiting for your answer' })
  assert.equal(noticeText({ title: '   ', kind: 'reply' }).title, 'DS Bot')
  assert.equal(noticeText({ title: 'x'.repeat(200), kind: 'reply' }).title.length, 60)
})

test('the switches default to on with nothing muted, and survive bad storage', () => {
  assert.deepEqual(readNotifyPrefs(null), { enabled: true, muted: {} })
  assert.deepEqual(readNotifyPrefs('not json'), { enabled: true, muted: {} })
  assert.deepEqual(readNotifyPrefs('{"enabled":false,"muted":{"s-1":true,"s-2":false}}'), { enabled: false, muted: { 's-1': true } })
  const off = writeNotifyPrefs({ enabled: true, muted: {} }, { enabled: false })
  assert.deepEqual(off, { enabled: false, muted: {} })
  const muted = writeNotifyPrefs(off, { mute: { id: 's-9', on: true } })
  assert.deepEqual(muted, { enabled: false, muted: { 's-9': true } })
  assert.deepEqual(writeNotifyPrefs(muted, { mute: { id: 's-9', on: false } }), { enabled: false, muted: {} })
  assert.equal(NOTIFY_KEY, 'ds-bot:notify')
})

test('the badge counts conversations with something new', () => {
  assert.equal(badgeOf([]), 0)
  assert.equal(badgeOf([{ unread: true }, {}, { pending: true }, { unread: false }]), 2)
  assert.equal(badgeOf(undefined), 0)
})


test('initial unread and pending snapshots do not replay notifications', () => {
  assert.equal(notificationKind({ ...base, event: 'hello', data: { completionUnread: true } }), undefined)
  assert.equal(notificationKind({ ...base, event: 'revision', data: { pendingInteraction: 'existing-card' } }), undefined)
})

test('questions and group approvals use stable conversation ids after part switches', () => {
  const roster = { bots: [{ id: 'bot', sessionId: 'part-2', name: 'Bot' }], rooms: [{ id: 'room', sessionId: 'room-2', name: 'Group' }],
    questions: { 'part-2': { id: 'q1' } } }
  const statuses = new Map([['part-2', { completionUnread: true }], ['part-1', { completionUnread: true }], ['room-2', {}]])
  const rows = notificationRows({ roster, statuses, approvals: [{ id: 'a1', botId: 'bot', roomId: 'room' }] })
  assert.deepEqual(rows.map(row => [row.id, row.sessionId, row.pending]), [['bot', 'part-2', true], ['room', 'room-2', true]])
  assert.equal(badgeOf(rows), 2)
})
