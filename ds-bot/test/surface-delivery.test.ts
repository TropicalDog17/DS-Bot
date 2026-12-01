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
    assert.deepEqual(pushSurfaces(kind, 'last', 'web'), ['phone'])
    assert.deepEqual(pushSurfaces(kind, 'phone', 'im'), ['phone'])
    assert.deepEqual(pushSurfaces(kind, 'telegram', 'web'), ['im', 'phone'])
  }
})

test('admitted requests identify the originating surface', () => {
  assert.equal(surfaceOf('im:telegram:1'), 'im')
  assert.equal(surfaceOf('phone:1'), 'phone')
  assert.equal(surfaceOf('web:1'), 'web')
})
