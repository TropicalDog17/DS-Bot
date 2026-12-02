import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { install as installBoard } from '../src/board/plugin.ts'
import { adapters } from '../src/host/im/platforms/index.ts'

import { fakeAdapter, startSwitchHarness, TEAM } from './im-fixture.js'

async function start({ platform = 'telegram', adapter, seed, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed ?? TEAM()))
  const ctx = fakeContext({ services })
  const prompts = []
  const agents = new Map()
  const agentOf = id => {
    if (!agents.has(id)) agents.set(id, {
      id,
      session: { id, requestHeader: () => undefined },
      followup(message) { this.lastFollowup = message; this.followed = (this.followed ?? 0) + 1 },
      cancel() { this.cancelled = true },
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      async whenIdle() {},
    })
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
  })
  const fake = adapter ?? fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  const fireApprovals = (request, next) => Promise.all((ctx.listeners.get('approval/request') ?? [])
    .map(listener => listener(request, next)))
  const stop = async () => {
    adapters[platform] = real
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  const flush = async () => { await delay(10) }
  const imTurn = (sessionId = 'a') => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from the chat' }] })
  }
  return { ctx, rt, home, fake, prompts, agents, agentOf, emitEvent, fireApprovals, imTurn, stop, flush, platform }
}

const FIELDS = { telegram: { token: 'tok-1234' }, dingtalk: { clientId: 'cli-1', clientSecret: 'sec-1234' } }
const add = (s, fields = FIELDS[s.platform]) => s.rt.imEndpoint('im-add', { platform: s.platform, botId: 'a', fields })
const dm = (s, senderId, text, extra = {}) => s.fake.handlers.onMessage({
  chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId }, sender: { id: senderId, name: `User ${senderId}` }, text, ...extra,
})
const gm = (s, senderId, text, { mentioned = true, chat = { key: 'g1', kind: 'group', title: 'Group One' }, ...extra } = {}) => s.fake.handlers.onMessage({
  chat, sender: { id: senderId, name: `User ${senderId}` }, text, mentioned, ...extra,
})

async function waitFor(read, message) {
  const deadline = performance.now() + 2000
  for (;;) {
    const entry = read()
    if (entry !== undefined) return entry
    assert.ok(performance.now() < deadline, message)
    await delay(5)
  }
}

const waitForSend = (s, matches) => waitFor(() => s.fake.sent.find(matches), 'Expected IM send did not arrive')

test('two concurrent syncs start exactly one adapter', async (t) => {
  const s = await start()
  t.after(s.stop)
  await add(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  s.fake.connects = 0
  s.rt.state.im.connections[conn.id].enabled = false
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.stopped, 1)
  s.rt.state.im.connections[conn.id].enabled = true
  await Promise.all([s.rt.save(), s.rt.save()])
  await s.flush()
  assert.equal(s.fake.connects, 1)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('typing carries the chat key, not the chat record', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  t.mock.timers.tick(4000)
  await s.flush()
  assert.ok(s.fake.typed.length > 0, 'typing is sent while the turn runs')
  assert.deepEqual(s.fake.typed[0], { key: 'dm-u1', kind: 'direct', title: 'u1' })
})

test('Always phone keeps direct replies, questions, and room replies in their Telegram chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'Ops', target: { roomId: 'r1' } }
  s.rt.state.prefs.pushSurface = 'phone'
  await s.rt.save()
  const cursor = s.rt.noticeCursor()
  await dm(s, 'u1', 'Check this from Telegram')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'approve', question: 'Ship it?', options: [{ label: 'Yes' }] })
  await s.rt.save()
  const question = await waitForSend(s, entry => entry.buttons?.[0]?.data === 'q:approve:0')
  assert.equal(question.chat.key, 'dm-u1')

  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Direct reply' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await gm(s, 'u1', 'Check the room too')
  s.imTurn('r1')
  s.rt.openCard('question', 'gb', { id: 'room-question', roomId: 'r1', botId: 'b', question: 'Ask the room?', options: [{ label: 'Yes' }] })
  await s.rt.save()
  const roomQuestion = await waitForSend(s, entry => entry.buttons?.[0]?.data === 'q:room-question:0')
  assert.equal(roomQuestion.chat.key, 'g1')
  s.rt.logRoom(s.rt.roomOf('r1'), { who: 'Writer', botId: 'b', text: 'Room reply' })
  assert.equal((await waitForSend(s, entry => entry.text === 'Direct reply')).chat.key, 'dm-u1')
  assert.equal((await waitForSend(s, entry => entry.text === '**Writer**: Room reply')).chat.key, 'g1')
  const { notices } = await s.rt.mobileEndpoint('notices', { boot: cursor.boot, since: cursor.seq })
  assert.deepEqual(notices.map(notice => notice.text).sort(), [
    'Ask the room?', 'Direct reply', 'Room reply', 'Ship it?',
  ])
})

test('last used delivers each completed reply once across Telegram and phone', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  const completed = []
  t.after(s.rt.feedTap((event, data) => { if (event === 'reply') completed.push(data.text) }))
  const cursor = s.rt.noticeCursor()
  await dm(s, 'u1', 'Ask on Telegram')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Telegram answer' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await waitFor(() => completed.find(text => text === 'Telegram answer'), 'Telegram reply did not complete')
  await waitForSend(s, entry => entry.text === 'Telegram answer')

  await s.rt.sendMessage({ sessionId: 'a', content: [{ type: 'text', text: 'Ask on the phone' }], requestId: 'phone:request', origin: 'phone' })
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Phone answer' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await waitFor(() => completed.find(text => text === 'Phone answer'), 'Phone reply did not complete')
  const { notices } = await s.rt.mobileEndpoint('notices', { boot: cursor.boot, since: cursor.seq })
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Telegram answer']])
  assert.deepEqual(notices.map(notice => [notice.kind, notice.text]), [['message', 'Phone answer']])
})

test('im-update applies only the fields it is given and keeps the rest', async (t) => {
  const s = await start({ platform: 'feishu', adapter: fakeAdapter() })
  t.after(s.stop)
  const conn = await add(s, { domain: 'lark', appId: 'app-1', appSecret: 'sec-1' })
  const one = s.rt.state.im.connections[conn.id]
  assert.deepEqual(one.settings, { domain: 'lark', appId: 'app-1' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { appSecret: 'sec-2' } })
  assert.deepEqual(s.rt.state.im.connections[conn.id].settings, { domain: 'lark', appId: 'app-1' }, 'untouched fields keep their values')
  const view = s.rt.imView().connections.find(entry => entry.id === conn.id)
  assert.deepEqual(view.settings, { domain: 'lark', appId: 'app-1' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { domain: 'feishu' } })
  assert.equal(s.rt.state.im.connections[conn.id].settings.domain, 'feishu')
  assert.equal(s.rt.state.im.connections[conn.id].settings.appId, 'app-1')
})

test('unpaired DM asks once, allow pairs it, next message prompts the Bot', async (t) => {
  const s = await start()
  t.after(s.stop)
  await add(s)
  const [one] = Object.values(s.rt.state.im.connections)
  await dm(s, 'u1', 'hello')
  assert.equal(one.requests.length, 1)
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /connection request/)
  assert.equal(s.prompts.length, 0)
  await dm(s, 'u1', 'hello again')
  assert.equal(one.requests.length, 1)
  assert.equal(s.fake.sent.length, 1)
  await s.rt.imEndpoint('im-pair', { id: one.id, senderId: 'u1', allow: true })
  assert.equal(one.paired.length, 1)
  assert.match(s.fake.sent.at(-1).text, /talk to Chief/)
  await dm(s, 'u1', 'do a thing')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'a')
  assert.equal(s.prompts[0].mode, 'queue')
  assert.match(s.prompts[0].requestId, /^im:telegram:/)
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: 'do a thing' }])
})

test('unbound group mention replies unbound and records the chat; binding routes mentions', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'User u1', at: 1 })
  await s.rt.save()
  await gm(s, 'u1', 'hi all', { mentioned: false })
  assert.equal(s.fake.sent.length, 0)
  assert.equal(s.prompts.length, 0)
  await gm(s, 'u1', '@fakebot hello group')
  assert.equal(s.rt.state.im.connections[conn.id].chats.g1?.kind, 'group')
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /not bound/)
  assert.equal(s.prompts.length, 0)
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  await gm(s, 'u1', 'hello group')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'r1')
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: 'hello group' }])
  assert.equal(s.prompts[0].mode, 'queue')
})

test('outbound: assistant text and member lines go out; hidden turns, user and system lines do not', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'visible reply' }] } })
  await s.flush()
  assert.equal(s.fake.sent.length, 1)
  assert.equal(s.fake.sent[0].text, 'visible reply')
  s.rt.state.exchangeTurns.a = [7]
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'hidden' }] }, turn: 7 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'user typed' }] })
  assert.equal(s.fake.sent.length, 1)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  await gm(s, 'u1', 'hello group')
  s.imTurn('r1')
  const room = s.rt.roomOf('r1')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'member spoke' })
  s.rt.logRoom(room, { who: 'User', text: 'user spoke' })
  s.rt.logRoom(room, { who: 'DS Bot', kind: 'notice', reason: 'x', text: 'nope' })
  await s.rt.save()
  await waitForSend(s, entry => entry.text === '**Writer**: member spoke')
  assert.equal(s.fake.sent.length, 2)
  assert.equal(s.fake.sent[1].text, '**Writer**: member spoke')
  assert.equal(s.fake.sent[1].chat.key, 'g1')
})

test('IM user messages are tagged by seq for the current part; a part that is no longer current drops out', async (t) => {
  const s = await start()
  t.after(s.stop)
  const fire = (sessionId, seq, rpcId) => {
    for (const listener of s.ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type: 'user/message', seq, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'x' }] }, time: Date.now() })
    }
  }
  fire('a', 5, 'im:telegram:1')
  fire('a', 6, 'web-request')
  fire('a', 7, 'im:feishu:2')
  assert.deepEqual(s.rt.imViaView(), { a: { 5: 'telegram', 7: 'feishu' } })
  s.rt.chatOwners.delete('a')
  assert.deepEqual(s.rt.imViaView(), {})
})

test('question card: buttons answer it, a stranger press is ignored, settled elsewhere edits the card', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Which?', options: [{ label: 'yes' }, { label: 'no' }] })
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.find(entry => entry.buttons !== undefined)
  assert.ok(card, 'question card with buttons')
  assert.match(card.text, /Which\?/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u2', kind: 'direct', title: 'U2' }, sender: { id: 'u9', name: 'stranger' }, data: 'q:q1:0', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a !== undefined, 'unpaired press does not answer')
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:1', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a === undefined, 'paired press answers')
  assert.equal(s.agents.get('a')?.followed, 1)
  await s.flush()
  assert.equal(s.fake.edited.length, 1)
  s.rt.openCard('question', 'a', { id: 'q2', question: 'Again?', options: [{ label: 'x' }] })
  await s.rt.save()
  await s.flush()
  s.rt.closeCardsForSession('a', 'replied')
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.edited.length, 2)
})

test('a settled card leaves the runtime file once its source is gone; an open one stays', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] })
  await s.rt.save()
  await s.flush()
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  s.rt.openCard('question', 'a', { id: 'q2', question: 'Still open', options: [{ label: 'x' }] })
  await s.rt.save()
  await s.flush()
  await delay(600)
  const runtime = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8'))
  assert.ok(runtime.cards['q:q1'] === undefined, 'settled and edited card is dropped')
  assert.ok(runtime.cards['q:q2'] !== undefined, 'open card stays')
})

test('numbered reply answers the newest open card on a no-button platform', async (t) => {
  const s = await start({ platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] })
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.equal(card.buttons, undefined)
  await dm(s, 'u1', '2')
  assert.ok(s.rt.state.questions.a === undefined)
  assert.equal(s.agents.get('a')?.followed, 1)
})

