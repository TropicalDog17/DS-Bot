import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

let rt

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    writer: { id: 'writer', name: 'Writer', role: 'Write', sessionId: 'writer', createdAt: 2 },
  },
  rooms: {
    r1: {
      id: 'r1', name: 'Ops', members: ['chief', 'writer'], mode: 'everyone', admin: 'chief', named: true, log: [], seq: 0,
      sessions: { chief: 'chief-ops', writer: 'writer-ops' },
      threadSessions: { 4: { writer: 'writer-thread' } },
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const PRS = {
  questions: [
    { header: 'PR #1207', question: 'Merge it?', options: [{ label: 'Merge' }, { label: 'Not yet' }] },
    { header: 'Fix (b)', question: 'Push it?', options: [{ label: 'Push' }, { label: 'Hold' }] },
  ],
}
const NAME = { question: 'Which name?', options: [{ label: 'Lookout' }, { label: 'Scout' }] }

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-group-questions-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const prompts = []
  const followups = []
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup(message) { followups.push({ sessionId, message }) } } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, data })
    }
  }
  const ask = async (sessionId, args, callId = 'call-1') => {
    let concluded = false
    const text = await rt.teamTools.find(d => d.name === 'ask_user').execute(args, {
      agent: { id: sessionId }, callId, concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }
  const call = async (endpoint, payload) => (await (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json())
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  return { emit, ask, call, prompts, followups, stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) } }
}

test('ask_user in a group stores the card under the group with the asking Bot and its call, and ends the turn', async (t) => {
  const { ask, call, stop } = await start()
  t.after(stop)
  const asked = await ask('writer-ops', PRS)
  assert.equal(asked.text, 'The card is on screen; the user\'s answer arrives as their next message.')
  assert.equal(asked.concluded, true)
  const card = (await call('state', {})).value.questions.r1
  assert.equal(card.askedBy, 'writer')
  assert.equal(card.callId, 'call-1')
  assert.equal(card.callSessionId, 'writer-ops')
  assert.deepEqual(card.questions.map(question => question.header), ['PR #1207', 'Fix (b)'])
  assert.equal(rt.state.questions['writer-ops'], undefined)
})

test('a group holds one card: the same Bot replaces its own, another Bot is told to wait', async (t) => {
  const { ask, stop } = await start()
  t.after(stop)
  await ask('writer-ops', PRS)
  await ask('writer-ops', NAME, 'call-2')
  assert.equal(rt.state.questions.r1.question, 'Which name?')
  assert.equal(rt.state.questions.r1.callId, 'call-2')
  const refused = await ask('chief-ops', NAME, 'call-3')
  assert.equal(refused.text, 'Writer\'s question is still open in this group; ask in your message, or wait until the user answers it.')
  assert.equal(refused.concluded, false)
  assert.equal(rt.state.questions.r1.askedBy, 'writer')
})

test('ask_user in a group thread asks in the message instead', async (t) => {
  const { ask, stop } = await start()
  t.after(stop)
  const refused = await ask('writer-thread', NAME)
  assert.equal(refused.concluded, false)
  assert.match(refused.text, /thread/)
  assert.equal(rt.state.questions.r1, undefined)
})

test('the answer goes into the group as the user\'s message to the asking Bot, one line per question', async (t) => {
  const { ask, call, prompts, followups, stop } = await start()
  t.after(stop)
  await ask('writer-ops', PRS)
  const [first, second] = rt.state.questions.r1.questions
  const answered = await call('answer-question', {
    sessionId: 'r1',
    questionId: rt.state.questions.r1.id,
    answer: { answers: [{ id: first.id, selected: ['Merge'] }, { id: second.id, selected: [], custom: 'after lunch' }] },
  })
  assert.equal(answered.ok, true)
  assert.equal(rt.state.questions.r1, undefined)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'r1')
  assert.deepEqual(prompts[0].content, [{ type: 'text', text: '@Writer\nPR #1207: Merge\nFix (b): after lunch' }])
  assert.equal(followups.length, 0, 'nothing goes to the member\'s Session directly')
  assert.deepEqual(rt.state.closedCards['writer-ops'], { 'call-1': 'answered' })
})

