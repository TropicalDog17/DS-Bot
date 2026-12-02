import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const path = name => new URL(name, import.meta.url)
const adapters = [
  '../src/host/im/index.ts',
  '../src/host/mobile.ts',
  '../src/host/phone.ts',
  '../src/host/channel.ts',
  '../src/client/index.ts',
  '../../mobile/src/team/link.ts',
  '../../mobile/src/team/phone-notifications.ts',
]

test('surface adapters do not import another adapter', () => {
  const files = new Set(adapters.map(name => path(name).href))
  for (const name of adapters) {
    const file = path(name)
    const source = readFileSync(file, 'utf8')
    for (const [, dependency] of source.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
      assert.ok(!files.has(new URL(dependency, file).href), `${name} imports ${dependency}`)
    }
  }
})

test('surface adapters delegate send, push and card decisions without reading their store fields', () => {
  for (const name of adapters) {
    const source = readFileSync(path(name), 'utf8')
    assert.doesNotMatch(source, /\b(?:rt\.)?state\??\.(?:questions|views|closedCards|secretRequests|surfaceUse)\b|\bsteer:\s*(?:true|false)|\b(?:diffCards|settleGone|sendUser)\b/, name)
  }
})