test('a bare number answers the newest card, which can be an approval after a question', async (t) => {
  const s = await start({ platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] })
  await s.rt.save()
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  await waitForSend(s, entry => entry.text?.includes('asks for approval: bash'))
  await dm(s, 'u1', '2')
  assert.equal((await racing)[0], 'rejected', 'the newer approval card takes the number')
  assert.ok(s.rt.state.questions.a !== undefined, 'the older question stays open')
})

test('an out-of-range or stale-card number goes to the Bot as a normal message', async (t) => {
  const s = await start({ platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] })
  await s.rt.save()
  await s.flush()
  s.prompts.length = 0
  await dm(s, 'u1', '9')
  assert.ok(s.rt.state.questions.a !== undefined, 'out of range answers nothing')
  assert.equal(s.prompts.length, 1, 'the number reaches the Bot as a message')
  s.rt.closeCardsForSession('a', 'replied')
  await s.rt.save()
  await s.flush()
  s.prompts.length = 0
  await dm(s, 'u1', '1')
  assert.equal(s.prompts.length, 1, 'the stale-card number reaches the Bot')
  assert.ok(!s.fake.sent.some(entry => /already answered/.test(entry.text ?? '')), 'no stale reply for a bare number')
})

test('own-chat approval races DSH: IM allow resolves and withdraws the card; late press gets the stale text', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  const original = new AbortController()
  let seenSignal
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: original.signal },
    () => { seenSignal = undefined; return new Promise(() => {}) },
  )
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /bash/)
  assert.ok(card.buttons.some(button => button.data.endsWith(':allow')))
  const approvalId = card.buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: 1 })
  assert.equal((await racing)[0], 'allowed-once')
  await s.flush()
  assert.equal(s.fake.edited.length, 1)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: 1 })
  assert.match(s.fake.sent.at(-1).text, /already answered/)
  void seenSignal
})

