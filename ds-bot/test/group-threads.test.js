import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const settleRoom = async (rt, roomId) => {
  while (rt.roomRounds(roomId).length > 0) await Promise.allSettled(rt.roomRounds(roomId))
}

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-gthreads-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' }, log: [], seq: 0, seen: {} },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  const prompts = []
  let seq = 0
  const archived = []
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const deliver = (message) => {
        const text = typeof message?.content === 'string'
          ? message.content
          : (message?.content ?? []).map(part => part?.text ?? '').join('')
        prompts.push({ sessionId, text })
        const waiter = [...rt.roomWaiters.values()].find(item => item.sessionId === sessionId)
        if (waiter !== undefined) {
          const who = rt.groupOwners.get(sessionId)?.botId
          setImmediate(() => waiter.resolve(who === 'a' ? 'Chief reply in thread' : 'Writer reply in thread'))
        }
      }
      agents.set(sessionId, {
        session: { id: sessionId },
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        followup: deliver,
        steer: deliver,
        cancel: () => {},
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async (id) => { archived.push(id) },
    },
    sessionController: {
      create: async () => ({ sessionId: `s_${++seq}` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return { rt, prompts, archived }
}

test('group thread routes plain message to Chief in a lazy dedicated session, seeds context, and keeps main rows clean', async (t) => {
  const { rt, prompts } = setup(t)
  await rt.load()
  const room = rt.roomOf('r1')
  rt.logRoom(room, { who: 'User', text: 'Earlier context line' })
  const root = rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Deploy v2 is ready' })

  const sent = await rt.sendGroupThread('r1', root.seq, 'Can we canary first?')
  assert.equal(sent.ok, true)
  await settleRoom(rt, 'r1')

  const threadSid = room.threadSessions?.[root.seq]?.a
  assert.ok(typeof threadSid === 'string' && threadSid !== 'ga')
  assert.deepEqual(rt.groupOwners.get(threadSid), { botId: 'a', roomId: 'r1', threadId: root.seq })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, threadSid)
  assert.match(prompts[0].text, /Earlier context line/)
  assert.match(prompts[0].text, /Deploy v2 is ready/)
  assert.match(prompts[0].text, /Can we canary first\?/)

  const main = rt.groupRowsView('r1', 1)
  assert.equal(main.rows.length, 2)
  assert.equal(main.rows[1].seq, root.seq)
  assert.deepEqual(main.rows[1].thread, {
    count: 2,
    lastAt: main.rows[1].thread.lastAt,
    botIds: ['a'],
    hasUser: true,
  })

  const threadView = rt.groupThreadRowsView('r1', root.seq)
  assert.equal(threadView.root.seq, root.seq)
  assert.equal(threadView.rows.length, 2)
  assert.equal(threadView.rows[0].kind, 'user')
  assert.equal(threadView.rows[0].text, 'Can we canary first?')
  assert.equal(threadView.rows[1].botId, 'a')
  assert.equal(threadView.rows[1].text, 'Chief reply in thread')
})

test('group thread calls @mentioned member into its own thread session and rejects nested replies', async (t) => {
  const { rt } = setup(t)
  await rt.load()
  const room = rt.roomOf('r1')
  const root = rt.logRoom(room, { who: 'User', text: 'Discuss architecture' })

  await rt.sendGroupThread('r1', root.seq, '@Writer check this')
  await settleRoom(rt, 'r1')
  const writerSid = room.threadSessions?.[root.seq]?.b
  assert.ok(typeof writerSid === 'string' && writerSid !== 'gb')
  assert.equal(room.threadSessions?.[root.seq]?.a, undefined)

  const replySeq = rt.groupThreadRowsView('r1', root.seq).rows[0].seq
  await assert.rejects(() => rt.sendGroupThread('r1', replySeq, 'Nested'), /top-level message/)

  const found = rt.groupSearch('r1', 'Writer reply')
  assert.equal(found.results.length, 1)
  assert.equal(found.results[0].threadId, root.seq)
})

test('a late reply, failure and restart resume keep the original group thread', async (t) => {
  const { rt, prompts } = setup(t)
  await rt.load()
  const room = rt.roomOf('r1')
  const events = []
  const off = rt.feedTap((event, data) => { if (event === 'thread.line') events.push(data) })
  t.after(off)
  const root = rt.logRoom(room, { who: 'User', text: 'Rollout' })
  await rt.sendMessage({ sessionId: room.id, rootSeq: root.seq, content: [{ type: 'text', text: 'Try canary' }], origin: 'web' })
  await settleRoom(rt, room.id)
  const sessionId = room.threadSessions[root.seq].a
  const info = { role: 'room', roomId: room.id, threadId: root.seq }
  await rt.lateRoomReply(sessionId, info, 'The canary is healthy')
  await rt.lateRoomFailure(sessionId, info, { code: 'SESSION', message: 'Lost connection' })
  await rt.resumeInterruptedTurn(sessionId, { botId: 'a', roomId: room.id, threadId: root.seq, since: Date.now(), trigger: info })
  await rt.save()
  assert.equal(prompts.at(-1).sessionId, sessionId)
  assert.deepEqual(events.slice(-3).map(entry => [entry.threadId, entry.root.seq, entry.line.kind ?? entry.line.text]), [
    [root.seq, root.seq, 'The canary is healthy'],
    [root.seq, root.seq, 'notice'],
    [root.seq, root.seq, 'resumed'],
  ])
  assert.equal(rt.groupRowsView(room.id, 1).rows.length, 1)
  assert.equal(rt.roomActive(room.id), false)
})
