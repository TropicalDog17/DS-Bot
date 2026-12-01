import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { normalizeView, VIEW_BYTE_LIMIT, viewBytes } from 'deep-view/core'
import { fakeContext } from './fake-ctx.js'

let rt

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    writer: {
      id: 'writer', name: 'Writer', role: 'Write', sessionId: 'writer-now', createdAt: 2,
      segments: [{ sessionId: 'writer-old', endedAt: 1 }],
    },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['writer'], mode: 'admin', admin: 'writer', named: true, sessions: { writer: 'writer-group' } } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const CHOICES = { type: 'options', id: 'pick', options: [{ label: 'A' }, { label: 'B' }] }
const METER = { type: 'metric', label: '进度', value: '70%' }

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const sent = []
  let flushError
  let followupError
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, inbox: { nextTurn: sent.filter(entry => entry.sessionId === sessionId).map(entry => entry.message) }, followup(message) { if (followupError !== undefined) throw followupError; sent.push({ sessionId, message }) } } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => { if (flushError !== undefined) throw flushError } },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  await ctx.emitAsync('agent/created', { agent: ctx.scopeAgent('writer-now') })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const show = async (sessionId, args, callId = 'call-1') => {
    let concluded = false
    const text = await rt.teamTools.find(d => d.name === 'show_view').execute(args, {
      agent: { id: sessionId }, callId, concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const team = async () => (await call('state', {})).value
  return {
    ctx, emit, show, call, team, sent,
    failFlush(error) { flushError = error },
    failFollowup(error) { followupError = error },
    stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) },
  }
}

const text = value => [{ type: 'text', text: value }]

