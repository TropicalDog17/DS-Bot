import assert from 'node:assert/strict'
import { test } from 'node:test'
import { watchSurface } from '../src/client/surface-feed.ts'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('web reads a baseline then coalesces feed updates and stops on disposal', async () => {
  let receive
  const reads = []
  const stop = watchSurface(listener => { receive = listener; return () => { receive = undefined } }, event => event === 'hello' || event === 'revision', async current => {
    await new Promise(resolve => reads.push({ current, resolve }))
  })
  assert.equal(reads.length, 1)
  receive('ignored', {})
  receive('hello', {})
  receive('revision', {})
  assert.equal(reads.length, 1)
  reads[0].resolve()
  await tick()
  assert.equal(reads.length, 2)
  stop()
  assert.equal(receive, undefined)
  assert.equal(reads[1].current(), false)
  reads[1].resolve()
})