test('an approval button answers its own card, not the newest one in the chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  const hang = () => new Promise(() => {})
  const first = s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'first', signal: new AbortController().signal }, hang)
  await s.flush()
  const firstId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  let secondOutcome
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'second', signal: new AbortController().signal }, hang)
    .then(([outcome]) => { secondOutcome = outcome })
  await s.flush()
  const secondId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  assert.notEqual(firstId, secondId)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${firstId}:allow`, messageId: 1 })
  assert.equal((await first)[0], 'allowed-once', 'the pressed card is the one answered')
  await s.flush()
  assert.equal(secondOutcome, undefined, 'the newer card stays open')
  assert.ok(s.rt.approvalsView().some(entry => entry.id === secondId))
})

test('a button for a card this chat was never sent gets the stale text and answers nothing', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  let outcome
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: new AbortController().signal }, () => new Promise(() => {}))
    .then(([value]) => { outcome = value })
  await s.flush()
  const approvalId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u2', kind: 'direct', title: 'U2' }, sender: { id: 'u2', name: 'U2' }, data: `a:${approvalId}:allow`, messageId: 1 })
  await s.flush()
  assert.equal(outcome, undefined, 'another chat cannot answer this card')
  assert.match(s.fake.sent.at(-1).text, /already answered/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'a:no-such-card:allow', messageId: 1 })
  await s.flush()
  assert.equal(outcome, undefined, 'an unknown id answers nothing')
})

test('a question from an earlier part stays in the app, and the running turn\'s card answers itself', async (t) => {
  const seed = TEAM()
  seed.bots.a.segments = [{ sessionId: 'a-old' }]
  const s = await start({ seed })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'First?', options: [{ label: 'yes' }, { label: 'no' }] })
  s.rt.openCard('question', 'a-old', { id: 'q2', question: 'Second?', options: [{ label: 'yes' }, { label: 'no' }] })
  await s.rt.save()
  await s.flush()
  const cards = s.fake.sent
  assert.ok(cards.some(entry => entry.buttons?.[0]?.data.startsWith('q:q1:')), 'the running turn\'s card reached the chat')
  assert.ok(!cards.some(entry => entry.buttons?.[0]?.data.startsWith('q:q2:')), 'a card of an earlier part is not sent')
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  assert.ok(s.rt.state.questions.a === undefined, 'the pressed question is answered')
  assert.ok(s.rt.state.questions['a-old'] !== undefined, 'the other question is untouched')
})

test('DSH answering first settles the race; the original signal aborting cancels', async (t) => {
  const s = await start()
  t.after(s.stop)
  const request = { agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: new AbortController().signal }
  const [outcome] = await s.fireApprovals(request, () => Promise.resolve('allowed-once'))
  assert.equal(outcome, 'allowed-once')
  const control = new AbortController()
  const pending = s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: control.signal }, () => new Promise(() => {}))
  control.abort()
  assert.equal((await pending)[0], 'cancelled')
})

test('a pending secret request sends text without buttons', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  const secret = { id: 's1', botId: 'a', name: 'MY_KEY', purpose: 'for tests', status: 'pending', askedAt: 1 }
  s.rt.state.secretRequests = { a: [secret] }
  s.rt.cardEvent('card.open', 'secret', 'a', secret)
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /MY_KEY/)
  assert.equal(card.buttons, undefined)
})

test('a read-only host runs no adapter; becoming writable starts it', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  assert.ok(s.fake.handlers !== null)
  const realReadOnly = s.rt.readOnly
  s.rt.readOnly = () => 'held elsewhere'
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  assert.equal(s.fake.stopped, 1)
  s.rt.readOnly = realReadOnly
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  assert.ok(s.fake.handlers !== null)
})

test('/stop calls rt.stopChat for a Bot target', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  let called = 0
  s.rt.stopChat = async () => { called += 1; return true }
  await dm(s, 'u1', '/stop')
  assert.equal(called, 1)
  assert.match(s.fake.sent.at(-1).text, /Stopped|已停/)
  await dm(s, 'u1', '/stop@fakebot')
  assert.equal(called, 2)
})

test('im-add keeps secrets out of state, im-remove deletes them and the runtime file', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const secretNames = Object.values(one.secrets)
  assert.equal(secretNames.length, 1)
  const saved = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'secrets.json'), 'utf8'))
  assert.equal(saved.secrets[0].name, secretNames[0])
  assert.deepEqual(saved.secrets[0].scope, [])
  const view = s.rt.imView()
  assert.equal(view.connections[0].id, conn.id)
  assert.ok(!JSON.stringify(view).includes('tok-1234'))
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  assert.equal(s.rt.state.im.connections[conn.id], undefined)
  const after = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'secrets.json'), 'utf8'))
  assert.equal(after.secrets.length, 0)
  const { existsSync } = await import('node:fs')
  assert.equal(existsSync(join(s.home, 'im', `${conn.id}.json`)), false)
})

test('a deleted Bot target gets the unbound reply', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.botId = 'gone'
  await s.rt.save()
  s.fake.sent.length = 0
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  assert.match(s.fake.sent.at(-1).text, /not bound|还没绑定/)
  assert.equal(s.prompts.length, 0)
})

test('a permanent send error shows in the status and is not retried; a network error resends in order', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.fails.push(Object.assign(new Error('forbidden'), { status: 403, permanent: true }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'will fail' }] } })
  await s.flush()
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  assert.match(s.rt.imStatusView()[conn.id].error, /forbidden/)
  const before = s.fake.sent.length
  await s.flush()
  assert.equal(s.fake.sent.length, before, 'permanent failure is not retried')
  s.fake.fails.push(Object.assign(new Error('network down'), {}))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'first' }] } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'second' }] } })
  await s.flush()
  await delay(20)
  await s.rt.imEndpoint('im-retry', { id: conn.id })
})

test('a weixin QR login creates the connection paired with the scanning owner', async (t) => {
  const s = await start({ platform: 'weixin', adapter: {
    ...fakeAdapter(),
    id: 'weixin',
    async loginStart() { return { loginId: 'l1', qr: 'weixin://qr/abc', expiresAt: Date.now() + 60_000 } },
    async loginWait() {
      this.waits = (this.waits ?? 0) + 1
      if (this.waits < 2) return { status: 'waiting' }
      return {
        status: 'done',
        connection: { settings: { baseUrl: 'http://ilink/' }, secrets: { token: 'wx-tok' }, account: { id: 'bot-9', name: 'wxbot' } },
        owner: { id: 'owner-1', name: 'Fei' },
      }
    },
  } })
  t.after(s.stop)
  const login = await s.rt.imEndpoint('im-login-start', { platform: 'weixin', botId: 'a' })
  assert.equal(login.qr, 'weixin://qr/abc')
  const waiting = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'l1' })
  assert.deepEqual(waiting, { status: 'waiting' })
  const done = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'l1' })
  assert.equal(done.status, 'done')
  const conn = s.rt.state.im.connections[done.id]
  assert.ok(conn, 'connection created on confirm')
  assert.equal(conn.platform, 'weixin')
  assert.deepEqual(conn.paired, [{ id: 'owner-1', name: 'Fei', at: conn.paired[0].at }])
  assert.equal(conn.chats['owner-1'].kind, 'direct')
  assert.equal(conn.secrets.token, `IM_WEIXIN_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`, 'the token is stored as a secret')
  assert.equal(s.rt.secretValue(conn.secrets.token), 'wx-tok')
  assert.equal(conn.settings.baseUrl, 'http://ilink/')
})

test('a platform status error is redacted of the stored secret', async (t) => {
  const s = await start({ adapter: (() => {
    const adapter = fakeAdapter()
    const connect = adapter.connect
    adapter.connect = (fields, env, handlers) => {
      const handle = connect(fields, env, handlers)
      handlers.onStatus({ state: 'error', error: 'platform echoed the token tok-1234 back' })
      return handle
    }
    return adapter
  })() })
  t.after(s.stop)
  const conn = await add(s)
  await s.flush()
  const status = s.rt.imStatusView()[conn.id]
  assert.equal(status.state, 'error')
  assert.ok(!status.error.includes('tok-1234'), 'the token is redacted')
})

const pairedConn = async (s) => {
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  return { conn, one }
}

test('reply origin: an IM turn answers its own chat, and only that chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.paired.push({ id: 'u2', name: 'U2', at: 1 })
  one.chats['dm-u2'] = { kind: 'direct', title: 'U2', at: 1 }
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'only for u1' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.chat.key), ['dm-u1'])
})

test('reply origin: a Web turn does not reach IM', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'typed in the browser' }] })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'answer to the browser' }] } })
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
})

test('reply origin: a peer Bot message and a scheduled task do not reach IM', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  for (const source of [{ kind: 'peer', from: 'b' }, { kind: 'schedule', taskId: 't1' }]) {
    s.emitEvent('a', 'user/message', { source, content: [{ type: 'text', text: 'work for you' }] })
    s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'internal reply' }] } })
    await s.flush()
  }
  assert.equal(s.fake.sent.length, 0)
})

const presentedDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-present-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a file presented in an IM turn goes to that chat as a document, after the text before it', async (t) => {
  const s = await start({ adapter: fakeAdapter({ fileLimit: 1024 }) })
  t.after(s.stop)
  await pairedConn(s)
  const dir = presentedDir(t)
  const path = join(dir, 'APP-INTEGRATION-782.md')
  writeFileSync(path, '# Plan\n')
  await dm(s, 'u1', 'write me the doc')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Here it is.' }] } })
  s.emitEvent('a', 'deliverables/presented', { turn: 1, callId: 'c1', files: [{ path }] })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Done.' }] } })
  await waitForSend(s, entry => entry.text === 'Done.')
  assert.deepEqual(s.fake.sent.map(entry => entry.text ?? entry.file), ['Here it is.', 'APP-INTEGRATION-782.md', 'Done.'])
  assert.equal(s.fake.files[0].chat.key, 'dm-u1')
  assert.equal(Buffer.from(s.fake.files[0].data).toString(), '# Plan\n')
})

test('a presented file that cannot go out sends a line naming it instead', async (t) => {
  const dir = presentedDir(t)
  const big = join(dir, 'big.bin')
  writeFileSync(big, Buffer.alloc(2048))
  const small = join(dir, 'notes.md')
  writeFileSync(small, 'hi')
  const link = join(dir, 'link.md')
  symlinkSync(small, link)
  const turn = async (adapter, files) => {
    const s = await start({ adapter })
    t.after(s.stop)
    await pairedConn(s)
    await dm(s, 'u1', 'send it')
    s.imTurn('a')
    s.fake.sent.length = 0
    s.emitEvent('a', 'deliverables/presented', { turn: 1, callId: 'c1', files })
    await s.flush()
    return s
  }
  const limited = await turn(fakeAdapter({ fileLimit: 1024 }), [{ path: big }, { path: link }, { path: 'notes.md' }])
  writeFileSync(join(limited.home, 'state-copy.json'), '{}')
  limited.emitEvent('a', 'deliverables/presented', { turn: 1, callId: 'c2', files: [{ path: join(limited.home, 'state-copy.json') }] })
  await limited.flush()
  assert.deepEqual(limited.fake.files, [])
  assert.deepEqual(limited.fake.sent.map(entry => entry.text), [
    'big.bin could not be sent here; open it on the computer.',
    'link.md could not be sent here; open it on the computer.',
    'notes.md could not be sent here; open it on the computer.',
    'state-copy.json could not be sent here; open it on the computer.',
  ])
  const plain = await turn(fakeAdapter(), [{ path: small }])
  assert.deepEqual(plain.fake.sent.map(entry => entry.text), ['notes.md could not be sent here; open it on the computer.'])
})

test('a file presented in a Web turn is not sent to IM', async (t) => {
  const s = await start({ adapter: fakeAdapter({ fileLimit: 1024 }) })
  t.after(s.stop)
  await pairedConn(s)
  const path = join(presentedDir(t), 'report.md')
  writeFileSync(path, 'x')
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'typed in the browser' }] })
  s.emitEvent('a', 'deliverables/presented', { turn: 1, callId: 'c1', files: [{ path }] })
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
})

test('reply origin: another source in the same turn keeps the IM origin', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', { source: { kind: 'peer', from: 'b' }, content: [{ type: 'text', text: 'also this' }] })
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'reply' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'reply']])
})

test('reply origin: harness context added after the IM message keeps the chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  // DSH re-sends a changed runtime context, the skill catalog and the clock right after
  // the user's message; none of them is a second asker.
  for (const source of [
    { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'routing', text: 'team' }] },
    { kind: 'skill-catalog', form: 'catalog', update: true, entries: [] },
    { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: 'now' }] },
    { kind: 'tool-jobs', form: 'notice', summary: 'job done' },
  ]) s.emitEvent('a', 'user/message', { source, content: [{ type: 'text', text: 'context' }] })
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'reply' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.chat.key), ['dm-u1'])
})

test('reply origin: the turn ending stops later output from going out', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.emitEvent('a', 'turn/end', {})
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'late' }] } })
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
})

test('reply origin: an IM message this process never registered sends nothing', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'im:telegram:from-another-run' }, content: [{ type: 'text', text: 'hi' }] })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'reply' }] } })
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
})

test('reply origin: the group line follows the turn that started it', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  s.emitEvent('r1', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'from the browser' }] })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'browser reply' })
  await s.rt.save()
  assert.equal(s.fake.sent.length, 0)
  await gm(s, 'u1', 'hello group')
  s.imTurn('r1')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'member spoke' })
  await waitForSend(s, entry => entry.text === '**Writer**: member spoke')
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['g1', '**Writer**: member spoke']])
})

test('reply origin: a question card follows its turn, and a Web turn gets none', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'from the browser' }] })
  s.rt.openCard('question', 'a', { id: 'qw', question: 'From the Web?', options: [{ label: 'yes' }] })
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
  s.rt.closeCardsForSession('a', 'replied')
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'qi', question: 'From IM?', options: [{ label: 'yes' }] })
  await s.rt.save()
  await s.flush()
  const cards = s.fake.sent.filter(entry => entry.buttons !== undefined)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].chat.key, 'dm-u1')
  assert.match(cards[0].text, /From IM\?/)
})

test('reply origin: a turn that runs past any window still answers its chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  const later = Date.now() + 3 * 60 * 60 * 1000
  t.mock.timers.enable({ apis: ['Date'], now: later })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'long answer' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['long answer'])
})

test('reply origin: a message that waited in the queue past any window still names its chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  const requestId = s.prompts.at(-1).requestId
  const later = Date.now() + 3 * 60 * 60 * 1000
  t.mock.timers.enable({ apis: ['Date'], now: later })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from the chat' }] })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'answers the queue' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['answers the queue'])
})

test('reply origin: cards and approvals leave only on the connection whose chat asked', async (t) => {
  const s = await start()
  t.after(s.stop)
  const telegram = s.fake
  const dingtalk = fakeAdapter()
  const original = adapters.dingtalk
  adapters.dingtalk = dingtalk
  t.after(() => { adapters.dingtalk = original })
  const connA = await add(s)
  const connB = await s.rt.imEndpoint('im-add', { platform: 'dingtalk', botId: 'a', fields: FIELDS.dingtalk })
  for (const id of [connA.id, connB.id]) {
    const one = s.rt.state.im.connections[id]
    one.paired.push({ id: 'u1', name: 'U1', at: 1 })
    one.chats['dm-u1'] = { kind: 'direct', title: 'U1', at: 1 }
  }
  await s.rt.save()
  await s.flush()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  telegram.sent.length = 0
  dingtalk.sent.length = 0

  s.rt.openCard('question', 'a', { id: 'q1', question: 'Which?', options: [{ label: 'yes' }, { label: 'no' }] })
  await s.rt.save()
  await s.flush()
  assert.equal(telegram.sent.filter(entry => entry.buttons?.[0]?.data.startsWith('q:')).length, 1, 'the asking chat got its question card')
  assert.equal(dingtalk.sent.filter(entry => entry.buttons?.[0]?.data.startsWith('q:')).length, 0, 'the other connection got no question card')
  s.rt.closeCardsForSession('a', 'replied')

  const secret = { id: 's1', botId: 'a', name: 'MY_KEY', purpose: 'for tests', status: 'pending', askedAt: 1 }
  s.rt.state.secretRequests = { a: [secret] }
  s.rt.cardEvent('card.open', 'secret', 'a', secret)
  await s.rt.save()
  await s.flush()
  assert.equal(telegram.sent.filter(entry => entry.text.includes('MY_KEY')).length, 1, 'the asking chat got the secret request')
  assert.equal(dingtalk.sent.filter(entry => entry.text.includes('MY_KEY')).length, 0, 'the other connection got no secret request')
  s.rt.state.secretRequests = {}

  s.rt.openCard('view', 'a', { id: 'v1', title: 'Pick', view: { type: 'text', text: 'Answer me' } })
  await s.rt.save()
  await s.flush()
  assert.equal(telegram.sent.filter(entry => entry.text.includes('Pick')).length, 1, 'the asking chat got the view card')
  assert.equal(dingtalk.sent.filter(entry => entry.text.includes('Pick')).length, 0, 'the other connection got no view card')
  s.rt.closeCardsForSession('a', 'dismissed')

  telegram.sent.length = 0
  dingtalk.sent.length = 0
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: new AbortController().signal }, () => new Promise(() => {}))
  await s.flush()
  assert.equal(telegram.sent.filter(entry => entry.buttons?.[0]?.data.startsWith('a:')).length, 1, 'the asking chat got the approval card')
  assert.equal(dingtalk.sent.filter(entry => entry.buttons?.[0]?.data.startsWith('a:')).length, 0, 'the other connection got no approval card')
})

test('reply origin: an answer from IM keeps its chat for the turn the answer continues', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Which?', options: [{ label: 'yes' }, { label: 'no' }] })
  await s.rt.save()
  await s.flush()
  s.fake.sent.length = 0
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', s.agentOf('a').lastFollowup)
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'after the answer' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'after the answer']])
})

test('reply origin: a group keeps its chat while members work after the relay turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  await gm(s, 'u1', 'hello group')
  s.imTurn('r1')
  s.fake.sent.length = 0
  s.emitEvent('r1', 'turn/end', {})
  s.emitEvent('r1', 'user/message', {
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'e1', senderName: 'Writer', senderSessionId: 'b', roomId: 'r1' },
    content: [{ type: 'text', text: '[Group post from Writer]\nlate result' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'late result' })
  await waitForSend(s, entry => entry.text === '**Writer**: late result')
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['g1', '**Writer**: late result']])
})

test('reply origin: unbinding or rebinding the chat stops a running group turn from replying', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  await gm(s, 'u1', 'hello group')
  s.imTurn('r1')
  s.fake.sent.length = 0
  s.emitEvent('r1', 'turn/end', {})
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'first result' })
  await waitForSend(s, entry => entry.text === '**Writer**: first result')
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['**Writer**: first result'])
  s.fake.sent.length = 0
  await s.rt.imEndpoint('im-chat', { id: one.id, chatKey: 'g1', target: null })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'late result' })
  await s.rt.save()
  assert.equal(s.fake.sent.length, 0, 'an unbound chat gets no late lines')
  await s.rt.imEndpoint('im-chat', { id: one.id, chatKey: 'g1', target: { botId: 'b' } })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'later result' })
  await s.rt.save()
  assert.equal(s.fake.sent.length, 0, 'a rebound chat gets no lines from the old target')
})

test('reply origin: a member result that wakes the group after its relay turn still reaches the chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  await gm(s, 'u1', 'hello group')
  s.imTurn('r1')
  s.emitEvent('r1', 'turn/end', {})
  s.fake.sent.length = 0
  s.emitEvent('r1', 'turn/start', { turn: 2 })
  s.emitEvent('r1', 'user/message', {
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'e2', senderName: 'Writer', senderSessionId: 'b', roomId: 'r1' },
    content: [{ type: 'text', text: '[Group post from Writer]\nlast result' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'last result' })
  await waitForSend(s, entry => entry.text === '**Writer**: last result')
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['g1', '**Writer**: last result']])
})

test('reply origin: unpairing the chat stops a running turn from replying', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  await s.rt.imEndpoint('im-unpair', { id: one.id, senderId: 'u1' })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'still there?' }] } })
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
})

test('reply origin: a stale card answered in a race does not claim the chat for a later turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'Which?', options: [{ label: 'yes' }] })
  await s.rt.save()
  await s.flush()
  s.fake.sent.length = 0
  s.emitEvent('a', 'turn/end', {})
  s.rt.answerCard = async () => { throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' }) }
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  await s.flush()
  const stale = s.fake.sent.length
  assert.ok(stale >= 1, 'the stale answer is told')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'a later, unrelated turn' }] } })
  await s.flush()
  assert.equal(s.fake.sent.length, stale, 'the stale answer did not claim the chat')
})

test('the Telegram chat that wrote last in a turn gets its reply, and the next turn starts clean', async t => {
  const s = await start()
  t.after(s.stop)
  const { conn } = await pairedConn(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u2', name: 'U2', at: 1 })
  await dm(s, 'u1', 'first')
  s.imTurn('a')
  await dm(s, 'u2', 'second')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'to u2' }] } })
  await dm(s, 'u1', 'third')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'to u1' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === 'to u1')
  assert.deepEqual(s.fake.sent.filter(x => x.text.startsWith('to ')).map(x => [x.chat.key, x.text]), [['dm-u2', 'to u2'], ['dm-u1', 'to u1']])
  s.fake.sent.length = 0
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'web:next' } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'web turn' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent, [], 'a turn the web starts stays in the app')
  await dm(s, 'u1', 'fresh')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'clean' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(x => [x.chat.key, x.text]), [['dm-u1', 'clean']])
})

test('web input in a Telegram turn keeps sending to that Telegram chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'First Telegram request')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'web:steer' } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Web response' }] } })
  await dm(s, 'u1', 'Telegram steer')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Telegram response' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === 'Telegram response')
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Web response'], ['dm-u1', 'Telegram response']])
})

test('a second Telegram chat that writes after web input gets the reply', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { conn } = await pairedConn(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u2', name: 'U2', at: 1 })
  await dm(s, 'u1', 'first')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'web:steer' } })
  await dm(s, 'u2', 'second')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'answers u1 and u2' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === 'answers u1 and u2')
  assert.deepEqual(s.fake.sent.map(x => [x.chat.key, x.text]), [['dm-u2', 'answers u1 and u2']])
})

test('the original Telegram chat gets the reply when it writes last after web input and a second chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { conn } = await pairedConn(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u2', name: 'U2', at: 1 })
  await dm(s, 'u1', 'first')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'web:steer' } })
  await dm(s, 'u2', 'second')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  await dm(s, 'u1', 'third')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId } })
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'answers u1 and u2' }] } })
  s.emitEvent('a', 'turn/end', { reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === 'answers u1 and u2')
  assert.deepEqual(s.fake.sent.map(x => [x.chat.key, x.text]), [['dm-u1', 'answers u1 and u2']])
})

test('a question answered on the web inside a Telegram turn still answers on Telegram', async t => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'first')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', { source: { kind: 'user-question-reply', callId: 'c1', outcome: 'answered' } })
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'follow-up' }] } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(x => [x.chat.key, x.text]), [['dm-u1', 'follow-up']])
})

test('a send that keeps answering 5xx keeps an exhausted send for manual retry while the queue moves on', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  const fail = () => Object.assign(new Error('Feishu answered 502'), { status: 502, retryAfter: 0.005 })
  s.fake.fails.push(fail(), fail(), fail(), fail())
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'first' }] } })
  await delay(120)
  assert.equal(s.fake.sent.filter(job => job.text === 'first').length, 4, 'the first message pauses after four attempts')
  const status = s.rt.imStatusView()[conn.id]
  assert.equal(status.state, 'error')
  assert.match(status.error, /Send failed after 4 attempts: Feishu answered 502/)
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'second' }] } })
  await delay(40)
  assert.equal(s.fake.sent.filter(job => job.text === 'second').length, 1, 'the next message is not held behind the failed one')
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error', 'a later success cannot hide an undelivered message')
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(40)
  assert.equal(s.fake.sent.filter(job => job.text === 'first').length, 5)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('a retrying send shows a retrying status before the budget runs out', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.fake.fails.push(Object.assign(new Error('Feishu answered 502'), { status: 502, retryAfter: 0.2 }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'slow' }] } })
  await delay(60)
  const status = s.rt.imStatusView()[conn.id]
  assert.equal(status.state, 'retrying')
  assert.match(status.error, /502/)
  await delay(220)
  assert.equal(s.fake.sent.filter(job => job.text === 'slow').length, 2)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('send recovery restores the adapter state, isolates chats, and keeps adapter errors visible', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 2 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  await dm(s, 'u2', 'hi')
  s.fake.sent.length = 0

  s.fake.handlers.onStatus({ state: 'reconnecting' })
  s.fake.fails.push(Object.assign(new Error('502'), { status: 502, retryAfter: 0.005 }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'during-reconnect' }] } })
  await delay(60)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'reconnecting')

  s.fake.handlers.onStatus({ state: 'ready' })
  s.rt.state.im.connections[conn.id].chats['dm-u2'].target = { botId: 'b' }
  await s.rt.save()
  s.fake.fails.push(Object.assign(new Error('chat-a-down'), { status: 403, permanent: true }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'fails-u1' }] } })
  await delay(40)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  s.emitEvent('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'ok-u2' }] } })
  await delay(40)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  assert.match(s.rt.imStatusView()[conn.id].error, /chat-a-down/)

  s.fake.handlers.onStatus({ state: 'error', error: 'handshake refused' })
  s.fake.fails.push(Object.assign(new Error('502'), { status: 502, retryAfter: 0.2 }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'retry-under-err' }] } })
  await delay(40)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  assert.equal(s.rt.imStatusView()[conn.id].error, 'handshake refused')
})

test('an approval card whose send exhausts retries is retained and re-delivered by Try again', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  const fail = () => Object.assign(new Error('Feishu answered 502'), { status: 502, retryAfter: 0.005 })
  s.fake.fails.push(fail(), fail(), fail(), fail())
  const original = new AbortController()
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: original.signal },
    () => new Promise(() => {}),
  )
  await delay(140)
  assert.equal(s.fake.sent.filter(job => /bash/.test(job.text)).length, 4)

  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(60)
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /bash/)
  assert.equal(s.fake.sent.filter(job => /bash/.test(job.text)).length, 5)
  const approvalId = card.buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: card.messageId ?? 1 })
  assert.equal((await racing)[0], 'allowed-once')
})

test('reply origin: a mid-turn part switch keeps delivering the resumed turn back to its IM chat', async (t) => {
  const s = await startSwitchHarness(t)
  const { rt, fake, prompts, tokens, agentOf, emitEvent, preStep, fireApprovals, waitHandoff, setFailCreate } = s

  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, text: 'run long task' })
  const requestId = prompts.at(-1)?.requestId
  assert.ok(requestId)
  fake.sent.length = 0

  emitEvent('a', 'turn/start', { turn: 1 })
  const step1 = await preStep('a', [{ content: [{ type: 'text', text: 'run long task' }], source: { kind: 'user', rpcId: requestId } }], 1)
  assert.equal(step1.kind, 'enter')
  emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'run long task' }] })
  emitEvent('a', 'assistant/message', { turn: 1, message: { content: [{ type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' }] } })

  tokens.set('a', 195_000)
  const step2 = await preStep('a', [], 2)
  assert.equal(step2.kind, 'reject')
  emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'pre-step' } } })

  const part2 = await waitHandoff(() => (rt.botOf('a').sessionId === 'a' ? undefined : rt.botOf('a').sessionId))
  assert.equal(part2, 's1')
  const handoffMsg = agentOf(part2).inbox.nextTurn.shift()
  assert.ok(handoffMsg)

  emitEvent(part2, 'turn/start', { turn: 1 })
  const p2Step1 = await preStep(part2, [handoffMsg], 1)
  assert.equal(p2Step1.kind, 'enter')
  emitEvent(part2, 'user/message', { source: handoffMsg.source, content: handoffMsg.content })
  const approval = fireApprovals({ agent: agentOf(part2), toolName: 'bash', reason: 'run part 2 command', signal: new AbortController().signal }, () => new Promise(() => {}))
  await delay(30)
  const card = fake.sent.find(job => /run part 2 command/.test(job.text))
  assert.ok(card)
  const approvalId = card.buttons[0].data.split(':')[1]
  await fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: card.messageId ?? 1 })
  assert.equal((await approval)[0], 'allowed-once')
  fake.sent.length = 0

  emitEvent(part2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'finished in part 2' }] } })
  emitEvent(part2, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(30)

  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['dm-u1', 'finished in part 2']])

  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, text: 'another long task' })
  const req2 = prompts.at(-1)?.requestId
  fake.sent.length = 0
  setFailCreate(true)
  tokens.set(part2, 1_000)
  emitEvent(part2, 'turn/start', { turn: 2 })
  await preStep(part2, [{ content: [{ type: 'text', text: 'another long task' }], source: { kind: 'user', rpcId: req2 } }], 1)
  emitEvent(part2, 'user/message', { source: { kind: 'user', rpcId: req2 }, content: [{ type: 'text', text: 'another long task' }] })
  emitEvent(part2, 'assistant/message', { turn: 2, message: { content: [{ type: 'tool-call', id: 'tc2', name: 'bash', arguments: '{}' }] } })
  tokens.set(part2, 195_000)
  const failStep2 = await preStep(part2, [], 2)
  assert.equal(failStep2.kind, 'reject')
  emitEvent(part2, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'pre-step' } } })

  await waitHandoff(() => part2)
  const pauseMsg = agentOf(part2).inbox.nextTurn.shift()
  assert.ok(pauseMsg)
  emitEvent(part2, 'turn/start', { turn: 3 })
  emitEvent(part2, 'user/message', { source: pauseMsg.source, content: pauseMsg.content })
  emitEvent(part2, 'assistant/message', { turn: 3, message: { content: [{ type: 'text', text: 'finished after pause fallback' }] } })
  emitEvent(part2, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await delay(30)

  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['dm-u1', 'finished after pause fallback']])
})

test('reply origin: overflow switch keeps IM origin, also after web input, and group folder switch keeps delivering room lines', async (t) => {
  const s = await startSwitchHarness(t, { cwd: id => (id === 'r1' ? '/tmp/stale-group-dir' : undefined) })
  const { rt, fake, prompts, agentOf, emitEvent, preStep, fireRequestError, waitHandoff, setIdleGate, setCreateGate, conn } = s

  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, text: 'overflow task' })
  const req1 = prompts.at(-1)?.requestId
  fake.sent.length = 0
  emitEvent('a', 'turn/start', { turn: 1 })
  await preStep('a', [{ content: [{ type: 'text', text: 'overflow task' }], source: { kind: 'user', rpcId: req1 } }], 1)
  emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: req1 }, content: [{ type: 'text', text: 'overflow task' }] })
  await fireRequestError('a', 'CONTEXT_WINDOW_EXCEEDED')
  emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'error' } })

  const part2 = await waitHandoff(() => (rt.botOf('a').sessionId === 'a' ? undefined : rt.botOf('a').sessionId))
  assert.equal(part2, 's1')
  const handoff2 = agentOf(part2).inbox.nextTurn.shift()
  assert.ok(handoff2)
  emitEvent(part2, 'turn/start', { turn: 1 })
  emitEvent(part2, 'user/message', { source: handoff2.source, content: handoff2.content })
  emitEvent(part2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'recovered after overflow' }] } })
  emitEvent(part2, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(30)
  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['dm-u1', 'recovered after overflow']])

  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, text: 'mixed task' })
  const req2 = prompts.at(-1)?.requestId
  fake.sent.length = 0
  emitEvent(part2, 'turn/start', { turn: 2 })
  await preStep(part2, [{ content: [{ type: 'text', text: 'mixed task' }], source: { kind: 'user', rpcId: req2 } }], 1)
  emitEvent(part2, 'user/message', { source: { kind: 'user', rpcId: req2 }, content: [{ type: 'text', text: 'mixed task' }] })
  emitEvent(part2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'web steer' }] })
  await fireRequestError(part2, 'CONTEXT_WINDOW_EXCEEDED')
  emitEvent(part2, 'turn/end', { turn: 2, reason: { kind: 'error' } })

  const part3 = await waitHandoff(() => (rt.botOf('a').sessionId === part2 ? undefined : rt.botOf('a').sessionId))
  assert.equal(part3, 's2')
  const handoff3 = agentOf(part3).inbox.nextTurn.shift()
  assert.ok(handoff3)
  emitEvent(part3, 'turn/start', { turn: 1 })
  emitEvent(part3, 'user/message', { source: handoff3.source, content: handoff3.content })
  emitEvent(part3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'recovered after web steer' }] } })
  emitEvent(part3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(30)
  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['dm-u1', 'recovered after web steer']])

  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, text: 'late mixed task' })
  const req3 = prompts.at(-1)?.requestId
  fake.sent.length = 0
  let releaseIdle
  setIdleGate(new Promise((resolve) => { releaseIdle = resolve }))
  emitEvent(part3, 'turn/start', { turn: 2 })
  await preStep(part3, [{ content: [{ type: 'text', text: 'late mixed task' }], source: { kind: 'user', rpcId: req3 } }], 1)
  emitEvent(part3, 'user/message', { source: { kind: 'user', rpcId: req3 }, content: [{ type: 'text', text: 'late mixed task' }] })
  await fireRequestError(part3, 'CONTEXT_WINDOW_EXCEEDED')
  emitEvent(part3, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'late web steer' }] })
  emitEvent(part3, 'turn/end', { turn: 2, reason: { kind: 'error' } })
  releaseIdle()
  setIdleGate(undefined)

  const part4 = await waitHandoff(() => (rt.botOf('a').sessionId === part3 ? undefined : rt.botOf('a').sessionId))
  assert.equal(part4, 's3')
  const handoff4 = agentOf(part4).inbox.nextTurn.shift()
  assert.ok(handoff4)
  emitEvent(part4, 'turn/start', { turn: 1 })
  emitEvent(part4, 'user/message', { source: handoff4.source, content: handoff4.content })
  emitEvent(part4, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'recovered after late web steer' }] } })
  emitEvent(part4, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(30)
  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['dm-u1', 'recovered after late web steer']])

  rt.state.im.connections[conn.id].chats.g1 = { kind: 'group', title: 'Group One', target: { roomId: 'r1' }, at: 1 }
  await rt.save()
  await fake.handlers.onMessage({ chat: { key: 'g1', kind: 'group', title: 'Group One' }, sender: { id: 'u1', name: 'U1' }, text: 'start group work', mentioned: true })
  const gReq = prompts.at(-1)?.requestId
  const room = rt.roomOf('r1')
  emitEvent('r1', 'turn/start', { turn: 1 })
  emitEvent('r1', 'user/message', { source: { kind: 'user', rpcId: gReq }, content: [{ type: 'text', text: 'start group work' }] })
  emitEvent('r1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  fake.sent.length = 0

  await rt.followFolder({ roomId: 'r1' })
  const roomPart2 = await waitHandoff(() => room.sessionId)
  assert.equal(roomPart2, 's4')
  const roomHandoff = agentOf(roomPart2).inbox.nextTurn.shift()
  assert.ok(roomHandoff)
  emitEvent(roomPart2, 'turn/start', { turn: 1 })
  emitEvent(roomPart2, 'user/message', { source: roomHandoff.source, content: roomHandoff.content })
  emitEvent(roomPart2, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  emitEvent(roomPart2, 'turn/start', { turn: 2 })
  emitEvent(roomPart2, 'user/message', {
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'e-room', senderName: 'Writer', senderSessionId: 'b', roomId: 'r1' },
    content: [{ type: 'text', text: 'member finished after switch' }],
  })
  rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'member finished after switch' })
  emitEvent(roomPart2, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === '**Writer**: member finished after switch')
  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['g1', '**Writer**: member finished after switch']])

  fake.sent.length = 0
  agentOf(roomPart2).session.header.cwd = '/tmp/stale-group-dir-2'
  let onCreateEntered
  const enteredCreate1 = new Promise((resolve) => { onCreateEntered = resolve })
  let releaseCreate1
  const waitCreate1 = new Promise((resolve) => { releaseCreate1 = resolve })
  setCreateGate(async () => { onCreateEntered(); await waitCreate1 })
  const folderSwitch1 = rt.followFolder({ roomId: 'r1' })
  await enteredCreate1
  emitEvent(roomPart2, 'turn/start', { turn: 3 })
  emitEvent(roomPart2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'web takeover while switching' }] })
  emitEvent(roomPart2, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  releaseCreate1()
  setCreateGate(undefined)
  await folderSwitch1

  const roomPart3 = await waitHandoff(() => (room.sessionId === roomPart2 ? undefined : room.sessionId))
  assert.equal(roomPart3, 's5')
  const roomHandoff3 = agentOf(roomPart3).inbox.nextTurn.shift()
  assert.ok(roomHandoff3)
  emitEvent(roomPart3, 'turn/start', { turn: 1 })
  emitEvent(roomPart3, 'user/message', { source: roomHandoff3.source, content: roomHandoff3.content })
  emitEvent(roomPart3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitEvent(roomPart3, 'turn/start', { turn: 2 })
  emitEvent(roomPart3, 'user/message', {
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'e-room-web', senderName: 'Writer', senderSessionId: 'b', roomId: 'r1' },
    content: [{ type: 'text', text: 'still reaches the group after web input' }],
  })
  rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'still reaches the group after web input' })
  emitEvent(roomPart3, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === '**Writer**: still reaches the group after web input')
  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['g1', '**Writer**: still reaches the group after web input']])

  rt.state.im.connections[conn.id].chats.g2 = { kind: 'group', title: 'Group Two', target: { roomId: 'r1' }, at: 1 }
  await rt.save()
  await fake.handlers.onMessage({ chat: { key: 'g1', kind: 'group', title: 'Group One' }, sender: { id: 'u1', name: 'U1' }, text: 'start second group work', mentioned: true })
  const gReq2 = prompts.at(-1)?.requestId
  emitEvent(roomPart3, 'turn/start', { turn: 3 })
  emitEvent(roomPart3, 'user/message', { source: { kind: 'user', rpcId: gReq2 }, content: [{ type: 'text', text: 'start second group work' }] })
  emitEvent(roomPart3, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  fake.sent.length = 0

  agentOf(roomPart3).session.header.cwd = '/tmp/stale-group-dir-3'
  let onCreateEntered2
  const enteredCreate2 = new Promise((resolve) => { onCreateEntered2 = resolve })
  let releaseCreate2
  const waitCreate2 = new Promise((resolve) => { releaseCreate2 = resolve })
  setCreateGate(async () => { onCreateEntered2(); await waitCreate2 })
  const folderSwitch2 = rt.followFolder({ roomId: 'r1' })
  await enteredCreate2
  await fake.handlers.onMessage({ chat: { key: 'g2', kind: 'group', title: 'Group Two' }, sender: { id: 'u1', name: 'U1' }, text: 'takeover from g2', mentioned: true })
  const g2Req = prompts.at(-1)?.requestId
  emitEvent(roomPart3, 'turn/start', { turn: 4 })
  emitEvent(roomPart3, 'user/message', { source: { kind: 'user', rpcId: g2Req }, content: [{ type: 'text', text: 'takeover from g2' }] })
  emitEvent(roomPart3, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  releaseCreate2()
  setCreateGate(undefined)
  await folderSwitch2

  const roomPart4 = await waitHandoff(() => (room.sessionId === roomPart3 ? undefined : room.sessionId))
  assert.equal(roomPart4, 's6')
  const roomHandoff4 = agentOf(roomPart4).inbox.nextTurn.shift()
  assert.ok(roomHandoff4)
  emitEvent(roomPart4, 'turn/start', { turn: 1 })
  emitEvent(roomPart4, 'user/message', { source: roomHandoff4.source, content: roomHandoff4.content })
  emitEvent(roomPart4, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitEvent(roomPart4, 'turn/start', { turn: 2 })
  emitEvent(roomPart4, 'user/message', {
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'e-room-g2', senderName: 'Writer', senderSessionId: 'b', roomId: 'r1' },
    content: [{ type: 'text', text: 'must not leak to g1 after g2 takeover' }],
  })
  rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'must not leak to g1 after g2 takeover' })
  emitEvent(roomPart4, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await rt.save()
  assert.deepEqual(fake.sent.filter(job => job.chat.key === 'g1'), [])

  await fake.handlers.onMessage({ chat: { key: 'g1', kind: 'group', title: 'Group One' }, sender: { id: 'u1', name: 'U1' }, text: 'start third group work', mentioned: true })
  const gReq3 = prompts.at(-1)?.requestId
  emitEvent(roomPart4, 'turn/start', { turn: 3 })
  emitEvent(roomPart4, 'user/message', { source: { kind: 'user', rpcId: gReq3 }, content: [{ type: 'text', text: 'start third group work' }] })
  emitEvent(roomPart4, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  fake.sent.length = 0

  agentOf(roomPart4).session.header.cwd = '/tmp/stale-group-dir-4'
  await rt.followFolder({ roomId: 'r1' })
  const roomPart5 = await waitHandoff(() => (room.sessionId !== roomPart4 && [...rt.switchJobs()].length === 0 ? room.sessionId : undefined))
  assert.equal(roomPart5, 's7')
  const roomHandoff5 = agentOf(roomPart5).inbox.nextTurn.shift()
  assert.ok(roomHandoff5)
  emitEvent(roomPart5, 'turn/start', { turn: 1 })
  emitEvent(roomPart5, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'web takeover before handoff' }] })
  emitEvent(roomPart5, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitEvent(roomPart5, 'turn/start', { turn: 2 })
  emitEvent(roomPart5, 'turn/end', { turn: 2, reason: { kind: 'aborted' } })
  emitEvent(roomPart5, 'turn/start', { turn: 3 })
  emitEvent(roomPart5, 'user/message', { source: roomHandoff5.source, content: roomHandoff5.content })
  rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'the handed-off g1 work still answers g1' })
  emitEvent(roomPart5, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await waitForSend(s, entry => entry.text === '**Writer**: the handed-off g1 work still answers g1')
  assert.deepEqual(fake.sent.map(job => [job.chat.key, job.text]), [['g1', '**Writer**: the handed-off g1 work still answers g1']])

  await fake.handlers.onMessage({ chat: { key: 'g1', kind: 'group', title: 'Group One' }, sender: { id: 'u1', name: 'U1' }, text: 'start fourth group work', mentioned: true })
  const gReq4 = prompts.at(-1)?.requestId
  emitEvent(roomPart5, 'turn/start', { turn: 4 })
  emitEvent(roomPart5, 'user/message', { source: { kind: 'user', rpcId: gReq4 }, content: [{ type: 'text', text: 'start fourth group work' }] })
  emitEvent(roomPart5, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  fake.sent.length = 0

  agentOf(roomPart5).session.header.cwd = '/tmp/stale-group-dir-5'
  await rt.followFolder({ roomId: 'r1' })
  const roomPart6 = await waitHandoff(() => (room.sessionId !== roomPart5 && [...rt.switchJobs()].length === 0 ? room.sessionId : undefined))
  assert.equal(roomPart6, 's8')
  const roomHandoff6 = agentOf(roomPart6).inbox.nextTurn.shift()
  assert.ok(roomHandoff6)
  await fake.handlers.onMessage({ chat: { key: 'g2', kind: 'group', title: 'Group Two' }, sender: { id: 'u1', name: 'U1' }, text: 'claim s8 from g2', mentioned: true })
  const g2Req2 = prompts.at(-1)?.requestId
  emitEvent(roomPart6, 'turn/start', { turn: 1 })
  emitEvent(roomPart6, 'user/message', { source: { kind: 'user', rpcId: g2Req2 }, content: [{ type: 'text', text: 'claim s8 from g2' }] })
  emitEvent(roomPart6, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitEvent(roomPart6, 'turn/start', { turn: 2 })
  emitEvent(roomPart6, 'turn/end', { turn: 2, reason: { kind: 'aborted' } })
  emitEvent(roomPart6, 'turn/start', { turn: 3 })
  emitEvent(roomPart6, 'user/message', { source: roomHandoff6.source, content: roomHandoff6.content })
  rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'must not leak to g1 after pendingReset g2 claim' })
  emitEvent(roomPart6, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await rt.save()
  assert.deepEqual(fake.sent.filter(job => job.chat.key === 'g1'), [])
})

test('im-retry while reconnecting preserves retrying sends and reserved cards instead of dropping runner queues', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  s.fake.fails.push(Object.assign(new Error('502'), { status: 502, retryAfter: 30 }))
  const original = new AbortController()
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'queued-card', signal: original.signal },
    () => new Promise(() => {}),
  )
  await delay(20)
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'after-card' }] } })
  s.fake.handlers.onStatus({ state: 'reconnecting' })
  await delay(20)

  assert.equal(s.fake.sent.filter(job => /queued-card/.test(job.text)).length, 1)
  assert.equal(s.fake.sent.filter(job => job.text === 'after-card').length, 0)
  s.fake.sent.length = 0
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(40)
  const deliveredCard = s.fake.sent.findLast(job => /queued-card/.test(job.text))
  const deliveredFollowUp = s.fake.sent.findLast(job => job.text === 'after-card')
  assert.ok(deliveredCard, 'card queued in runner.queues must survive stop() during im-retry')
  assert.ok(deliveredFollowUp, 'queued message behind card must survive stop() during im-retry')
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')

  const approvalId = deliveredCard.buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: deliveredCard.messageId ?? 1 })
  assert.equal((await racing)[0], 'allowed-once')
})

test('im-retry keeps retained failed sends and card reservations when reconnect fails before a later retry succeeds', async (t) => {
  let rejectConnect = false
  const fake = fakeAdapter()
  const realConnect = fake.connect.bind(fake)
  fake.connect = (fields, env, handlers) => {
    if (rejectConnect) throw new Error('handshake refused')
    return realConnect(fields, env, handlers)
  }
  const s = await start({ adapter: fake })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  s.fake.fails.push(Object.assign(new Error('forbidden'), { status: 403, permanent: true }))
  const original = new AbortController()
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'retry-survives', signal: original.signal },
    () => new Promise(() => {}),
  )
  await delay(30)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')

  s.fake.handlers.onStatus({ state: 'error', error: 'socket closed' })
  rejectConnect = true
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  assert.match(s.rt.imStatusView()[conn.id].error, /handshake refused/)

  rejectConnect = false
  s.fake.sent.length = 0
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(40)
  const card = s.fake.sent.findLast(job => /retry-survives/.test(job.text))
  assert.ok(card, 'failed approval card must not be deleted when an earlier im-retry fails to start a runner')
  const approvalId = card.buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: card.messageId ?? 1 })
  assert.equal((await racing)[0], 'allowed-once')
})

test('stopping a runner mid-send retains the interrupted send and does not resurrect retry timers on the dead runner', async (t) => {
  let releaseSend
  let stopRejected = false
  const fake = fakeAdapter()
  const realConnect = fake.connect.bind(fake)
  fake.connect = (fields, env, handlers) => {
    const handle = realConnect(fields, env, handlers)
    const origSend = handle.send
    let stopped = false
    let holdNext = false
    fake.holdNextSend = () => { holdNext = true }
    return {
      ...handle,
      send: async (chat, body) => {
        if (holdNext) {
          holdNext = false
          fake.sent.push({ chat, ...body })
          await new Promise((_, reject) => {
            releaseSend = () => reject(Object.assign(new Error('502 during stop'), { status: 502, retryAfter: 0.01 }))
          })
        }
        if (stopped) stopRejected = true
        return origSend(chat, body)
      },
      stop: () => { stopped = true; handle.stop() },
    }
  }
  const s = await start({ adapter: fake })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  fake.holdNextSend()
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'in-flight' }] } })
  await delay(20)
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  releaseSend()
  await delay(40)
  assert.equal(stopRejected, false, 'stopped runner must not schedule another retry send')

  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  s.fake.sent.length = 0
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(40)
  assert.equal(s.fake.sent.filter(job => job.text === 'in-flight').length, 1)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('im-retry keeps an interrupted in-flight send ahead of queued followers when it rejects after reconnect', async (t) => {
  let releaseSend
  const fake = fakeAdapter()
  const realConnect = fake.connect.bind(fake)
  let holdNext = false
  fake.holdNextSend = () => { holdNext = true }
  fake.connect = (fields, env, handlers) => {
    const handle = realConnect(fields, env, handlers)
    const origSend = handle.send
    return {
      ...handle,
      send: async (chat, body) => {
        if (holdNext) {
          holdNext = false
          await new Promise((_, reject) => {
            releaseSend = () => reject(Object.assign(new Error('502 after reconnect'), { status: 502, retryAfter: 0.01 }))
          })
        }
        return origSend(chat, body)
      },
    }
  }
  const s = await start({ adapter: fake })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  fake.holdNextSend()
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'first-A' }] } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'second-B' }] } })
  await delay(20)
  s.fake.handlers.onStatus({ state: 'reconnecting' })
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(30)
  assert.deepEqual(s.fake.sent.map(job => job.text), [], 'queued follower must wait until interrupted in-flight send settles')

  releaseSend()
  await delay(40)
  assert.deepEqual(s.fake.sent.map(job => job.text), ['first-A', 'second-B'])
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('im-retry clears retrying status when an interrupted single send drops after reconnect', async (t) => {
  let releaseSend
  const fake = fakeAdapter()
  const realConnect = fake.connect.bind(fake)
  let holdNext = false
  fake.holdNextSend = () => { holdNext = true }
  fake.connect = (fields, env, handlers) => {
    const handle = realConnect(fields, env, handlers)
    const origSend = handle.send
    return {
      ...handle,
      send: async (chat, body) => {
        if (holdNext) {
          holdNext = false
          await new Promise((_, reject) => {
            releaseSend = () => reject(Object.assign(new Error('stopped mid-send'), { stopped: true }))
          })
        }
        return origSend(chat, body)
      },
    }
  }
  const s = await start({ adapter: fake })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  fake.holdNextSend()
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'cancelled-on-stop' }] } })
  await delay(20)
  s.fake.handlers.onStatus({ state: 'reconnecting' })
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  assert.equal(s.rt.imStatusView()[conn.id].state, 'retrying')

  releaseSend()
  await delay(30)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('a group attachment uploads under the group current Session, not the id it started with', async (t) => {
  const seed = TEAM()
  seed.rooms.r1.sessionId = 'r1-part2'
  const uploads = []
  const s = await start({
    seed,
    services: {
      fileUploads: {
        uploadStream: async ({ sessionId, name }) => {
          uploads.push({ sessionId, name })
          return { receiptId: `receipt-${name}` }
        },
      },
    },
  })
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'User u1', at: 1 })
  await s.rt.save()
  await gm(s, 'u1', '@fakebot hello group')
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  await gm(s, 'u1', 'see the plan', { files: [{ name: 'plan.txt', data: Buffer.from('plan') }] })
  assert.deepEqual(uploads, [{ sessionId: 'r1-part2', name: 'plan.txt' }], 'the receipt goes to the Session that takes the message')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'r1-part2', 'the message itself goes to the current part')
  assert.deepEqual(s.prompts[0].content.at(-1), { type: 'file', receiptId: 'receipt-plan.txt' })
})

test('a failed add keeps the network reason under "fetch failed"', async (t) => {
  const adapter = fakeAdapter()
  adapter.check = async () => {
    throw Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), { code: 'ENOTFOUND' }),
    })
  }
  const s = await start({ adapter })
  t.after(s.stop)
  await assert.rejects(() => add(s), error => {
    assert.match(error.message, /fetch failed: getaddrinfo ENOTFOUND api\.telegram\.org/)
    return true
  })
})

test('a failed add does not echo the token back', async (t) => {
  const adapter = fakeAdapter()
  adapter.check = async () => {
    throw Object.assign(new TypeError('fetch failed'), {
      cause: new Error('connect ECONNREFUSED https://api.telegram.org/bottok-1234/getMe'),
    })
  }
  const s = await start({ adapter })
  t.after(s.stop)
  await assert.rejects(() => add(s), error => {
    assert.match(error.message, /ECONNREFUSED/)
    assert.ok(!error.message.includes('tok-1234'), 'the token is redacted')
    return true
  })
})

test('a failed update keeps the network reason and redacts a secret as it appears in a URL', async (t) => {
  const adapter = fakeAdapter()
  const s = await start({ adapter })
  t.after(s.stop)
  const conn = await add(s)
  adapter.check = async () => {
    throw Object.assign(new TypeError('fetch failed'), {
      cause: new Error('connect ECONNREFUSED https://api.telegram.org/botnew%2Btok%2F1/getMe'),
    })
  }
  await assert.rejects(() => s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'new+tok/1' } }), error => {
    assert.match(error.message, /fetch failed: connect ECONNREFUSED/)
    assert.ok(!error.message.includes('new%2Btok%2F1'), 'the encoded token is redacted')
    return true
  })
})

test('a card with several questions shows them in IM without buttons, and a number does not answer it', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  const options = [{ label: 'Merge' }, { label: 'Not yet' }]
  s.rt.openCard('question', 'a', {
    id: 'q1', header: 'PR #1207', question: 'Merge?', options,
    questions: [{ id: 'p1', header: 'PR #1207', question: 'Merge?', options }, { id: 'p2', header: 'PR #1208', question: 'Merge?', options }],
  })
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.find(entry => /PR #1207/.test(entry.text ?? ''))
  assert.ok(card, 'the card is sent')
  assert.equal(card.buttons, undefined)
  assert.match(card.text, /\n1\. PR #1207: Merge\? — Merge \/ Not yet\n2\. PR #1208: Merge\? — Merge \/ Not yet$/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a !== undefined, 'a press on one option does not settle the card')
})

test('a group card reaches the chat the group talks in, with buttons, and a tap answers it in the group', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  await gm(s, 'u1', 'status?')
  s.imTurn('r1')
  s.emitEvent('r1', 'turn/end', {})
  s.fake.sent.length = 0
  s.prompts.length = 0
  s.rt.openCard('question', 'r1', { id: 'q1', askedBy: 'b', botId: 'b', roomId: 'r1', callId: 'c1', callSessionId: 'b-ops', question: 'Merge PR #1207?', options: [{ label: 'Merge' }, { label: 'Not yet' }] })
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.find(entry => entry.buttons !== undefined)
  assert.ok(card, 'the group card is sent with buttons')
  assert.equal(card.chat.key, 'g1')
  assert.match(card.text, /^Writer asks: Merge PR #1207\?/)
  assert.deepEqual(card.buttons.map(button => button.data), ['q:q1:0', 'q:q1:1'])
  assert.equal(s.fake.sent.filter(entry => entry.buttons !== undefined).length, 1, 'no other chat gets the card')
  await s.fake.handlers.onAction({ chat: { key: 'g1', kind: 'group', title: 'G' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: card.messageId ?? 1 })
  assert.equal(s.rt.state.questions.r1, undefined)
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'r1')
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: '@Writer\nMerge PR #1207? Merge' }])
  assert.match(s.prompts[0].requestId, /^im:telegram:/)
})

test('a group card stays off IM while the group talks in the app', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.rt.openCard('question', 'r1', { id: 'q1', askedBy: 'b', botId: 'b', roomId: 'r1', question: 'Merge?', options: [{ label: 'Merge' }] })
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.sent.filter(entry => entry.buttons !== undefined).length, 0)
})

test('a board push reaches the Main Bot\'s direct chats only, and a reply to it goes to the card', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  await gm(s, 'u1', 'hi group')
  const before = s.fake.sent.length
  assert.equal(await s.rt.imPush({ text: 'Writer · LIFE-7: asks "Fix CI": ship?', cardId: 'c_1', botId: 'b' }), 1)
  await s.flush()
  const pushed = s.fake.sent.slice(before)
  assert.deepEqual(pushed.map(sent => [sent.chat.key, sent.text]), [['dm-u1', 'Writer · LIFE-7: asks "Fix CI": ship?']])
  const messageId = before + 1

  const notes = []
  s.rt.cardNote = async (note) => { notes.push(note); return true }
  const prompts = s.prompts.length
  await dm(s, 'u1', 'yes, ship it', { replyTo: messageId })
  assert.deepEqual(notes.map(note => [note.cardId, note.text]), [['c_1', 'yes, ship it']])
  assert.match(notes[0].requestId, /^im:telegram:/)
  assert.equal(s.prompts.length, prompts)

  s.rt.cardNote = async () => false
  s.rt.cardSession = (botId, cardId) => (botId === 'b' && cardId === 'c_1' ? 'ct-1' : undefined)
  await dm(s, 'u1', 'and tag it', { replyTo: messageId })
  assert.deepEqual([s.prompts.at(-1).sessionId, s.prompts.at(-1).content[0].text, s.prompts.at(-1).mode], ['ct-1', 'and tag it', 'queue'])

  s.rt.cardSession = () => undefined
  await dm(s, 'u1', 'never mind', { replyTo: messageId })
  assert.equal(s.prompts.at(-1).sessionId, 'a')
  assert.equal(s.prompts.at(-1).content[0].text, '[A reply to your message about card c_1] never mind')

  await dm(s, 'u1', 'plain', { replyTo: 999 })
  assert.deepEqual([s.prompts.at(-1).sessionId, s.prompts.at(-1).content[0].text], ['a', 'plain'])
})

test('a push reply over the limit is refused and reported', async (t) => {
  const s = await start()
  t.after(s.stop)
  const boardCtx = fakeContext()
  const board = installBoard(boardCtx, { file: join(s.home, 'board.json'), adoptMs: -1, waitPollMs: -1, watchMs: -1, mergePollMs: -1 }, {
    ...s.rt.companions, identity: { ownerOfSession: s.rt.ownerOfSession }, tools: boardCtx.tools, connection: boardCtx.connection,
  })
  t.after(() => board.dispose())
  const added = await board.handle('add', { title: 'Fix CI', assignee: 'b', brief: 'Check the build.' })
  assert.equal(added.ok, true)
  const [cardId] = Object.keys(added.value.cards)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  assert.equal(await s.rt.imPush({ text: 'Writer asks: ship?', cardId, botId: 'b' }), 1)
  await s.flush()
  const replyTo = s.fake.sent.length
  let fallbacks = 0
  s.rt.cardSession = () => { fallbacks += 1; return 'ct-1' }
  const before = s.prompts.length

  await dm(s, 'u1', '🙂'.repeat(20_001), { replyTo })
  assert.deepEqual(s.fake.sent.slice(replyTo).map(sent => [sent.chat.key, sent.text]), [
    ['dm-u1', 'The note is 20001 characters; the limit is 20000. Shorten it and send it again.'],
  ])
  await dm(s, 'u1', '  \u00a0\u200b\n ', { replyTo })
  assert.deepEqual([s.fake.sent.at(-1).chat.key, s.fake.sent.at(-1).text], ['dm-u1', 'Write a note first.'])
  assert.equal(s.prompts.length, before)
  assert.equal(fallbacks, 0)
  assert.deepEqual(board.store.read().cards[cardId].notes, [])
})

test('a reply to a finished card the user owns still reaches the Main Bot', async (t) => {
  const s = await start()
  t.after(s.stop)
  const boardCtx = fakeContext()
  const board = installBoard(boardCtx, { file: join(s.home, 'board.json'), adoptMs: -1, waitPollMs: -1, watchMs: -1, mergePollMs: -1 }, {
    ...s.rt.companions, identity: { ownerOfSession: s.rt.ownerOfSession }, tools: boardCtx.tools, connection: boardCtx.connection,
  })
  t.after(() => board.dispose())
  const added = await board.handle('add', { title: 'Fix CI', assignee: 'user', brief: 'Check the build.' })
  assert.equal(added.ok, true)
  const [cardId] = Object.keys(added.value.cards)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  assert.equal(await s.rt.imPush({ text: 'Writer finished the build.', cardId, botId: 'b' }), 1)
  await s.flush()
  const replyTo = s.fake.sent.length
  const done = await board.handle('move', { id: cardId, status: 'done' })
  assert.equal(done.value.cards[cardId].status, 'done')
  await s.flush()
  const outgoing = s.fake.sent.length
  const prompts = s.prompts.length

  await dm(s, 'u1', 'Thanks, ship it tomorrow.', { replyTo })
  const [received] = s.prompts.slice(prompts)
  assert.equal(s.prompts.length, prompts + 1)
  assert.equal(received.sessionId, 'a')
  assert.equal(received.content[0].text, `[A reply to your message about card ${cardId}] Thanks, ship it tomorrow.`)
  assert.equal(s.fake.sent.length, outgoing)
  assert.deepEqual(board.store.read().cards[cardId].notes, [])
})

test('a reply to a finished card assigned to a bot is noted and delivered like before', async (t) => {
  const s = await start()
  t.after(s.stop)
  const boardCtx = fakeContext()
  const board = installBoard(boardCtx, { file: join(s.home, 'board.json'), adoptMs: -1, waitPollMs: -1, watchMs: -1, mergePollMs: -1 }, {
    ...s.rt.companions, identity: { ownerOfSession: s.rt.ownerOfSession }, tools: boardCtx.tools, connection: boardCtx.connection,
  })
  t.after(() => board.dispose())
  const added = await board.handle('add', { title: 'Fix CI', assignee: 'b', brief: 'Check the build.' })
  assert.equal(added.ok, true)
  const [cardId] = Object.keys(added.value.cards)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  assert.equal(await s.rt.imPush({ text: 'Writer finished the build.', cardId, botId: 'b' }), 1)
  await s.flush()
  const replyTo = s.fake.sent.length
  const done = await board.handle('move', { id: cardId, status: 'done' })
  assert.equal(done.value.cards[cardId].status, 'done')
  await s.flush()
  const outgoing = s.fake.sent.length
  const prompts = s.prompts.length
  const text = 'Thanks, ship it tomorrow.'

  await dm(s, 'u1', text, { replyTo })

  assert.deepEqual(s.prompts.slice(prompts).map(prompt => [prompt.sessionId, prompt.content[0].text]), [
    ['b', `Note on card ${cardId} "Fix CI": ${text}`],
  ])
  assert.deepEqual(board.store.read().cards[cardId].notes.map(note => ({ by: note.by, text: note.text })), [{ by: 'user', text }])
  assert.equal(s.fake.sent.length, outgoing)
})

test('no Main Bot, no push', async (t) => {
  const seed = TEAM()
  seed.mainBotIds = []
  const s = await start({ seed })
  t.after(s.stop)
  await add(s)
  assert.equal(await s.rt.imPush({ text: 'x' }), 0)
})

test('a plain DM to the Main Bot after a board push carries that push as context once', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  assert.equal(await s.rt.imPush({ text: 'Writer · c_76: done "Review PR #76": migration may lock table', cardId: 'c_76', botId: 'b' }), 1)
  await s.flush()

  const before = s.prompts.length
  await dm(s, 'u1', 'what about locking the table?')
  assert.equal(s.prompts.length, before + 1)
  const firstText = s.prompts.at(-1).content[0].text
  assert.match(firstText, /Recent board notifications shown to the user in this chat/)
  assert.match(firstText, /Review PR #76/)
  assert.match(firstText, /what about locking the table\?/)

  await dm(s, 'u1', 'next question')
  assert.equal(s.prompts.at(-1).content[0].text, 'next question')
})

test('questions, approvals, secrets and views without an IM origin forward to the Main Bot direct chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['dm-u1'] = { kind: 'direct', title: 'U1', at: 1 }
  s.rt.state.prefs.pushSurface = 'telegram'
  await s.rt.save()
  await s.flush()
  s.fake.sent.length = 0

  // Worker Bot (b) asks a question started from Web (no IM origin).
  s.emitEvent('b', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'from web' }] })
  s.rt.openCard('question', 'b', { id: 'qw-worker', question: 'Deploy to prod?', options: [{ label: 'Yes' }, { label: 'No' }] })
  await s.rt.save()
  const qCard = await waitForSend(s, entry => entry.buttons?.[0]?.data === 'q:qw-worker:0')
  assert.equal(qCard.chat.key, 'dm-u1')
  assert.match(qCard.text, /Writer asks: Deploy to prod\?/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:qw-worker:0', messageId: 1 })
  assert.equal(s.rt.state.questions.b, undefined, 'button press answered the worker question')

  // Worker Bot (b) triggers an approval with no IM origin.
  s.fake.sent.length = 0
  const decision = s.fireApprovals({ agent: { id: 'b' }, toolName: 'bash', reason: 'run migration', signal: new AbortController().signal }, () => new Promise(() => {}))
  const aCard = await waitForSend(s, entry => entry.buttons?.[0]?.data.startsWith('a:'))
  assert.equal(aCard.chat.key, 'dm-u1')
  assert.match(aCard.text, /Writer asks for approval: bash/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: aCard.buttons[0].data, messageId: 2 })
  assert.deepEqual(await decision, ['allowed-once'])

  // Worker Bot (b) requests a secret and shares a view with no IM origin.
  s.fake.sent.length = 0
  const secret = { id: 's-worker', botId: 'b', name: 'PROD_TOKEN', purpose: 'deploy', status: 'pending', askedAt: 1 }
  s.rt.state.secretRequests = { b: [secret] }
  s.rt.cardEvent('card.open', 'secret', 'b', secret)
  s.rt.openCard('view', 'b', { id: 'v-worker', title: 'Release checklist', view: { type: 'text', text: 'Check staging' } })
  await s.rt.save()
  const secretCard = await waitForSend(s, entry => entry.text?.includes('PROD_TOKEN'))
  const viewCard = await waitForSend(s, entry => entry.text?.includes('Release checklist'))
  assert.equal(secretCard.chat.key, 'dm-u1')
  assert.equal(viewCard.chat.key, 'dm-u1')
})

test('board ask push sends inline buttons and pressing one records the choice on the card', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['dm-u1'] = { kind: 'direct', title: 'U1', at: 1 }
  s.rt.state.prefs.pushSurface = 'telegram'
  await s.rt.save()
  await s.flush()
  s.fake.sent.length = 0

  const ask = { id: 'n_1', title: 'Deploy', text: 'Ship now?', cardId: 'c_1', botId: 'b', options: ['Đồng ý', 'Không đồng ý'] }
  s.rt.cardEvent('card.open', 'board', undefined, ask)
  await s.rt.save()
  await s.flush()
  const askMsg = s.fake.sent.at(-1)
  assert.equal(askMsg.chat.key, 'dm-u1')
  assert.deepEqual(askMsg.buttons.map(button => button.label), ['Đồng ý', 'Không đồng ý'])
  assert.match(askMsg.buttons[0].data, /^b:n_1:0$/)

  const notes = []
  s.rt.answerBoardAsk = async (note) => {
    if (notes.length !== 0) return { error: 'This card is already closed', code: 'bot/stale' }
    notes.push(note)
    s.rt.cardEvent('card.closed', 'board', undefined, ask, { outcome: 'answered', picked: note.answer })
    await s.rt.save()
    return {}
  }
  await s.fake.handlers.onAction({
    chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
    sender: { id: 'u1', name: 'U1' },
    data: askMsg.buttons[0].data,
    messageId: 1,
  })
  await s.flush()
  assert.deepEqual(notes.map(note => [note.id, note.answer]), [['n_1', 'Đồng ý']])
  assert.ok(s.fake.edited.some(edit => edit.text.endsWith('— Đồng ý')), 'board ask message edited with chosen option')

  const beforeStale = s.fake.sent.length
  await s.fake.handlers.onAction({
    chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
    sender: { id: 'u1', name: 'U1' },
    data: askMsg.buttons[1].data,
    messageId: 1,
  })
  await s.flush()
  assert.equal(notes.length, 1, 'second press does not send another note')
  assert.match(s.fake.sent[beforeStale].text, /already answered/)
})

test('a board ask reaches the home chat after the user last wrote on the web', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['dm-u1'] = { kind: 'direct', title: 'U1', at: 1 }
  delete s.rt.state.prefs.pushSurface
  s.rt.state.surfaceUse = { b: 'web' }
  await s.rt.save()
  await s.flush()
  s.fake.sent.length = 0

  const ask = { id: 'n_2', title: 'Deploy', text: 'Ship now?', cardId: 'c_2', botId: 'b', options: ['Yes', 'No'] }
  s.rt.cardEvent('card.open', 'board', undefined, ask)
  await s.rt.save()
  const askMsg = await waitForSend(s, entry => entry.text?.includes('Ship now?'))
  assert.equal(askMsg.chat.key, 'dm-u1')
})

test('learning skill and AGENTS.md proposals forward to IM with Approve/Decline buttons and reply-to revise', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['dm-u1'] = { kind: 'direct', title: 'U1', at: 1 }
  await s.rt.save()
  await s.flush()
  s.fake.sent.length = 0

  const proposals = {
    b: [
      {
        id: 'prop-skill-1',
        kind: 'skill',
        action: 'update',
        botId: 'b',
        name: 'release-checks',
        description: 'Run e2e before merging PRs',
        content: '- Always run local e2e before merge',
        why: 'User asked to verify e2e on latest commit',
      },
      {
        id: 'prop-agents-1',
        kind: 'agents',
        botId: 'b',
        folder: '/repo/app',
        edits: [{ op: 'add', after: '', text: '- Run npm test before commit', why: 'Prevent regressions' }],
      },
    ],
  }
  const calls = []
  s.rt.learningView = () => proposals
  s.rt.learningEndpoint = async (endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'learning-answer') {
      proposals.b = proposals.b.filter(entry => entry.id !== body.id)
      return { applied: body.approve }
    }
    return { revised: true, id: 'prop-agents-2' }
  }
  s.rt.publishFeed('learning.changed', {})
  await s.flush()

  const skillCard = s.fake.sent.find(entry => entry.buttons?.[0]?.data === 'l:prop-skill-1:approve')
  const agentsCard = s.fake.sent.find(entry => entry.buttons?.[0]?.data === 'l:prop-agents-1:approve')
  assert.ok(skillCard, 'skill update proposal forwarded to IM')
  assert.match(skillCard.text, /Writer proposes updating skill "release-checks"/)
  assert.match(skillCard.text, /Run e2e before merging PRs/)
  assert.deepEqual(skillCard.buttons.map(button => button.label), ['Approve', 'Decline'])
  assert.ok(agentsCard, 'AGENTS.md proposal forwarded to IM')
  assert.match(agentsCard.text, /Writer proposes updating AGENTS\.md \(\/repo\/app\)/)

  // Approve the skill proposal via button.
  await s.fake.handlers.onAction({
    chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'l:prop-skill-1:approve',
    messageId: 1,
  })
  await s.flush()
  assert.deepEqual(calls[0], { endpoint: 'learning-answer', body: { id: 'prop-skill-1', approve: true } })
  assert.ok(s.fake.edited.some(edit => edit.text.endsWith('— approved')))

  // Reply to the AGENTS.md proposal message to request a revision.
  const agentsMessageId = s.fake.sent.indexOf(agentsCard) + 1
  await dm(s, 'u1', 'also mention lint', { replyTo: agentsMessageId })
  await s.flush()
  assert.deepEqual(calls[1], { endpoint: 'learning-revise', body: { id: 'prop-agents-1', note: 'also mention lint' } })
  assert.ok(s.fake.sent.some(entry => /Revision requested\./.test(entry.text)))
})

const FORUM = { key: '-100', kind: 'group', title: 'Trop', forum: true }
const inTopic = (thread) => ({ ...FORUM, key: `-100#${thread}` })
async function forumStart(t) {
  const s = await start({ adapter: fakeAdapter({ topics: true }) })
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  return { s, conn }
}

