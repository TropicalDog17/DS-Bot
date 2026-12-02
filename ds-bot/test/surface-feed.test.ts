import assert from 'node:assert/strict'
import { test } from 'node:test'
import { surfaceFeed, watchSurface } from '../src/client/surface-feed.ts'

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

test('the web feed reopens after the server fails it, backs off, and resets after a hello', () => {
  const streams: any[] = []
  const open = () => {
    const handlers = {}
    const stream = {
      readyState: 0,
      closed: false,
      addEventListener: (name, handle) => { (handlers[name] ??= []).push(handle) },
      close() { this.closed = true; this.readyState = 2 },
      fire(name, data?) { for (const handle of handlers[name] ?? []) handle({ data }) },
    }
    streams.push(stream)
    return stream
  }
  const timers: any[] = []
  const feed = surfaceFeed(open as any, ((run, ms) => { timers.push({ run, ms }); return timers.length }) as any, (id => { timers[id - 1].cancelled = true }) as any)
  const seen: string[] = []
  feed.subscribe(event => seen.push(event))
  const stop = feed.start()

  streams[0].fire('error')
  assert.equal(timers.length, 0, 'a dropped connection the browser retries itself is left alone')
  streams[0].readyState = 2
  streams[0].fire('error')
  assert.deepEqual(timers.map(timer => timer.ms), [1000])
  timers[0].run()
  streams[1].readyState = 2
  streams[1].fire('error')
  assert.deepEqual(timers.map(timer => timer.ms), [1000, 2000])
  timers[1].run()
  streams[2].fire('hello', '{}')
  assert.deepEqual(seen, ['hello'])
  streams[2].readyState = 2
  streams[2].fire('error')
  assert.equal(timers[2].ms, 1000)

  stop()
  assert.equal(timers[2].cancelled, true)
  assert.equal(streams[2].closed, true)
})