test('a single question without a header reads as the question and the pick, and a skipped question says so', async (t) => {
  const { ask, call, prompts, stop } = await start()
  t.after(stop)
  await ask('writer-ops', NAME)
  await call('answer-question', { sessionId: 'r1', questionId: rt.state.questions.r1.id, answer: { selected: ['Scout'] } })
  assert.equal(prompts[0].content[0].text, '@Writer\nWhich name? Scout')
  await ask('writer-ops', PRS, 'call-2')
  const [first] = rt.state.questions.r1.questions
  await call('answer-question', { sessionId: 'r1', questionId: rt.state.questions.r1.id, answer: { answers: [{ id: first.id, selected: ['Not yet'] }] } })
  assert.equal(prompts[1].content[0].text, '@Writer\nPR #1207: Not yet\nFix (b): skipped')
})

test('a plain message from the user in the group closes the card as answered by message', async (t) => {
  const { ask, emit, stop } = await start()
  t.after(stop)
  await ask('writer-ops', NAME)
  emit('r1', 'user/message', { content: [{ type: 'text', text: 'Call it Scout' }], source: { kind: 'user' } })
  assert.equal(rt.state.questions.r1, undefined)
  assert.deepEqual(rt.state.closedCards['writer-ops'], { 'call-1': 'replied' })
})

test('the card leaves with the Bot that asked it', async (t) => {
  const { ask, stop } = await start()
  t.after(stop)
  await ask('writer-ops', NAME)
  rt.dropGroupSession(rt.roomOf('r1'), 'writer')
  assert.equal(rt.state.questions.r1, undefined)
})

test('two surfaces racing to answer the same group card: first wins, second gets bot/stale, one card.closed fires', async (t) => {
  const { ask, prompts, stop } = await start()
  t.after(stop)
  const closed = []
  const off = rt.feedTap((event, data) => { if (event === 'card.closed') closed.push(data) })
  t.after(off)
  await ask('writer-ops', NAME)
  const id = rt.state.questions.r1.id
  const [first, second] = await Promise.allSettled([
    rt.answerCard({ kind: 'question', sessionId: 'r1', id, answer: { selected: ['Scout'] }, origin: 'web' }),
    rt.answerCard({ kind: 'question', sessionId: 'r1', id, answer: { selected: ['Lookout'] }, origin: 'im', requestId: 'im:telegram:race' }),
  ])
  assert.equal(first.status, 'fulfilled')
  assert.equal(second.status, 'rejected')
  assert.equal(second.reason?.code, 'bot/stale')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].content[0].text, '@Writer\nWhich name? Scout')
  assert.equal(closed.length, 1)
  assert.equal(closed[0].outcome, 'answered')
  assert.equal(closed[0].roomId, 'r1')
  assert.equal(closed[0].botId, 'writer')
})

test('a group card notifies the phone through the feed with the room and asking Bot, and moves on rollover', async (t) => {
  const { ask, stop } = await start()
  t.after(stop)
  const notices = []
  const moved = []
  const off = rt.feedTap((event, data) => {
    if (event === 'notice') notices.push(data)
    if (event === 'card.moved') moved.push(data)
  })
  t.after(off)
  await ask('writer-ops', NAME)
  const notice = notices.find(item => item.kind === 'question')
  assert.ok(notice, 'phone gets a question notice')
  assert.equal(notice.roomId, 'r1')
  assert.equal(notice.botId, 'writer')
  assert.equal(notice.title, 'Ops')
  assert.equal(notice.text, 'Which name?')
  rt.moveCards('r1', 'r1-part-2')
  await rt.save()
  assert.equal(rt.state.questions.r1, undefined)
  assert.equal(rt.state.questions['r1-part-2'].callSessionId, 'writer-ops')
  assert.equal(moved.length, 1)
  assert.equal(moved[0].from, 'r1')
  assert.equal(moved[0].sessionId, 'r1-part-2')
})

test('a failed group answer send reopens the card so it can be answered again', async (t) => {
  const { ask, call, prompts, stop } = await start()
  t.after(stop)
  await ask('writer-ops', NAME)
  const id = rt.state.questions.r1.id
  const originalPrompt = rt.ctx.sessionController.prompt
  let failNext = true
  rt.ctx.sessionController.prompt = async (request) => {
    if (failNext) {
      failNext = false
      throw new Error('offline')
    }
    return originalPrompt(request)
  }
  const failed = await call('answer-question', { sessionId: 'r1', questionId: id, answer: { selected: ['Scout'] } })
  assert.equal(failed.ok, false)
  assert.ok(rt.state.questions.r1 !== undefined)
  assert.equal(rt.state.questions.r1.answering, undefined)
  const retry = await call('answer-question', { sessionId: 'r1', questionId: id, answer: { selected: ['Lookout'] } })
  assert.equal(retry.ok, true)
  assert.equal(rt.state.questions.r1, undefined)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].content[0].text, '@Writer\nWhich name? Lookout')
})