test('Telegram typing goes to the topic that opened the turn', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { s } = await forumStart(t)
  await gm(s, 'u1', '/start', { chat: FORUM })
  await gm(s, 'u1', 'Check this here', { chat: inTopic(9558) })
  s.imTurn('a')
  t.mock.timers.tick(4000)
  await waitFor(() => s.fake.typed[0], 'Expected Telegram typing did not arrive')
  assert.deepEqual(s.fake.typed.map(entry => entry.key), ['-100#9558'])
})

test('a forum group binds to the account\'s Bot and talks in a home topic of its own', async (t) => {
  const { s, conn } = await forumStart(t)
  await gm(s, 'u1', '/start', { chat: FORUM })
  await s.flush()
  const chat = s.rt.state.im.connections[conn.id].chats['-100']
  assert.deepEqual([chat.forum, chat.target], [true, { botId: 'a' }])
  assert.deepEqual(s.fake.topicCalls, [['create', '-100', 'Chief']])
  assert.deepEqual(s.fake.sent.map(sent => sent.chat.key), ['-100#100'])
  assert.match(s.fake.sent[0].text, /talk to Chief in this topic/)

  await gm(s, 'u1', 'status?', { chat: inTopic(100), mentioned: false })
  assert.deepEqual([s.prompts.at(-1).sessionId, s.prompts.at(-1).content[0].text], ['a', 'status?'])
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'all green' }] } })
  await s.flush()
  assert.deepEqual([s.fake.sent.at(-1).chat.key, s.fake.sent.at(-1).text], ['-100#100', 'all green'])

  const prompts = s.prompts.length
  await gm(s, 'u1', 'chatter elsewhere', { chat: inTopic(9558), mentioned: false })
  await gm(s, 'u1', 'chatter in General', { chat: FORUM, mentioned: false })
  assert.equal(s.prompts.length, prompts, 'other topics need a mention')
  await gm(s, 'u1', 'hey bot', { chat: inTopic(9558) })
  assert.equal(s.prompts.length, prompts + 1)
})

