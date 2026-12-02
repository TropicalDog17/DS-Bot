import assert from 'node:assert/strict'
import { test } from 'node:test'
import { threadLinks } from '../src/host/im/thread-links.ts'

test('Telegram replies to every chain message return to one root in the same topic', () => {
  const saved = {}
  const links = threadLinks(saved)
  links.remember('-100#3', 101, 'room', 7, true)
  links.remember('-100#3', 102, 'room', 7)
  links.remember('-100#3', 103, 'room', 7)
  const restored = threadLinks(JSON.parse(JSON.stringify(saved)))
  assert.equal(restored.root('-100#3', 'room', 7), 101)
  for (const message of [101, 102, 103]) {
    assert.equal(restored.address('-100#3', message)?.rootSeq, 7)
    assert.equal(restored.address('-100#4', message), undefined)
  }
  assert.equal(restored.root('-100#3', 'another-room', 7), undefined)
})