test('show_view registers an interactive card, refuses a group and a display-only wait, and leaves a display-only card unregistered', async (t) => {
  const { emit, show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })

  const group = await show('writer-group', { title: 'Pick', view: CHOICES })
  assert.equal(group.text, 'View cards only work in your own chat. In a group, ask in your message instead.')
  assert.equal(group.concluded, false)
  const stranger = await show('outsider', { title: 'Pick', view: CHOICES })
  assert.match(stranger.text, /^Only Bots on the team can use show_view\. Use ask_user_question if it is available in this session, or ask the user in your reply\.$/)
  assert.equal(stranger.concluded, false)

  const waiting = await show('writer-now', { title: 'Meter', view: METER, await_reply: true })
  assert.equal(waiting.text, 'This view has nothing to submit; call show_view with await_reply: false.')
  assert.equal(waiting.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  const skipped = await show('writer-now', { title: 'Pick', view: CHOICES, await_reply: false })
  assert.equal(skipped.text, 'This view has controls to submit, so it waits for the user\'s answer; call show_view without await_reply: false.')
  assert.equal(skipped.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  const protoCall = await show('writer-now', { title: 'Pick', view: { ...CHOICES, id: '__proto__' } })
  assert.equal(protoCall.text, 'view.id: "__proto__" cannot be an id')
  const protoField = await show('writer-now', { title: 'Ask', view: { type: 'form', id: 'ask', fields: [{ id: '__proto__', label: 'Name' }] } })
  assert.equal(protoField.text, 'view.fields[0].id: "__proto__" cannot be an id')
  assert.equal((await team()).views['writer-now'], undefined)

  const shown = await show('writer-now', { title: 'Meter', view: METER })
  assert.equal(shown.text, 'The view is on screen.')
  assert.equal(shown.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  const asked = await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal(asked.text, 'The view is on screen; the user\'s answer arrives as their next message.')
  assert.equal(asked.concluded, true)
  const open = await team()
  assert.equal(open.questions['writer-now'].question, 'Which name?')
  assert.equal(open.views['writer-now'].title, 'Pick')
  assert.equal(open.views['writer-now'].callId, 'call-1')
  assert.equal(typeof open.views['writer-now'].id, 'string')
  assert.equal(typeof open.views['writer-now'].askedAt, 'number')
  assert.deepEqual(open.views['writer-now'].view, CHOICES)

  emit('writer-now', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('writer-now', 'turn/start', { turn: 2 })
  emit('writer-now', 'user/message', { content: text('[Message from Chief]\nAsk them'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  const hidden = await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-hidden')
  assert.equal(hidden.concluded, true)
  assert.equal((await team()).views['writer-now'].callId, 'call-hidden')
  assert.equal((await team()).views['writer-now'].title, 'Pick')

  const body = JSON.stringify(METER)
  const room = VIEW_BYTE_LIMIT - viewBytes('', METER)
  const exact = await show('writer-now', { title: 'x'.repeat(room), view: METER, await_reply: false })
  assert.equal(exact.text, 'The view is on screen.')
  const over = await show('writer-now', { title: `${'x'.repeat(room)}y`, view: METER })
  assert.equal(over.text, `The view is ${viewBytes(`${'x'.repeat(room)}y`, METER)} bytes; the limit is ${VIEW_BYTE_LIMIT}.`)
  assert.equal(over.concluded, false)
  assert.equal((await team()).views['writer-now'].title, 'Pick')
  assert.ok(body.length > 0)
})

test('view-reply refuses stale and invalid answers and restores the card when queueing fails', async (t) => {
  const { show, call, team, sent, failFollowup, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Keep me', options: [{ label: 'Yes' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view')
  const pending = (await team()).views['writer-now']

  const stale = await call('view-reply', { sessionId: 'writer-now', viewId: 'gone', action: 'pick', values: { selected: ['A'] } })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'bot/stale')
  assert.equal(stale.error.message, 'This card is already closed')
  assert.equal((await team()).views['writer-now'].id, pending.id)

  const invalid = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: [] } })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bot/invalid')
  assert.match(invalid.error.message, /select at least one option/)
  assert.equal((await team()).views['writer-now'].id, pending.id)
  assert.equal(sent.length, 0)

  const reopened = []
  const off = rt.feedTap((event, data) => { if (event === 'card.open') reopened.push(data.key) })
  t.after(off)
  failFollowup(new Error('queue failed'))
  const failed = await call('view-reply', { sessionId: 'writer', viewId: pending.id, action: 'pick', values: { selected: ['B', 'A'] } })
  assert.equal(failed.ok, false)
  assert.match(failed.error.message, /queue failed/)
  assert.equal(sent.length, 0)
  assert.equal((await team()).views['writer-now'].id, pending.id)
  assert.deepEqual(reopened, [`v:${pending.id}`])
  failFollowup(undefined)
  const second = await call('view-reply', { sessionId: 'writer-old', viewId: pending.id, action: 'pick', values: { selected: ['B', 'nope'] } })
  assert.equal(second.ok, true)
  assert.equal((await team()).views['writer-now'], undefined)
  assert.equal((await team()).questions['writer-now'].question, 'Keep me')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].sessionId, 'writer-now')
  const message = sent[0].message
  assert.equal(message.source.kind, 'user-question-reply')
  assert.equal(message.source.callId, 'call-view')
  assert.equal(message.source.outcome, 'answered')
  const payload = JSON.parse(message.content[0].text)
  assert.equal(payload.kind, 'answer_to_pending_view')
  assert.equal(payload.tool, 'show_view')
  assert.deepEqual(payload.answers, [{ id: pending.id, action: 'pick', values: { selected: ['B'] } }])
  assert.equal(payload.views[0].title, 'Pick')
  assert.deepEqual(payload.views[0].view, CHOICES)

  const again = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })
  assert.equal(again.error.message, 'This card is already closed')
})

test('an accepted view answer retries a transient flush on the running host without queueing twice', async (t) => {
  const { show, call, team, sent, failFlush, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'Pick', view: CHOICES })
  const { id } = (await team()).views['writer-now']
  const closed = Promise.withResolvers()
  const off = rt.feedTap((event, data) => {
    if (event === 'card.closed' && data.key === `v:${id}`) closed.resolve(data)
  })
  t.after(off)
  const payload = { sessionId: 'writer-now', viewId: id, action: 'pick', values: { selected: ['A'] } }
  failFlush(new Error('flush failed'))
  const accepted = await call('view-reply', payload)
  assert.equal(accepted.ok, true)
  assert.equal(accepted.value, true)
  assert.equal((await team()).views['writer-now'].id, id)
  assert.equal((await call('view-reply', payload)).error.code, 'bot/stale')
  failFlush(undefined)
  const event = await Promise.race([closed.promise, new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), 4000)
    closed.promise.then(() => clearTimeout(timer))
  })])
  assert.equal(event?.outcome, 'answered')
  assert.equal((await team()).views['writer-now'], undefined)
  assert.equal(sent.length, 1)
})