test('a bare number in the forum home topic is a message; a number in reply to the card answers it', async (t) => {
  const { s } = await forumStart(t)
  await gm(s, 'u1', '/start', { chat: FORUM })
  await gm(s, 'u1', 'status?', { chat: inTopic(100), mentioned: false })
  s.imTurn('a')
  s.rt.openCard('question', 'a', { id: 'q1', question: 'How many?', multiSelect: true, options: [{ label: 'one' }, { label: 'two' }] })
  await s.rt.save()
  await s.flush()
  const cardAt = s.fake.sent.findIndex(sent => /How many\?/.test(sent.text ?? ''))
  assert.ok(cardAt >= 0, 'the card reaches the home topic')
  s.prompts.length = 0
  await gm(s, 'u1', '2', { chat: inTopic(100), mentioned: false })
  assert.ok(s.rt.state.questions.a !== undefined, 'a bare number leaves the card open')
  assert.deepEqual(s.prompts.map(prompt => prompt.content[0].text), ['2'])
  await gm(s, 'u1', '1 2', { chat: inTopic(100), mentioned: false, replyTo: cardAt + 1 })
  assert.equal(s.rt.state.questions.a, undefined, 'a number in reply to the card answers it')
})

test('board pushes go to one forum topic per project instead of the direct chat', async (t) => {
  const { s } = await forumStart(t)
  await dm(s, 'u1', 'hi')
  await gm(s, 'u1', '/start', { chat: FORUM })
  await s.flush()
  const cards = { c_1: { title: 'Fix CI', project: 'IAM', open: true }, c_2: { title: 'OTP mail', project: 'iam', open: true }, c_3: { title: 'Loose end', open: true } }
  s.rt.cardInfo = cardId => cards[cardId]
  const before = s.fake.sent.length
  for (const cardId of ['c_1', 'c_2', 'c_3']) assert.equal(await s.rt.imPush({ text: `Writer · ${cardId}: asks`, cardId, botId: 'b' }), 1)
  assert.equal(await s.rt.imPush({ text: 'Morning digest' }), 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.slice(before).map(sent => sent.chat.key), ['-100#101', '-100#101', '-100#100', '-100#100'])
  assert.deepEqual(s.fake.topicCalls, [['create', '-100', 'Chief'], ['create', '-100', 'IAM']])

  const notes = []
  s.rt.cardNote = async (note) => { notes.push(note); return true }
  await gm(s, 'u1', 'yes, ship it', { chat: inTopic(101), mentioned: false, replyTo: before + 2 })
  assert.deepEqual(notes.map(note => [note.cardId, note.text]), [['c_2', 'yes, ship it']])

  await gm(s, 'u1', 'how is IAM going?', { chat: inTopic(101), mentioned: false })
  assert.deepEqual([s.prompts.at(-1).sessionId, s.prompts.at(-1).content[0].text], ['a', '[Written in the chat\'s topic for project IAM] how is IAM going?'])
})

