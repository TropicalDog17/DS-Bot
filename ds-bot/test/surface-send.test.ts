import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sendMode } from '../src/host/send-policy.ts'

for (const chat of ['own', 'card', 'group'] as const) {
  test(`SendMessage policy for ${chat} chats`, () => {
    for (const intent of ['auto', 'steer', 'queue'] as const) {
      assert.equal(sendMode(chat, false, intent), 'queue')
      assert.equal(sendMode(chat, true, intent), chat !== 'group' && intent === 'queue' ? 'queue' : 'steer')
    }
  })
}
