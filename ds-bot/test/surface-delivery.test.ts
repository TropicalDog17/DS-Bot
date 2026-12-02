import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pushSurfaces, surfaceOf } from '../src/host/delivery.ts'

test('D2 routes each reply to exactly one surface', () => {
  for (const last of ['web', 'phone', 'im'] as const) {
    assert.deepEqual(pushSurfaces('reply', 'last', last), [last])
    assert.deepEqual(pushSurfaces('reply', 'phone', last), ['phone'])
    assert.deepEqual(pushSurfaces('reply', 'telegram', last), ['im'])
  }
  assert.deepEqual(pushSurfaces('reply', undefined, undefined), ['phone'])
})

test('D2 sends questions and approvals to the phone in addition to Telegram', () => {
  for (const kind of ['question', 'approval']) {
    assert.deepEqual(pushSurfaces(kind, 'last', 'im'), ['im', 'phone'])
    assert.deepEqual(pushSurfaces(kind, 'last', 'web'), ['web', 'phone'])
    assert.deepEqual(pushSurfaces(kind, 'phone', 'im'), ['phone'])
    assert.deepEqual(pushSurfaces(kind, 'telegram', 'web'), ['im', 'phone'])
  }
})

test('a board ask always reaches Telegram and the phone, whatever surface was used last', () => {
  for (const preference of [undefined, 'last', 'phone', 'telegram']) {
    for (const last of [undefined, 'web', 'phone', 'im'] as const) {
      assert.deepEqual(pushSurfaces('board', preference, last), ['im', 'phone'])
    }
  }
})

test('admitted requests identify the originating surface', () => {
  assert.equal(surfaceOf('im:telegram:1'), 'im')
  assert.equal(surfaceOf('phone:1'), 'phone')
  assert.equal(surfaceOf('web:1'), 'web')
})

test('a phone reply waits for the DSH Session save and omits tool narration', async () => {
  let listener
  let persisted
  const pending = new Promise(resolve => { persisted = resolve })
  const events = []
  const runtime = {
    state: { revision: 8, prefs: { pushSurface: 'phone' }, exchangeTurns: {} },
    ctx: { on(_name, handle) { listener = handle }, sessions: { flush: () => pending } },
    roomOf: () => undefined, chatOwners: new Map([['chat', 'bot']]), groupOwners: new Map(),
    publishFeed: (event, data) => events.push({ event, data }), feedTap() {},
  }
  const { install } = await import('../src/host/delivery.ts')
  install(runtime)
  const session = { id: 'chat' }
  const emit = (type, data) => listener(session, { type, data })
  emit('turn/start', {})
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'I will check' }, { type: 'tool-call' }] } })
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'It is ready' }] } })
  emit('turn/end', { reason: { kind: 'completed' } })
  await Promise.resolve()
  assert.equal(events.some(entry => entry.event === 'reply' || entry.event === 'step'), false)
  persisted()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events.filter(entry => entry.event === 'reply').map(({ data }) => [data.text, data.revision, data.push]), [
    ['It is ready', 8, ['phone']],
  ])
  assert.ok(events.every(entry => entry.data.text !== 'I will check'))
})