test('a card thread types and replies in its project\'s topic, labelled with the card', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { s } = await forumStart(t)
  await gm(s, 'u1', '/start', { chat: FORUM })
  await s.flush()
  s.rt.cardInfo = () => ({ title: 'Fix CI', key: 'IAM-7', project: 'IAM', open: true })
  await s.rt.imPush({ text: 'Writer · IAM-7: asks', cardId: 'c_1', botId: 'b' })
  await s.flush()
  const pushed = s.fake.sent.length
  s.rt.cardNote = async () => false
  s.rt.state.bots.b.openParts = [{ sessionId: 'ct-1', card: 'c_1', segments: [] }]
  await s.rt.save()
  await gm(s, 'u1', 'go ahead', { chat: inTopic(100), mentioned: false, replyTo: pushed })
  assert.deepEqual([s.prompts.at(-1).sessionId, s.prompts.at(-1).content[0].text], ['ct-1', 'go ahead'])
  s.imTurn('ct-1')
  t.mock.timers.tick(4000)
  await waitFor(() => s.fake.typed[0], 'Expected Telegram card typing did not arrive')
  assert.deepEqual(s.fake.typed.map(entry => entry.key), ['-100#101'])
  s.emitEvent('ct-1', 'assistant/message', { message: { content: [{ type: 'text', text: 'on it' }] } })
  const reply = await waitForSend(s, entry => entry.text === '**Writer · IAM-7**: on it')
  assert.equal(reply.chat.key, '-100#101')
})