test('dismiss-view drops the open view, keeps it as a closed card, and leaves a question card alone', async (t) => {
  const { show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Keep me', options: [{ label: 'Yes' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  const open = await team()
  assert.equal(open.views['writer-now'], undefined)
  assert.equal(open.questions['writer-now'].question, 'Keep me')
  assert.deepEqual(open.closedCards, { 'writer-now': { 'call-1': 'dismissed' } })
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).error.code, 'bot/stale')
  assert.equal((await call('dismiss-question', { sessionId: 'writer-now' })).ok, true)
  assert.deepEqual((await team()).closedCards, { 'writer-now': { 'call-1': 'dismissed', 'q-call': 'dismissed' } })
})

test('an answered view is not kept as a closed card: its reply message carries it', async (t) => {
  const { show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await show('writer-now', { title: 'Pick', view: CHOICES })
  const pending = (await team()).views['writer-now']
  assert.equal((await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })).ok, true)
  assert.deepEqual((await team()).closedCards, {})
})

test('a user message drops the open question and the open view together', async (t) => {
  const { emit, show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal((await team()).questions['writer-now'].question, 'Which name?')
  assert.equal((await team()).views['writer-now'].title, 'Pick')
  emit('writer-now', 'user/message', { content: text('never mind'), source: { kind: 'user' } })
  const open = await team()
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-now': { 'q-call': 'replied', 'call-1': 'replied' } })
  assert.equal(open.closedViews, undefined)
})

test('a hidden-turn card closes into closedCards at its call, never into a dock record', async (t) => {
  const { emit, show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  emit('writer-now', 'turn/start', { turn: 1 })
  emit('writer-now', 'user/message', { content: text('[Message from Chief]\nAsk them'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-hidden', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'v-hidden')
  emit('writer-now', 'user/message', { content: text('never mind'), source: { kind: 'user' } })
  let open = await team()
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-now': { 'q-hidden': 'replied', 'v-hidden': 'replied' } })
  assert.equal(open.closedViews, undefined)

  await show('writer-now', { title: 'Next', view: CHOICES }, 'v-hidden-2')
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  open = await team()
  assert.equal(open.views['writer-now'], undefined)
  assert.equal(open.closedCards['writer-now']['v-hidden-2'], 'dismissed')
})

test('show_view measures the bytes the model sent, before unwrapping the provider encoding', async (t) => {
  const { show, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  let children = [{ type: 'text', text: 'x' }]
  while (viewBytes('', { type: 'stack', children }) <= VIEW_BYTE_LIMIT) children = { item: children }
  const wrapped = { type: 'stack', children }
  assert.ok(viewBytes('Meter', normalizeView(wrapped)) < VIEW_BYTE_LIMIT)
  const over = await show('writer-now', { title: 'Meter', view: wrapped, await_reply: false })
  assert.equal(over.text, `The view is ${viewBytes('Meter', wrapped)} bytes; the limit is ${VIEW_BYTE_LIMIT}.`)
  assert.equal(over.concluded, false)
})

test('a card carried from an earlier part records its close on the part that asked it, and legacy closedViews is dropped', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-legacy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    questions: { 'writer-now': { id: 'q1', callId: 'q-old', callSessionId: 'writer-old', question: 'Keep me', options: [{ label: 'Yes' }], askedAt: 1 } },
    views: { 'writer-now': { id: 'v1', callId: 'v-old', callSessionId: 'writer-old', title: 'First', view: CHOICES, askedAt: 1 } },
    closedViews: { 'writer-now': { id: 'stale', title: 'Stuck', closed: 'replied' } },
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const host = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  let open = (await call('state')).value
  assert.equal(open.closedViews, undefined)
  assert.equal('closedViews' in host.state, false)
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'writer-now' }, { type: 'user/message', seq: 1, data: { content: text('never mind'), source: { kind: 'user' } } })
  }
  open = (await call('state')).value
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-old': { 'q-old': 'replied', 'v-old': 'replied' } })
})

test('ask_user puts several questions on one card, and one answer settles them all', async (t) => {
  const { call, team, sent, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  const tool = rt.teamTools.find(d => d.name === 'ask_user')
  let concluded = 0
  const ask = async args => (await tool.execute(args, { agent: { id: 'writer-now' }, callId: 'many-call', concludeTurn() { concluded++ } }))
  const read = result => (typeof result === 'string' ? result : result?.content?.[0]?.text ?? result?.text)
  const pr = (header, options = [{ label: 'Merge' }, { label: 'Not yet' }]) => ({ header, question: 'Merge?', options })

  assert.match(read(await ask({ questions: [pr('1'), pr('2'), pr('3'), pr('4'), pr('5')] })), /^A card holds at most 4 questions\./)
  assert.equal(read(await ask({ questions: [pr('PR #1207'), { header: 'PR #1208', question: 'Merge?', options: [] }] })), 'Question 2: give at least one option.')
  assert.equal(read(await ask({ questions: [pr('PR #1207'), { header: 'PR #1208', question: ' ', options: [{ label: 'A' }] }] })), 'Question 2: write the question.')
  assert.match(read(await ask({ questions: [pr('A header that is too long')] })), /^Question 1: the header "A header that is too long" is longer than 16 characters\./)
  assert.equal(concluded, 0)
  assert.equal((await team()).questions['writer-now'], undefined)

  await ask({ questions: [pr('PR #1207'), { ...pr('PR #1208', [{ label: 'Merge' }, { label: 'Review', description: 'Read it first' }]), detail: 'CI is red' }, { header: 'Notes', question: 'Which notes?', options: [{ label: 'Short' }, { label: 'Full' }], multiSelect: true }], allowCustom: true })
  assert.equal(concluded, 1)
  const card = (await team()).questions['writer-now']
  assert.equal(card.callId, 'many-call')
  assert.equal(card.allowCustom, true)
  assert.equal(card.question, 'Merge?')
  assert.equal(card.header, 'PR #1207')
  assert.deepEqual(card.questions.map(question => [question.header, question.question, question.multiSelect]), [['PR #1207', 'Merge?', false], ['PR #1208', 'Merge?', false], ['Notes', 'Which notes?', true]])
  assert.deepEqual(card.questions[1].options, [{ label: 'Merge' }, { label: 'Review', description: 'Read it first' }])
  assert.equal(new Set(card.questions.map(question => question.id)).size, 3)

  const [first, second, third] = card.questions
  const blank = await call('answer-question', { sessionId: 'writer-now', questionId: card.id, answer: { answers: [{ id: second.id, selected: ['Nope'] }] } })
  assert.equal(blank.ok, false)
  assert.equal((await team()).questions['writer-now'].id, card.id)
  assert.equal(sent.length, 0)

  const answered = await call('answer-question', { sessionId: 'writer-now', questionId: card.id, answer: { answers: [{ id: first.id, selected: ['Merge'] }, { id: third.id, selected: ['Short', 'Full'], custom: 'and a link' }] } })
  assert.equal(answered.ok, true)
  assert.equal((await team()).questions['writer-now'], undefined)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].message.source, { kind: 'user-question-reply', callId: 'many-call', outcome: 'answered', cardAnswerId: `q:${card.id}`, surfaceOrigin: 'web' })
  const payload = JSON.parse(sent[0].message.content[0].text)
  assert.deepEqual(payload.answers, [
    { id: first.id, selected: ['Merge'] },
    { id: second.id, selected: [], skipped: true },
    { id: third.id, selected: ['Short', 'Full'], custom: 'and a link' },
  ])
})

test('ask_user still takes one question in its first form', async (t) => {
  const { team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  const tool = rt.teamTools.find(d => d.name === 'ask_user')
  const exec = { agent: { id: 'writer-now' }, callId: 'one-call', concludeTurn() {} }
  const read = result => (typeof result === 'string' ? result : result?.content?.[0]?.text ?? result?.text)
  assert.equal(read(await tool.execute({ question: 'Ready?', options: [] }, exec)), 'Give at least one option.')
  await tool.execute({ question: 'Ready?', detail: 'Last call', options: [{ label: 'Yes' }, { label: 'No', description: 'Wait' }], multiSelect: true }, exec)
  const card = (await team()).questions['writer-now']
  assert.equal(card.questions, undefined)
  assert.deepEqual([card.question, card.detail, card.multiSelect, card.callId], ['Ready?', 'Last call', true, 'one-call'])
  assert.deepEqual(card.options, [{ label: 'Yes' }, { label: 'No', description: 'Wait' }])
  await tool.execute({ questions: [{ header: 'Go', question: 'Ready?', options: [{ label: 'Yes' }] }] }, exec)
  const single = (await team()).questions['writer-now']
  assert.equal(single.questions, undefined)
  assert.deepEqual([single.header, single.question], ['Go', 'Ready?'])
})