test('a deleted topic is forgotten and the next line makes a new one', async (t) => {
  const { s } = await forumStart(t)
  await gm(s, 'u1', '/start', { chat: FORUM })
  await s.flush()
  s.fake.handlers.onTopicGone('-100#100')
  await s.rt.imPush({ text: 'Morning digest' })
  await s.flush()
  assert.deepEqual(s.fake.topicCalls.map(call => call[0]), ['create', 'create'])
  assert.equal(s.fake.sent.at(-1).chat.key, '-100#101')
})

test('Telegram sends group replies under the root and accepts a reply to any chain message', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const saved = s.rt.state.im.connections[conn.id]
  saved.paired.push({ id: 'u1', name: 'U1', at: 1 })
  saved.chats.g1 = { kind: 'group', title: 'Group One', target: { roomId: 'r1' } }
  await s.rt.save()
  await gm(s, 'u1', 'Start')
  s.imTurn('r1')
  const room = s.rt.roomOf('r1')
  const root = s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Ready?' })
  await waitForSend(s, entry => entry.text === '**Writer**: Ready?')
  const rootMessage = s.fake.sent.length
  assert.equal(s.fake.sent.at(-1).text, '**Writer**: Ready?')

  const accepted = []
  s.rt.sendMessage = async command => { accepted.push(command) }
  await gm(s, 'u1', 'Yes', { replyTo: rootMessage, mentioned: false, messageId: 100 })
  assert.deepEqual([accepted[0]?.sessionId, accepted[0]?.rootSeq], ['r1', root.seq])
  s.rt.state.prefs.pushSurface = 'phone'
  await s.rt.save()
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Shipping now', threadId: root.seq })
  await waitForSend(s, entry => entry.text === '**Writer**: Shipping now')
  const childMessage = s.fake.sent.length
  assert.equal(s.fake.sent.at(-1).replyTo, rootMessage)
  await gm(s, 'u1', 'Thanks', { replyTo: childMessage, mentioned: false, messageId: 101 })
  assert.deepEqual([accepted[1]?.sessionId, accepted[1]?.rootSeq], ['r1', root.seq])
})
