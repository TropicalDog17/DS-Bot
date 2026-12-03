import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { apply, inject, name } from '../src/board/entry.ts'
import { ROUTE, boardFileOf, install } from '../src/board/plugin.ts'
import { READ_ONLY, openBoardStore } from '../src/board/store.ts'
import { ACTIONS, createBoard, ticketKey, titleKey } from '../src/board/cards.ts'
import { PROGRESS_AFTER_MS, PROGRESS_PUSH_MS } from '../src/board/watch.ts'
import { herdrSkillProvider } from '../src/board/skill.ts'
import { KEPT_THINK_MAX, callAbout, keep, visibleThought } from '../src/board/live.ts'
import { closedPanes, createHerdr, herdrBinary, panesIn } from '../src/board/herdr.ts'
import { createPrs, ghBinary, prUrl, prsOf } from '../src/board/prs.ts'
import { commandOf } from '../src/board/plugin.ts'
import { ARM_MS, WAITS_PER_BOT, WAIT_MAX_MS, addWait, check, wakeText } from '../src/board/waits.ts'
import { bridgeService, notesService, rosterService } from '../src/host/companions.ts'
import { homeLock } from '../src/host/home-lock.ts'
import { addCardThread, addCardThread as addCardThreadFor, cardOfThread, cardThreadSession, closeCardThread } from '../src/host/threads.ts'

function fakeTeam({ threads = true, load = async () => {} } = {}) {
  const state = {
    bots: { a: { id: 'a', name: 'Chief' }, b: { id: 'b', name: 'Writer' }, c: { id: 'c', name: 'Coder' } },
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], admin: 'a' } },
  }
  const hasOwn = (object, id) => typeof id === 'string' && Object.hasOwn(object, id)
  const sent = []
  const requests = []
  const rt = {
    ctx: {},
    state,
    load,
    botOf: id => (hasOwn(state.bots, id) ? state.bots[id] : undefined),
    roomOf: id => (hasOwn(state.rooms, id) ? state.rooms[id] : undefined),
    isMain: id => id === 'a',
    findBot: ref => (hasOwn(state.bots, ref) ? state.bots[ref] : Object.values(state.bots).find(bot => bot.name.toLowerCase() === ref.toLowerCase())),
    onSaved: () => () => {},
    dispatch: {
      sendNotice: async input => { delivered.push(input) },
    },
    sendMessage: async input => { sent.push([input.sessionId, input.content[0].text]); requests.push(input.requestId) },
    answerCard: async command => {
      const result = await rt.answerBoardAsk(command)
      if (result.error !== undefined) throw Object.assign(new Error(result.error), { code: result.code })
    },
    cardEvent: (event, kind, sessionId, ask, detail) => { cardEvents.push({ event, kind, sessionId, ...ask, ...detail }) },
    save: async () => {},
    openCardThread: threads ? async (botId, cardId) => {
      const bot = state.bots[botId]
      const known = cardThreadSession(bot, cardId)
      if (known !== undefined) return known
      addCardThread(bot, `ct-${cardId}`, cardId)
      return `ct-${cardId}`
    } : undefined,
    closeCardThread: async (botId, cardId) => closeCardThread(state.bots[botId], cardId) !== undefined,
    imPush: async (push) => { pushes.push(push); return 1 },
    routingParts: (part) => { parts.add(part); return () => { parts.delete(part) } },
    live: new Map(),
    chatOf: id => id,
  }
  const pushes = []
  const cardEvents = []
  const delivered = []
  const parts = new Set()
  const owners = { a: { botId: 'a' }, b: { botId: 'b' }, c: { botId: 'c' }, ga: { botId: 'a', roomId: 'r1' }, gb: { botId: 'b', roomId: 'r1' }, xb: { botId: 'b' } }
  const identity = {
    ownerOfSession: id => {
      for (const bot of Object.values(state.bots)) {
        const cardId = cardOfThread(bot, id)
        if (cardId !== undefined) return { botId: bot.id, cardId }
      }
      return hasOwn(owners, id) ? owners[id] : undefined
    },
    subscribe: () => () => {},
  }
  const notes = notesService(rt)
  const bridge = bridgeService(rt)
  const reply = heard => rt.botReplied(heard)
  return { state, owners, sent, requests, pushes, cardEvents, delivered, parts, live: rt.live, identity, roster: rosterService(rt), notes, bridge, bridged: () => rt.bridgedTools(), reply, cardNote: note => rt.cardNote(note) }
}

function host(t, { file, notes: given, wrap = value => value, now = Date.now, config = {}, threads = true, herdr, load, prs = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-board-plugin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const team = fakeTeam({ threads, load })
  const registered = { tools: [], routes: [] }
  const tools = { register: (tool) => { registered.tools.push(tool); return () => { registered.tools.splice(registered.tools.indexOf(tool), 1) } } }
  const connection = { fetch: { register: (route) => { registered.routes.push(route); return () => { registered.routes.splice(registered.routes.indexOf(route), 1) } } } }
  const boardFile = file ?? join(dir, 'bot-board', 'board.json')
  const listeners = {}
  const ctx = { on: (name, listener) => { listeners[name] = listener; return () => { delete listeners[name] } } }
  const emit = (name, ...args) => listeners[name]?.(...args)
  const sections = new Map()
  const systemPrompt = { section: (section) => { sections.set(section.name, section); return () => { sections.delete(section.name) } } }
  const gh = { state: async url => (Object.hasOwn(prs, url) ? prs[url] : 'MERGED'), accounts: async () => ['mine', 'work'] }
  const notes = wrap(given ?? team.notes)
  const handle = install(ctx, { file: boardFile, adoptMs: -1, waitPollMs: -1, mergePollMs: -1, ...config }, { ...team, notes, ...(herdr ? { herdr } : {}), tools, connection, systemPrompt, store: openBoardStore(boardFile), prs: gh, now })
  t.after(() => handle.dispose())
  const tool = (args, sessionId = 'b') => registered.tools.find(entry => entry.name === 'board').execute(args, { agent: { id: sessionId } })
  const cards = () => Object.values(JSON.parse(readFileSync(boardFile, 'utf8')).cards)
  const post = async (endpoint, payload) => {
    const route = registered.routes.find(entry => entry.path === ROUTE)
    const response = await route.fetch(new Request('http://dsh/api/ds-bot-board', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const settle = () => handle.store.change(() => ({ error: 'settled' }))
  return { dir, team, handle, registered, tool, cards, post, boardFile, settle, emit, listeners, sections }
}

test('the entry is a separate plugin that needs only public services', () => {
  assert.equal(name, 'ds-bot-board')
  assert.deepEqual(inject, ['botSessionIdentity', 'dsBotRoster', 'dsBotNotes', 'dsBotBridge', 'tools', 'connection', 'systemPrompt'])
  let effects = 0
  apply({ effect: () => { effects += 1 } }, {})
  assert.equal(effects, 1)
  const providers = []
  apply({ effect: () => {}, inject: (deps, fn) => fn({ skills: { registerProvider: p => providers.push(p) } }) }, {})
  assert.equal(providers[0]().name, 'ds-bot-board')
  assert.equal(boardFileOf({}, { DSH_HOME: '/tmp/x-home' }), '/tmp/x-home/bot-board/board.json')
  assert.equal(boardFileOf({ file: '/data/b.json' }, {}), '/data/b.json')
})

test('board opens a card from a Bot\'s own chat and moves it through every column to done', async (t) => {
  const h = host(t)
  assert.match(await h.tool({ action: 'open', brief: 'Do it.', title: '  Fix   login ', key: 'life-782', url: 'https://jira.example.com/browse/LIFE-782' }),
    /^Opened c_[0-9a-f]{8} · LIFE-782: Fix login \(In progress, Writer\)\./)
  const [card] = h.cards()
  assert.deepEqual([card.assignee, card.openedBy, card.status, card.key, card.url, card.roomId], ['b', 'b', 'active', 'LIFE-782', 'https://jira.example.com/browse/LIFE-782', undefined])
  for (const status of ['todo', 'review', 'blocked', 'active']) {
    await h.tool({ action: 'update', status })
    assert.equal(h.cards()[0].status, status)
  }
  assert.match(await h.tool({ action: 'update', id: 'LIFE-782', progress: 'PR  open', link: 'https://github.com/o/r/pull/7' }), /progress: PR open/)
  await h.tool({ action: 'update', link: 'https://github.com/o/r/pull/7' })
  assert.deepEqual(h.cards()[0].links.map(link => link.url), ['https://github.com/o/r/pull/7'])
  assert.equal(await h.tool({ action: 'complete' }), 'A finished card needs a one-line result.')
  assert.match(await h.tool({ action: 'complete', result: 'Merged' }), /^Finished c_.* · LIFE-782: "Merged"/)
  assert.deepEqual([h.cards()[0].status, h.cards()[0].result, h.cards()[0].doneAt], ['review', 'Merged', undefined])
  const finished = h.cards()[0].id
  assert.equal((await h.post('move', { id: finished, status: 'done' })).value.cards[finished].status, 'done')
  assert.equal(typeof h.cards()[0].doneAt, 'number')
  assert.match(await h.tool({ action: 'show' }), /Done \(latest 1 of 1\):\n- c_.* · LIFE-782 · Writer · Fix login/)
})

test('a card carries its project, named on open or taken from an earlier card\'s spelling of the title prefix', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', brief: 'Do it.', title: 'IAM: OTP mail', project: '  IAM ' })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'iam: Device trust' })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Check logs: OTP SMS' })
  assert.deepEqual(h.cards().map(card => card.project), ['IAM', 'IAM', undefined])
  assert.match(await h.tool({ action: 'show' }), /Writer · \[IAM\] iam: Device trust/)
  const loose = h.cards()[2].id
  await h.tool({ action: 'update', id: loose, project: 'IAM' })
  assert.equal(h.cards()[2].project, 'IAM')
  await h.tool({ action: 'update', id: loose, project: '' })
  assert.equal('project' in h.cards()[2], false)
})

test('an agent complete goes to Review, ignores fake user arguments and waits for the user to accept it', async (t) => {
  const h = host(t, { now: () => 1000 })
  await h.tool({ action: 'open', title: 'Gate the release', brief: 'Check it.' })
  const [{ id }] = h.cards()
  assert.match(await h.tool({ action: 'complete', id, result: 'Checked' }), /waits in Review/)
  let [card] = h.cards()
  assert.deepEqual([card.status, card.result, card.completedBy, card.doneAt], ['review', 'Checked', 'b', undefined])
  assert.equal(card.need, 'Review the result, then move the card to Done if you accept it.')
  assert.match(await h.tool({ action: 'show' }), /Review:\n- c_.* · Writer · Gate the release/)

  const bots = { a: { id: 'a', name: 'Chief', main: true }, b: { id: 'b', name: 'Coder' } }
  const roster = { bot: id => bots[id] ?? Object.values(bots).find(bot => bot.name === id), findBot: ref => Object.values(bots).find(bot => bot.name === ref), group: () => undefined, bots: () => Object.values(bots) }
  const direct = createBoard({ roster, now: () => 1000 })
  const directCards = {}
  const { card: directCard } = direct.bot(directCards, 'open', 'a', undefined, { title: 'Main gate', assignee: 'Coder', brief: 'x' })
  direct.bot(directCards, 'complete', 'b', undefined, { id: directCard.id, result: 'Checked', status: 'done', as: 'user', assignee: 'user' })
  assert.equal(directCards[directCard.id].status, 'review')
  direct.bot(directCards, 'complete', 'a', undefined, { id: directCard.id, result: 'Main bot', status: 'done' })
  assert.equal(directCards[directCard.id].status, 'review')

  await assert.rejects(h.tool({ action: 'update', id, status: 'done' }, 'a'), /"status" must be one of/)
  assert.match(await h.tool({ action: 'complete', id, result: 'Checked' }, 'b'), new RegExp(`^${id} is already in Review and waits for the user to accept it\\.`))
  assert.deepEqual([h.cards()[0].result, h.team.pushes.length], ['Checked', 1])

  await h.post('move', { id, status: 'done' })
  card = h.cards()[0]
  assert.deepEqual([card.status, typeof card.doneAt], ['done', 'number'])
  assert.equal(await h.tool({ action: 'complete', id, result: 'Later' }), `${id} is already finished.`)
  assert.equal(await h.tool({ action: 'update', id, progress: 'Later' }), `${id} is already finished.`)
})

test('completing a Review card again with a new result or link updates it, without a second push when nothing changed', async (t) => {
  const url = 'https://github.com/o/r/pull/31'
  const h = host(t, { prs: { [url]: 'OPEN' } })
  await h.tool({ action: 'open', title: 'Ship the gate', brief: 'Ship it.' })
  const [{ id }] = h.cards()
  await h.tool({ action: 'complete', id, result: 'Gate in place' })
  assert.equal(h.team.pushes.length, 1)
  assert.match(await h.tool({ action: 'complete', id, result: 'Gate in place' }), /already in Review and waits for the user to accept it/)
  assert.equal(h.team.pushes.length, 1)

  assert.match(await h.tool({ action: 'complete', id, result: 'Gate in place, with tests', link: url }), /waits in Review until o\/r#31 is merged/)
  let [card] = h.cards()
  assert.deepEqual([card.status, card.result, card.waitsMerge, card.need], ['review', 'Gate in place, with tests', true, 'Merge [o/r#31](https://github.com/o/r/pull/31).'])
  assert.deepEqual(card.links.map(link => link.url), [url])
  assert.equal(h.team.pushes.length, 2)
  assert.equal(h.team.pushes.at(-1).text.includes('Gate in place, with tests'), true)

  const reports = h.team.delivered.length
  await h.tool({ action: 'complete', id, result: 'Gate in place, with tests' })
  assert.equal(h.team.pushes.length, 2)
  assert.equal(h.team.delivered.length, reports)
  ;[card] = h.cards()
  assert.deepEqual([card.status, card.doneAt], ['review', undefined])
})

test('a merged PR keeps the card in Review until the user accepts it', async (t) => {
  const url = 'https://github.com/o/r/pull/31'
  const prs = { [url]: 'OPEN' }
  const h = host(t, { prs, now: () => 1000 })
  await h.tool({ action: 'open', title: 'Ship the gate', assignee: 'Writer', brief: 'Ship it.' }, 'a')
  const [{ id }] = h.cards()
  await h.tool({ action: 'complete', id, result: 'Gate in place', link: url }, 'b')
  assert.deepEqual([h.cards()[0].status, h.cards()[0].waitsMerge], ['review', true])

  prs[url] = 'MERGED'
  assert.deepEqual(await h.handle.mergeOnce(), [id])
  let [card] = h.cards()
  assert.deepEqual([card.status, card.waitsMerge, card.doneAt, card.need], ['review', undefined, undefined, 'Review the result, then move the card to Done if you accept it.'])
  assert.match(h.team.pushes.at(-1).text, /"Ship the gate": o\/r#31 merged, waiting for your review/)

  await h.post('move', { id, status: 'done' })
  card = h.cards()[0]
  assert.deepEqual([card.status, typeof card.doneAt, card.need], ['done', 'number', undefined])
})

test('a card keeps the steps it went through, and what the user must do while it waits on them', async (t) => {
  let clock = 1000
  const h = host(t, { now: () => clock })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Ship it', progress: 'starting' })
  clock = 2000
  await h.tool({ action: 'update', progress: 'PR up' })
  clock = 3000
  assert.match(await h.tool({ action: 'update', status: 'review' }), /Say with need what the user must do/)
  clock = 4000
  assert.doesNotMatch(await h.tool({ action: 'update', need: 'Approve and merge [o/r#7](https://github.com/o/r/pull/7).' }), /Say with need/)
  await h.tool({ action: 'update', link: 'https://github.com/o/r/pull/7' })
  const [card] = h.cards()
  assert.equal(card.need, 'Approve and merge [o/r#7](https://github.com/o/r/pull/7).')
  assert.deepEqual(card.log, [
    { at: 1000, by: 'b', status: 'active', progress: 'starting' },
    { at: 2000, by: 'b', status: 'active', progress: 'PR up' },
    { at: 3000, by: 'b', status: 'review', progress: 'PR up' },
  ])
  assert.match(await h.tool({ action: 'show' }), /the user must: Approve and merge/)
  clock = 5000
  await h.post('move', { id: card.id, status: 'active' })
  assert.equal(h.cards()[0].need, undefined)
  assert.deepEqual(h.cards()[0].log.at(-1), { at: 5000, by: 'user', status: 'active', progress: 'PR up' })
  await h.tool({ action: 'update', status: 'blocked', need: 'Grant deploy access.' })
  assert.equal(h.cards()[0].need, 'Grant deploy access.')
  await h.tool({ action: 'complete', result: 'Shipped' })
  assert.equal(h.cards()[0].need, 'Review the result, then move the card to Done if you accept it.')
})

test('a group card remembers its group; a talk between Bots does not', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Group work' }, 'gb')
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Pair work' }, 'xb')
  const [group, pair] = h.cards()
  assert.equal(group.roomId, 'r1')
  assert.equal(pair.roomId, undefined)
  const shown = await h.tool({ action: 'show' }, 'c')
  assert.match(shown, /In progress:\n- c_\w+ · Writer · Group work\n- c_\w+ · Writer · Pair work/)
  assert.doesNotMatch(shown, /\(yours\)/)
})

test('who may change and cancel a card: assignee, opener, a Main Bot, or the group admin for cancel', async (t) => {
  const h = host(t)
  assert.match(await h.tool({ action: 'open', title: 'Write tests', assignee: 'Coder', status: 'todo', brief: 'Cover the parser.' }, 'a'), /\(Todo, Coder\)/)
  assert.match(await h.tool({ action: 'open', brief: 'Do it.', title: 'Approve the PR', assignee: 'user' }, 'a'), /the user\)/)
  const [forCoder] = h.cards()
  assert.match(await h.tool({ action: 'update', status: 'active' }, 'c'), /In progress/)
  assert.equal(await h.tool({ action: 'update', id: forCoder.id, progress: 'x' }, 'b'), `${forCoder.id} belongs to Coder.`)
  assert.equal(await h.tool({ action: 'cancel', id: forCoder.id }, 'b'), `${forCoder.id} belongs to Coder; only its assignee, the Bot that opened it or a Main Bot cancels it.`)
  assert.match(await h.tool({ action: 'cancel', id: forCoder.id, reason: 'scope cut' }, 'a'), /^Cancelled/)
  assert.equal(await h.tool({ action: 'open', brief: 'Do it.', title: 'x', assignee: 'Nobody' }, 'a'), 'No Bot named Nobody. Use an exact name from list_bots, or "user".')
})

test('board validates its input strictly and refuses Sessions that are not Bots', async (t) => {
  const h = host(t)
  assert.equal(await h.tool({ action: 'open', brief: 'Do it.', title: 'x' }, 'nobody'), 'Only Bots on the team can use board.')
  await assert.rejects(h.tool({ action: 'move' }), /"action" must be one of/)
  await assert.rejects(h.tool({ action: 'open', brief: 'Do it.', title: 'x', status: 'done' }), /"status" must be one of/)
  assert.equal(await h.tool({ action: 'open', brief: 'Do it.', title: ' ' }), 'A card needs a one-line title.')
  assert.equal(await h.tool({ action: 'open', brief: 'Do it.', title: 'x', key: 'not a key' }), 'key is a ticket key like LIFE-782.')
  assert.equal(await h.tool({ action: 'open', brief: 'Do it.', title: 'x', url: 'javascript:alert(1)' }), 'url must be an http(s) address.')
  await h.tool({ action: 'open', brief: 'Do it.', title: 'First', key: 'LIFE-1' })
  const first = h.cards()[0]
  assert.equal(await h.tool({ action: 'open', brief: 'Do it.', title: 'Again', key: 'LIFE-1' }), `LIFE-1 already has an open card, ${first.id} (Writer): put this work on it with board note ${first.id} instead of opening another card.`)
  assert.equal(h.cards().length, 1)
  for (const terminal of ['complete', 'cancel']) {
    const id = (await h.tool({ action: 'open', brief: 'Do it.', title: `Deliver ${terminal}` })).match(/c_[0-9a-f]{8}/)[0]
    await h.tool({ action: terminal, id, result: 'delivered', reason: 'stopped' })
    if (terminal === 'complete') {
      assert.equal(h.cards().find(card => card.id === id).status, 'review')
      await h.post('move', { id, status: 'done' })
    }
    for (const action of ['update', 'complete', 'cancel']) assert.equal(await h.tool({ action, id, status: 'active', result: 'changed' }), `${id} is already finished.`)
  }
  assert.equal(ticketKey('ab-12'), 'AB-12')
  assert.equal(ticketKey('12-AB'), undefined)
})

test('a Bot asks the user with options: the card moves to Review and the pick comes back as a note', async (t) => {
  const h = host(t, { threads: false })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Deploy' })
  assert.equal(await h.tool({ action: 'ask', question: 'Where?', options: ['Staging'] }), 'ask needs 2 to 6 different options.')
  assert.equal(await h.tool({ action: 'ask', question: 'Where?', options: ['a', ' a ', ''] }), 'ask needs 2 to 6 different options.')
  assert.equal(await h.tool({ action: 'ask', question: ' ', options: ['a', 'b'] }), 'ask needs a question.')
  const [card] = h.cards()
  assert.equal(await h.tool({ action: 'ask', id: card.id, question: 'Where?', options: ['a', 'b'] }, 'a'), `${card.id} belongs to Writer; only its assignee asks on it.`)
  assert.match(await h.tool({ action: 'ask', question: 'Which **environment**?', options: [' Staging ', 'Production'] }),
    /^Asked on c_\w+: Staging \/ Production\. The user's pick reaches you as a note on the card\.\n.*\n.*latest note from Writer: Which \*\*environment\*\*\? \(options: Staging \/ Production\)/)
  const asked = h.cards()[0]
  assert.match(asked.notes.at(-1).id, /^n_[0-9a-f]{8}$/)
  assert.deepEqual([asked.status, asked.unread, asked.notes.at(-1)], ['review', true, { id: asked.notes.at(-1).id, at: asked.notes.at(-1).at, by: 'b', text: 'Which **environment**?', options: ['Staging', 'Production'] }])
  await h.post('answer', { askId: asked.notes.at(-1).id, answer: 'Production' })
  assert.deepEqual(h.team.sent.at(-1), ['b', `Note on card ${card.id} "Deploy": Production`])
})

test('a note written to an open ask in a thread replies to it there, and a stale ask leaves a thread note', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', brief: 'Deliver it.', title: 'Release' })
  const [card] = h.cards()
  await h.post('note', { id: card.id, text: 'Release conversation' })
  const rootId = h.cards()[0].notes.at(-1).id
  await h.tool({ action: 'ask', id: card.id, threadId: rootId, question: 'Ship?', options: ['Yes', 'No'] })
  const askId = h.cards()[0].notes.at(-1).id
  assert.equal((await h.post('note', { id: card.id, text: 'after the demo', askId, threadId: rootId })).ok, true)
  const { by, text, threadId, answerTo } = h.cards()[0].notes.at(-1)
  assert.deepEqual({ by, text, threadId, answerTo }, { by: 'user', text: 'after the demo', threadId: rootId, answerTo: askId })
  assert.deepEqual(h.team.cardEvents.filter(event => event.event === 'card.closed').map(entry => [entry.id, entry.outcome]), [[askId, 'replied']])
  assert.equal((await h.post('note', { id: card.id, text: 'one more thing', askId, threadId: rootId })).ok, true)
  assert.equal(h.cards()[0].notes.at(-1).threadId, rootId)
  assert.equal(h.cards()[0].notes.at(-1).answerTo, undefined)
})

test('the Board page adds, moves, notes and cancels; notes reach the Bot through dsBotNotes', async (t) => {
  const h = host(t, { threads: false })
  const state = await h.post('state')
  assert.equal(state.ok, true)
  assert.deepEqual(state.value.cards, {})
  assert.deepEqual(state.value.bots.map(bot => [bot.id, bot.main]), [['a', true], ['b', false], ['c', false]])
  const added = await h.post('add', { title: 'Đặt lịch khám răng', assignee: 'b', key: '', url: '' })
  const card = Object.values(added.value.cards)[0]
  assert.deepEqual([card.title, card.assignee, card.openedBy, card.status], ['Đặt lịch khám răng', 'b', 'user', 'todo'])
  assert.deepEqual((await h.post('add', { title: ' ' })).error, { code: 'board/refused', message: 'Write a title first.' })
  assert.equal((await h.post('add', { title: 'x', assignee: 'zz' })).error.message, 'No such Bot.')
  assert.equal((await h.post('move', { id: card.id, status: 'done' })).value.cards[card.id].status, 'done')
  assert.equal((await h.post('move', { id: card.id, status: 'blocked' })).value.cards[card.id].doneAt, undefined)
  assert.equal((await h.post('move', { id: card.id, status: 'nowhere' })).error.message, 'Unknown column.')

  await h.post('note', { id: card.id, text: '  gọi trước 5h ' })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Group work' }, 'gb')
  const group = h.cards().find(entry => entry.roomId === 'r1')
  await h.post('note', { id: group.id, text: 'add tests' })
  const mine = (await h.post('add', { title: 'Mine' })).value
  const mineId = Object.values(mine.cards).find(entry => entry.title === 'Mine').id
  await h.post('note', { id: mineId, text: 'remember' })
  assert.match(h.team.sent[0][1], /^\[Card c_\w+ · "Đặt lịch khám răng"\] from the user\./)
  assert.deepEqual(h.team.sent.slice(1), [
    ['b', `Note on card ${card.id} "Đặt lịch khám răng":   gọi trước 5h`],
    ['r1', `@Writer Note on card ${group.id} "Group work": add tests`],
  ])
  assert.deepEqual(h.cards().find(entry => entry.id === card.id).notes.map(note => note.text), ['  gọi trước 5h'])
  assert.deepEqual(h.cards().find(entry => entry.id === mineId).notes.map(note => note.text), ['remember'])

  assert.equal((await h.post('cancel', { id: card.id, reason: 'not needed' })).value.cards[card.id].status, 'cancelled')
  assert.equal((await h.post('cancel', { id: card.id })).error.message, 'That card is already finished.')
  assert.equal((await h.post('move', { id: card.id, status: 'todo' })).error.message, 'That card is cancelled.')
  assert.equal((await h.post('move', { id: 'nope', status: 'todo' })).error.message, 'No such card.')
  assert.equal((await h.post('wat')).error.code, 'board/unknown')
})

test('chat is where the Bot answers: the answer that read the note is copied onto the card', async (t) => {
  let clock = 1000
  const h = host(t, { now: () => clock, threads: false })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Đặt lịch khám răng' }, 'b')
  const id = h.cards()[0].id
  await h.post('note', { id, text: 'gọi trước 5h nhé' })
  const [first] = h.team.requests
  assert.deepEqual(h.cards()[0].awaiting, { botId: 'b', since: 1000, requests: [first] })

  h.team.reply({ botId: 'c', text: 'not mine', since: 1100, heard: [first] })
  h.team.reply({ botId: 'b', roomId: 'r1', text: 'in Ops', since: 1100, heard: [first] })
  h.team.reply({ botId: 'b', text: 'typed in chat', since: 1100 })
  h.team.reply({ botId: 'b', text: 'another note', since: 1100, heard: ['elsewhere'] })
  await h.settle()
  assert.equal(h.cards()[0].notes.length, 1)

  h.team.reply({ botId: 'b', text: '  Ok, mình gọi lúc 4h.\r\n\n\n\nXong sẽ báo.  ', since: 1200, heard: ['elsewhere', first] })
  await h.settle()
  h.team.reply({ botId: 'b', text: 'something else', since: 1300, heard: [first] })
  await h.settle()
  clock = 2000
  await h.post('note', { id, text: 'cảm ơn' })
  h.team.reply({ botId: 'b', text: 'Không có gì', since: 2100, heard: [h.team.requests[1]] })
  await h.settle()
  const card = (await h.post('state')).value.cards[id]
  assert.deepEqual(card.notes.map(note => [note.by, note.text]), [
    ['user', 'gọi trước 5h nhé'],
    ['b', 'Ok, mình gọi lúc 4h.\n\nXong sẽ báo.'],
    ['user', 'cảm ơn'],
    ['b', 'Không có gì'],
  ])
  assert.equal(card.notes.every(note => typeof note.at === 'number'), true)
  assert.equal(card.awaiting, undefined)
  assert.equal(ACTIONS.includes('reply'), false)
})

test('notes on three cards to one Bot: each answer lands on the cards whose notes it read, in any order', async (t) => {
  const h = host(t, { threads: false })
  const open = async (title) => {
    await h.tool({ action: 'open', brief: 'Do it.', title }, 'b')
    return h.cards().find(card => card.title === title).id
  }
  const honey = await open('honey: flaky test')
  const preset = await open('dual-investment-alpha: preset')
  const gateway = await open('gateway: images')
  await h.post('note', { id: honey, text: 'sao ròi' })
  await h.post('note', { id: preset, text: 'sao rồi' })
  await h.post('note', { id: gateway, text: 'check xem ok chưa' })
  const [toHoney, toPreset, toGateway] = h.team.requests

  h.team.reply({ botId: 'b', text: 'honey and preset', since: Date.now(), heard: [toHoney, toPreset] })
  h.team.reply({ botId: 'b', text: 'gateway', since: Date.now(), heard: [toGateway] })
  await h.post('note', { id: preset, text: '???' })
  h.team.reply({ botId: 'b', text: 'preset again', since: Date.now(), heard: [h.team.requests[3]] })
  await h.settle()
  const byId = (await h.post('state')).value.cards
  const thread = id => byId[id].notes.map(note => note.text)
  assert.deepEqual(thread(honey), ['sao ròi', 'honey and preset'])
  assert.deepEqual(thread(preset), ['sao rồi', 'honey and preset', '???', 'preset again'])
  assert.deepEqual(thread(gateway), ['check xem ok chưa', 'gateway'])
  assert.equal([honey, preset, gateway].some(id => byId[id].awaiting !== undefined), false)
})

test('a Bot\'s answer copied onto a card is unread until the user opens the card', async (t) => {
  const clock = 1000
  const h = host(t, { now: () => clock, threads: false })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Fix login', key: 'LIFE-782' }, 'b')
  const id = h.cards()[0].id
  await h.post('note', { id, text: 'có cần log không?' })
  assert.equal(h.cards()[0].unread, undefined)
  h.team.reply({ botId: 'b', text: 'Có, thêm log ở redirect.', since: 1100, heard: h.team.requests })
  await h.settle()
  assert.equal(h.cards()[0].unread, true)
  const updated = h.cards()[0].updatedAt
  const seen = await h.post('seen', { id })
  assert.equal(seen.ok, true)
  assert.equal(seen.value.cards[id].unread, undefined)
  assert.equal(h.cards()[0].updatedAt, updated)
  assert.equal((await h.post('seen', { id: 'c_missing' })).ok, false)
})

test('a group card waits for the answer in its group; two notes wait from the first; stale waits lapse', async (t) => {
  let clock = 1000
  const h = host(t, { now: () => clock, threads: false })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Group work' }, 'gb')
  const group = h.cards()[0].id
  await h.post('note', { id: group, text: 'add tests' })
  clock = 1500
  await h.post('note', { id: group, text: 'and docs' })
  assert.deepEqual(h.cards()[0].awaiting, { botId: 'b', roomId: 'r1', since: 1000, requests: h.team.requests.slice(0, 2) })
  h.team.reply({ botId: 'b', text: 'in my own chat', since: 1200, heard: h.team.requests.slice(0, 2) })
  h.team.reply({ botId: 'b', roomId: 'r1', text: 'closed the old sessions', since: 1600 })
  h.team.reply({ botId: 'b', roomId: 'r1', text: 'On it: tests first.', since: 900, heard: [h.team.requests[1]] })
  await h.settle()
  assert.deepEqual(h.cards()[0].notes.map(note => note.text), ['add tests', 'and docs', 'On it: tests first.'])

  clock = 5000
  await h.tool({ action: 'open', brief: 'Do it.', title: 'One' }, 'gb')
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Two' }, 'gb')
  const idOf = title => h.cards().find(card => card.title === title).id
  const [first, second] = [idOf('One'), idOf('Two')]
  await h.post('note', { id: second, text: 'two?' })
  clock = 4000
  await h.post('note', { id: first, text: 'one?' })
  await h.handle.store.change((data) => { for (const id of [first, second]) delete data.cards[id].awaiting.requests })
  h.team.reply({ botId: 'b', roomId: 'r1', text: 'answer one', since: 6000 })
  await h.settle()
  const byId = (await h.post('state')).value.cards
  assert.deepEqual(byId[first].notes.map(note => note.text), ['one?', 'answer one'])
  assert.deepEqual(byId[second].notes.map(note => note.text), ['two?'])
  h.team.reply({ botId: 'b', roomId: 'r1', text: 'much later', since: 5000 + 12 * 60 * 60 * 1000 + 1 })
  await h.settle()
  assert.deepEqual(h.cards().find(card => card.id === second).notes.map(note => note.text), ['two?'])
})

test('a chat card that waited before request ids still gets the next answer there', async (t) => {
  const h = host(t, { threads: false })
  const id = Object.keys((await h.post('add', { title: 'Old wait', assignee: 'b' })).value.cards)[0]
  await h.handle.store.change(data => { data.cards[id].awaiting = { botId: 'b', since: 1000 } })
  h.team.reply({ botId: 'b', text: 'answer', since: 2000, heard: ['unknown'] })
  await h.settle()
  assert.deepEqual(h.cards()[0].notes.map(note => note.text), ['answer'])
})

test('a waiting card shows what its Bot is doing: reasoning as it streams and each tool call', async (t) => {
  let clock = 1000
  const h = host(t, { now: () => clock, threads: false })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Sửa lỗi đăng nhập' }, 'b')
  const id = h.cards()[0].id
  await h.post('note', { id, text: 'xem giúp log nhé' })
  const session = { id: 'b' }
  const event = (type, data, time = clock) => h.emit('session/event', session, { type, data, time })
  const frame = (frame) => h.emit('agent/assistant-stream', { agent: session, frame })
  const think = (attemptId, text) => frame({ type: 'chunk', attemptId, chunk: { type: 'reasoning-delta', index: 0, text } })

  event('turn/start', { turn: 1 }, 900)
  frame({ type: 'start', attemptId: 'a0' })
  think('a0', 'older work')
  assert.deepEqual((await h.post('state')).value.live, {})

  clock = 1100
  event('turn/start', { turn: 2 })
  frame({ type: 'start', attemptId: 'a1' })
  think('a1', '<signature>xyz</signature>\nThe user wants ')
  think('a1', 'the login log.')
  frame({ type: 'end', attemptId: 'a1', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 3 } })
  event('tool/call', { callId: 'k1', name: 'read_file', arguments: JSON.stringify({ path: '/var/log/app/login.log' }) })
  let live = (await h.post('state')).value.live[id]
  assert.equal(live.since, 1100)
  assert.deepEqual(live.steps, [
    { kind: 'think', text: 'The user wants the login log.' },
    { kind: 'tool', tool: 'read_file', target: 'login.log', input: 'path: /var/log/app/login.log', state: 'running' },
  ])
  event('tool/result', { message: { toolCallId: 'k1', isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] } })
  event('tool/call', { callId: 'k2', name: 'bash', arguments: JSON.stringify({ command: 'tail -n 50 login.log', description: 'Read the last lines' }) })
  event('tool/result', { message: { toolCallId: 'k2', content: [{ type: 'text', text: 'token expired\n' + 'x'.repeat(3000) }] } })
  frame({ type: 'start', attemptId: 'a2' })
  think('a2', 'half a thought')
  frame({ type: 'end', attemptId: 'a2', outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 6 } })
  frame({ type: 'start', attemptId: 'a3' })
  think('a3', 'Found it.')
  live = (await h.post('state')).value.live[id]
  assert.deepEqual(live.steps.map(step => [step.kind, step.text ?? step.tool, step.state]), [
    ['think', 'The user wants the login log.', undefined],
    ['tool', 'read_file', 'failed'],
    ['tool', 'bash', 'done'],
    ['think', 'Found it.', undefined],
  ])
  assert.equal(live.steps[1].output, 'ENOENT: no such file')
  assert.equal(live.steps[2].input, 'command: tail -n 50 login.log\ndescription: Read the last lines')
  assert.match(live.steps[2].output, /^token expired\nx+…$/)
  assert.equal(live.steps[2].output.length, 1200)
  const { input: _input, output: _output, ...line } = live.steps[2]
  assert.deepEqual(line, { kind: 'tool', tool: 'bash', note: 'Read the last lines', target: 'tail -n 50 login.log', state: 'done' })

  clock = 4100
  event('turn/end', { turn: 2 })
  h.team.reply({ botId: 'b', text: 'Lỗi do token hết hạn.', since: 1100, heard: h.team.requests })
  await h.settle()
  const state = (await h.post('state')).value
  assert.deepEqual(state.live, {})
  const answer = state.cards[id].notes.at(-1)
  assert.equal(answer.text, 'Lỗi do token hết hạn.')
  assert.equal(answer.trace.ms, 3000)
  assert.deepEqual(answer.trace.steps.map(step => step.kind), ['think', 'tool', 'tool', 'think'])
  assert.equal(answer.trace.steps[2].output.length, 600)
  assert.equal(state.trace, 'thinking')
  h.emit('session/event', { id: 'nobody' }, { type: 'turn/start', data: {}, time: 5000 })
  h.handle.dispose()
  assert.deepEqual(Object.keys(h.listeners), [])
})

test('the board level sets how much of a Bot\'s work shows and stays: off, tool calls, thinking, all', async (t) => {
  let clock = 1000
  const h = host(t, { now: () => clock, threads: false })
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Logs' }, 'b')
  const id = h.cards()[0].id
  const session = { id: 'b' }
  const event = (type, data) => h.emit('session/event', session, { type, data, time: clock })
  const frame = (frame) => h.emit('agent/assistant-stream', { agent: session, frame })
  const turn = async (text) => {
    await h.post('note', { id, text })
    clock += 100
    event('turn/start', {})
    frame({ type: 'start', attemptId: `a${clock}` })
    frame({ type: 'chunk', attemptId: `a${clock}`, chunk: { type: 'reasoning-delta', text: 'Thinking hard.' } })
    event('tool/call', { callId: `k${clock}`, name: 'bash', arguments: '{"command":"ls"}' })
    event('tool/result', { message: { toolCallId: `k${clock}`, content: 'a.txt' } })
  }
  const answer = async () => {
    const since = clock
    clock += 1000
    event('turn/end', {})
    h.team.reply({ botId: 'b', text: 'done', since, heard: [h.team.requests.at(-1)] })
    await h.settle()
    return h.cards()[0].notes.at(-1).trace
  }

  assert.equal((await h.post('trace', { trace: 'loud' })).error.message, 'Unknown level.')
  assert.equal((await h.post('trace', { trace: 'tools' })).value.trace, 'tools')
  await turn('one')
  assert.deepEqual((await h.post('state')).value.live[id].steps.map(step => step.kind), ['tool'])
  assert.deepEqual((await answer()).steps.map(step => step.kind), ['tool'])

  await h.post('trace', { trace: 'off' })
  await turn('two')
  assert.deepEqual((await h.post('state')).value.live, {})
  assert.equal(await answer(), undefined)

  await h.post('trace', { trace: 'all' })
  await turn('three')
  assert.deepEqual((await h.post('state')).value.live[id].steps.map(step => step.kind), ['think', 'tool'])
  const kept = await answer()
  assert.deepEqual(kept.steps[1], { kind: 'tool', tool: 'bash', target: 'ls', input: 'command: ls', output: 'a.txt', state: 'done' })
  assert.equal(JSON.parse(readFileSync(h.boardFile, 'utf8')).settings.trace, 'all')
})

test('a Bot on a local agent CLI shows its own tool lines; a kept trace is short', () => {
  const trace = { since: 0, steps: [{ kind: 'think', text: 'Plan it.\n▸ Read src/app.js\nLooks fine.\n▸ Ran npm test' }] }
  assert.deepEqual(keep({ ...trace, endedAt: 500 }).steps, [
    { kind: 'think', text: 'Plan it.' },
    { kind: 'tool', text: 'Read src/app.js', state: 'done' },
    { kind: 'think', text: 'Looks fine.' },
    { kind: 'tool', text: 'Ran npm test', state: 'done' },
  ])
  assert.equal(keep({ ...trace, endedAt: 500 }).ms, 500)
  const long = keep({ since: 0, endedAt: 1, steps: [{ kind: 'think', text: 'a'.repeat(5000) }, { kind: 'tool', tool: 'bash', state: 'running' }, { kind: 'think', text: 'b'.repeat(5000) }] })
  assert.deepEqual(long.steps.map(step => step.kind), ['tool', 'think'])
  assert.equal(long.steps[1].text.length, KEPT_THINK_MAX)
  assert.equal(long.steps[0].state, 'done')
  assert.equal(keep({ since: 0, steps: [] }), undefined)
  assert.equal(visibleThought('<signature>abc'), '')
  assert.equal(visibleThought('<b>bold</b>'), '<b>bold</b>')
  assert.deepEqual(callAbout('{"url":"https://example.com/a","query":"login"}'), { target: 'login' })
  assert.deepEqual(callAbout('not json'), {})
})

test('a card keeps the last 200 messages of its conversation', async (t) => {
  const h = host(t)
  const added = await h.post('add', { title: 'Long talk', assignee: 'b' })
  const id = Object.keys(added.value.cards)[0]
  for (let n = 1; n <= 205; n += 1) await h.post('note', { id, text: `m${n}` })
  const thread = h.cards()[0].notes
  assert.equal(thread.length, 200)
  assert.deepEqual([thread[0].text, thread.at(-1).text], ['m6', 'm205'])
})

test('a note whose delivery fails is kept on the card and says it was not sent', async (t) => {
  const h = host(t, { notes: { deliver: async () => { throw new Error('host busy') } } })
  const added = await h.post('add', { title: 'Ship', assignee: 'b' })
  const id = Object.keys(added.value.cards)[0]
  const result = await h.post('note', { id, text: 'still there?' })
  assert.deepEqual(result.error, { code: 'board/refused', message: 'Saved on the card, but not sent: host busy' })
  assert.deepEqual(h.cards()[0].notes.map(note => note.text), ['still there?'])
  assert.equal(h.cards()[0].awaiting, undefined)
})

test('disposing the plugin takes back its tool, its share on the CLI bridge and its route', async (t) => {
  const h = host(t)
  assert.deepEqual(h.registered.tools.map(tool => tool.name), ['board', 'wait_pane'])
  assert.deepEqual(h.team.bridged(), ['board', 'wait_pane'])
  assert.equal(h.registered.routes.length, 1)
  h.handle.dispose()
  assert.equal(h.registered.tools.length, 0)
  assert.deepEqual(h.team.bridged(), [])
  assert.equal(h.registered.routes.length, 0)
})

test('storage: atomic whole-file writes, a broken file kept aside, one writer per home', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-board-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'board.json')
  const store = openBoardStore(file)
  t.after(() => store.dispose())
  assert.deepEqual(store.read(), { version: 1, cards: {} })
  await Promise.all([1, 2, 3].map(n => store.change(data => { data.cards[`c_${n}`] = { id: `c_${n}`, n } })))
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).cards).sort(), ['c_1', 'c_2', 'c_3'])
  assert.deepEqual(readdirSync(dir).filter(entry => entry.endsWith('.tmp')), [])
  assert.deepEqual(await store.change(data => { data.cards.x = { id: 'x' }; return { error: 'no' } }), { error: 'no' })
  assert.equal(store.read().cards.x, undefined)
  writeFileSync(file, JSON.stringify({ version: 1, cards: { c_9: { id: 'c_9' }, bad: { id: 'other' } } }))
  assert.deepEqual(Object.keys(store.read().cards), ['c_9'])

  const other = openBoardStore(file, { lock: homeLock(join(dir, 'board.lock'), { pid: process.pid + 1, isAlive: () => true }) })
  assert.equal(other.readOnly(), true)
  assert.deepEqual(await other.change(data => { data.cards.y = { id: 'y' } }), { error: READ_ONLY })
  assert.deepEqual(Object.keys(other.read().cards), ['c_9'])

  writeFileSync(file, '{ not json')
  assert.deepEqual(store.read().cards, {})
  assert.equal(readdirSync(dir).some(entry => entry.startsWith('board.json.broken-')), true)
  assert.equal(existsSync(file), true)
})

test('a card handed to another Bot needs a brief, starts that Bot\'s card thread and closes it when done', async (t) => {
  const h = host(t)
  assert.match(await h.tool({ action: 'open', title: 'Draft the newsletter', assignee: 'Writer' }, 'a'), /^A card for Writer needs a brief/)
  const said = await h.tool({ action: 'open', title: 'Draft the newsletter', assignee: 'Writer', brief: 'Topic: the November release.\nKeep it under 300 words.' }, 'a')
  assert.match(said, /The card reaches Writer by itself; do not also message it\./)
  const [card] = h.cards()
  assert.equal(card.brief, 'Topic: the November release.\nKeep it under 300 words.')
  const thread = `ct-${card.id}`
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => [part.sessionId, part.card]), [[thread, card.id]])
  assert.equal(h.team.sent[0][0], thread)
  assert.match(h.team.sent[0][1], /^\[Card c_\w+ · "Draft the newsletter"\] from Chief\.\n\nTopic: the November release\.\nKeep it under 300 words\.\n\nThis conversation is for this card only\./)

  h.team.reply({ botId: 'b', cardId: card.id, sessionId: thread, text: 'On it.', since: Date.now() })
  await h.settle()
  await h.post('note', { id: card.id, text: 'mention the new board' })
  assert.deepEqual(h.team.sent.at(-1), [thread, `Note on card ${card.id} "Draft the newsletter": mention the new board`])
  assert.deepEqual(h.cards()[0].awaiting.cardId, card.id)
  h.team.reply({ botId: 'b', cardId: card.id, sessionId: thread, heard: [h.team.requests.at(-1)], text: 'Added it.', since: Date.now() })
  h.team.reply({ botId: 'c', cardId: card.id, sessionId: thread, text: 'not mine', since: Date.now() })
  await h.settle()
  assert.deepEqual(h.cards()[0].notes.map(note => [note.by, note.text]), [['b', 'On it.'], ['user', 'mention the new board'], ['b', 'Added it.']])

  assert.match(await h.tool({ action: 'complete', id: card.id, result: 'Draft in docs/news.md' }, 'b'), /^Finished/)
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => [part.sessionId, part.card]), [[thread, card.id]])
  await h.post('note', { id: card.id, text: 'clarify section 2' })
  assert.deepEqual(h.team.sent.at(-1), [thread, `Note on card ${card.id} "Draft the newsletter": clarify section 2`])
  await h.post('move', { id: card.id, status: 'done' })
  assert.deepEqual(h.team.state.bots.b.openParts, [])
  assert.deepEqual(h.team.state.bots.b.closedCards.map(closed => [closed.card, closed.sessionId]), [[card.id, thread]])
})

test('a card a Bot opens for itself needs a brief and runs in a card thread of its own', async (t) => {
  const h = host(t)
  assert.match(await h.tool({ action: 'open', title: 'Fix CI' }, 'gb'), /^A card needs a brief/)
  const said = await h.tool({ action: 'open', title: 'Fix CI', brief: 'The lint job fails on main.' }, 'gb')
  assert.match(said, /Its work runs in a conversation of its own that starts now: do not do it here\./)
  const [card] = h.cards()
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => [part.sessionId, part.card]), [[`ct-${card.id}`, card.id]])
  assert.deepEqual(h.team.sent.map(([sessionId]) => sessionId), [`ct-${card.id}`])
  assert.match(h.team.sent[0][1], /^\[Card c_\w+ · "Fix CI"\] opened by you\.\n\nThe lint job fails on main\.\n\nThis conversation is for this card only\./)
  assert.match(await h.tool({ action: 'open', title: 'Approve it', assignee: 'user' }, 'b'), /\(In progress, the user\)\.\n/)
  assert.equal(h.team.sent.length, 1)
})

test('without card threads a card a Bot opens for itself stays where it is', async (t) => {
  const h = host(t, { threads: false })
  const said = await h.tool({ action: 'open', title: 'Fix CI', brief: 'The lint job fails.' }, 'gb')
  assert.match(said, /The card could not get a conversation of its own, so do its work here after all\./)
  assert.deepEqual(h.team.sent, [])
})

test('an open card without a card thread moves into one, with a brief that says where its work was', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Merge the indexer', key: 'LIFE-782', brief: 'Merge #1209.' }, 'gb')
  await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'a')
  await h.tool({ action: 'open', title: 'Done already', brief: 'x' }, 'b')
  await h.tool({ action: 'open', title: 'Approve it', assignee: 'user' }, 'a')
  const [indexer, ci, done] = h.cards()
  await h.tool({ action: 'update', id: indexer.id, status: 'review', progress: 'PR #74 up', link: 'https://github.com/o/r/pull/74' }, 'b')
  await h.post('note', { id: indexer.id, text: 'wait for CI' })
  await h.tool({ action: 'complete', id: done.id, result: 'ok' }, 'b')
  closeCardThread(h.team.state.bots.b, indexer.id)
  closeCardThread(h.team.state.bots.c, ci.id)
  h.team.sent.length = 0

  h.team.live.set('c', { turn: 't1' })
  assert.deepEqual(await h.handle.adoptOnce(), { moved: [indexer.id], waiting: 1 })
  assert.equal(cardThreadSession(h.team.state.bots.b, indexer.id), `ct-${indexer.id}`)
  assert.deepEqual(h.team.sent.map(([sessionId]) => sessionId), [`ct-${indexer.id}`])
  assert.equal(h.team.sent[0][1], [
    `[Card ${indexer.id} · LIFE-782 · "Merge the indexer"] moved to a conversation of its own.`,
    '',
    'Merge #1209.',
    '',
    'Status: Review. Progress: PR #74 up. Links: https://github.com/o/r/pull/74',
    '',
    'Latest on the card:',
    '- the user: wait for CI',
    '',
    'Its earlier work is in the group "Ops" (read_group_chat): search it for LIFE-782 and read what you need before you act, and do not redo what is done. If the card is waiting (Review or Blocked), say its state in one line and stop.',
    '',
    `This conversation is for this card only. Keep it moving with board update (id ${indexer.id}); when you need the user to decide, board ask; finish with board complete and a one-line result: the card waits in Review for the user to accept it, and only the user moves it to Done; or board cancel with the reason.`,
  ].join('\n'))
  h.team.live.clear()
  assert.deepEqual(await h.handle.adoptOnce(), { moved: [ci.id], waiting: 0 })
  assert.equal(cardThreadSession(h.team.state.bots.c, ci.id), `ct-${ci.id}`)
  assert.deepEqual(await h.handle.adoptOnce(), { moved: [], waiting: 0 })
})

test('adopting after a restart leaves a card the Bot completed in Review alone', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Finished work', brief: 'x' }, 'b')
  await h.tool({ action: 'open', title: 'Waiting on the user', brief: 'y' }, 'b')
  const [finished, asked] = h.cards()
  await h.tool({ action: 'complete', id: finished.id, result: 'ok' }, 'b')
  await h.tool({ action: 'ask', id: asked.id, question: 'Where?', options: ['a', 'b'] }, 'b')
  closeCardThread(h.team.state.bots.b, finished.id)
  closeCardThread(h.team.state.bots.b, asked.id)
  h.team.sent.length = 0

  assert.deepEqual(await h.handle.adoptOnce(), { moved: [asked.id], waiting: 0 })
  assert.equal(cardThreadSession(h.team.state.bots.b, finished.id), undefined)
  assert.equal(cardThreadSession(h.team.state.bots.b, asked.id), `ct-${asked.id}`)
  assert.deepEqual(h.team.sent.map(([sessionId]) => sessionId), [`ct-${asked.id}`])
  assert.equal(h.cards().find(card => card.id === finished.id).status, 'review')
})

test('a card the user adds for a Bot starts its thread; cancelling or moving it to Done closes it', async (t) => {
  const h = host(t)
  const one = Object.values((await h.post('add', { title: 'Book the dentist', assignee: 'c', brief: 'Before Friday.' })).value.cards)[0]
  assert.match(h.team.sent[0][1], /from the user\.\n\nBefore Friday\./)
  await h.post('cancel', { id: one.id, reason: 'done by phone' })
  const two = Object.values((await h.post('add', { title: 'Renew the domain', assignee: 'c' })).value.cards).find(card => card.title === 'Renew the domain')
  assert.match(h.team.sent[1][1], /\n\nRenew the domain\n\n/)
  await h.post('move', { id: two.id, status: 'done' })
  assert.deepEqual(h.team.state.bots.c.openParts, [])
  assert.deepEqual(h.team.state.bots.c.closedCards.map(closed => closed.card), [one.id, two.id])
})

test('without card threads the brief still reaches the Bot, in its own chat', async (t) => {
  const team = fakeTeam()
  const notes = { ...team.notes, startCard: async () => ({ error: 'Card threads are not available.' }) }
  const h = host(t, { notes })
  await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'a')
  assert.deepEqual(team.sent.map(([sessionId]) => sessionId), ['c'])
  assert.match(team.sent[0][1], /The lint job fails\./)
})

test('the Main Bot passes on what the user said with board note; it reaches the card thread', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'a')
  const [card] = h.cards()
  assert.equal(await h.tool({ action: 'note', id: card.id }, 'a'), 'note needs the text to pass on.')
  assert.equal(await h.tool({ action: 'note', id: card.id, text: 'x' }, 'c'), `${card.id} is yours; just do it.`)
  assert.equal(await h.tool({ action: 'note', id: card.id, text: 'x' }, 'b'), `${card.id} belongs to Coder.`)
  assert.match(await h.tool({ action: 'note', id: card.id, text: 'the user says skip the e2e job' }, 'a'), /^Passed on to Coder on c_\w+\./)
  assert.deepEqual(h.team.sent.at(-1), [`ct-${card.id}`, `Note on card ${card.id} "Fix CI" from Chief: the user says skip the e2e job`])
  assert.deepEqual(h.cards()[0].notes.map(note => [note.by, note.text]), [['a', 'the user says skip the e2e job']])
})

test('a Bot\'s ask, Review and cancel push a short line naming the card; the user\'s own moves do not', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Fix login', key: 'LIFE-782', assignee: 'Writer', brief: 'Redirect loop after login.' }, 'a')
  const [card] = h.cards()
  await h.tool({ action: 'update', id: card.id, progress: 'found it' }, 'b')
  await h.tool({ action: 'ask', id: card.id, question: 'Ship today?', options: ['Yes', 'No'] }, 'b')
  await h.tool({ action: 'update', id: card.id, status: 'active' }, 'b')
  await h.tool({ action: 'update', id: card.id, status: 'review', progress: 'PR #12 is up' }, 'b')
  await h.post('move', { id: card.id, status: 'active' })
  await h.tool({ action: 'complete', id: card.id, result: 'Merged PR #12' }, 'b')
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Other' }, 'c')
  await h.tool({ action: 'cancel', reason: 'not needed' }, 'c')
  await h.settle()
  assert.deepEqual(h.team.pushes.map(push => push.text), [
    'Writer · LIFE-782: "Fix login" is ready for review: PR #12 is up',
    'Writer · LIFE-782: "Fix login" is ready for review, move it to Done if you accept it: Merged PR #12',
    `Coder · ${h.cards()[1].id}: stopped "Other": not needed`,
  ])
  assert.deepEqual(h.team.pushes[0].cardId, card.id)
  assert.deepEqual(h.team.pushes[0].botId, 'b')
  assert.deepEqual(h.team.cardEvents.filter(event => event.event === 'card.open').map(event => [event.cardId, event.text, event.options]), [[card.id, 'Ship today?', ['Yes', 'No']]])
})

test('a long card pushes when blocked, and does not spam periodic progress updates', async (t) => {
  let clock = 0
  const h = host(t, { now: () => clock })
  await h.tool({ action: 'open', title: 'Load test', key: 'LIFE-5', assignee: 'Writer', brief: 'Measure p99.' }, 'a')
  const [card] = h.cards()
  await h.tool({ action: 'update', id: card.id, progress: 'pane w1:p2 runs the test' }, 'b')
  clock = PROGRESS_AFTER_MS
  await h.tool({ action: 'update', id: card.id, progress: 'half of the runs done' }, 'b')
  clock += 60_000
  await h.tool({ action: 'update', id: card.id, progress: 'three quarters done' }, 'b')
  await h.tool({ action: 'update', id: card.id, status: 'blocked', need: 'the staging password' }, 'b')
  await h.tool({ action: 'update', id: card.id, status: 'active' }, 'b')
  clock += PROGRESS_PUSH_MS
  await h.tool({ action: 'update', id: card.id, progress: 'all runs done, writing it up' }, 'b')
  await h.settle()
  assert.deepEqual(h.team.pushes.map(push => push.text), [
    'Writer · LIFE-5: "Load test" is blocked: the staging password',
  ])
})

test('board outcomes carry their effects and clear the push stamp on close', () => {
  const { roster } = fakeTeam()
  const board = createBoard({ roster, now: () => 123 })
  const cards = {}
  const { card, effects: open } = board.bot(cards, 'open', 'a', undefined, { title: 'Fix CI', assignee: 'Writer', brief: 'Fix lint.' })
  assert.deepEqual(open.map(effect => effect.kind), ['start'])
  assert.equal(open[0].payload.cardId, card.id)
  const { effects: update } = board.bot(cards, 'update', 'b', undefined, { id: card.id, status: 'review', progress: 'Tests passed' })
  assert.deepEqual(update, [{ kind: 'push', text: `Writer · ${card.id}: "Fix CI" is ready for review: Tests passed` }])
  assert.equal(card.pushedAt, 123)
  const { effects: complete } = board.bot(cards, 'complete', 'b', undefined, { id: card.id, result: 'Merged' })
  assert.deepEqual(complete.map(effect => effect.kind), ['report', 'push'])
  assert.equal(complete[0].payload.botId, 'a')
  assert.equal(card.pushedAt, undefined)

  const { card: another, effects: add } = board.user.add(cards, { title: 'Book a room', assignee: 'b' })
  assert.deepEqual(add.map(effect => effect.kind), ['start'])
  assert.deepEqual(board.user.note(cards, another.id, 'For Friday').effects.map(effect => effect.kind), ['deliver'])
  board.bot(cards, 'update', 'b', undefined, { id: another.id, status: 'blocked' })
  assert.equal(another.pushedAt, 123)
  assert.deepEqual(board.user.move(cards, another.id, 'done').effects.map(effect => effect.kind), ['close'])
  assert.equal(another.pushedAt, undefined)
})

test('progress-only updates save progress without pushing to IM', async (t) => {
  let clock = 2 * PROGRESS_PUSH_MS
  const h = host(t, { now: () => clock })
  await h.tool({ action: 'open', title: 'Load test', brief: 'Measure p99.' })
  const [{ id }] = h.cards()
  clock += PROGRESS_PUSH_MS
  await h.tool({ action: 'update', id, progress: 'Half done' })
  clock += PROGRESS_PUSH_MS
  await h.tool({ action: 'update', id, progress: 'Writing results' })
  assert.equal(h.cards()[0].progress, 'Writing results')
  assert.deepEqual(h.team.pushes, [])
})

test('a completed card waits in Review, and completing it again sends no second push', async (t) => {
  let clock = 0
  const h = host(t, { now: () => clock })
  await h.tool({ action: 'open', title: 'Load test', brief: 'Measure p99.' })
  const [{ id }] = h.cards()
  clock = PROGRESS_AFTER_MS
  await h.tool({ action: 'complete', id, result: 'Measured p99' })
  assert.deepEqual(h.team.pushes.map(push => push.text), [`Writer · ${id}: "Load test" is ready for review, move it to Done if you accept it: Measured p99`])
  clock += PROGRESS_PUSH_MS
  assert.match(await h.tool({ action: 'complete', id, result: 'Measured p99' }), new RegExp(`^${id} is already in Review and waits for the user to accept it\\.`))
  assert.equal(h.cards()[0].status, 'review')
  assert.equal(h.cards()[0].doneAt, undefined)
  assert.equal(h.team.pushes.length, 1)
})

test('a card for a ticket takes its key from the title, and a second open card for it is refused', async (t) => {
  assert.equal(titleKey('LIFE-782: fix the redirect'), 'LIFE-782')
  assert.equal(titleKey('life-782 · step 2'), 'LIFE-782')
  assert.equal(titleKey('Fix LIFE-782 later'), undefined)
  assert.equal(titleKey('COVID-19 notes'), undefined)
  const h = host(t)
  await h.tool({ action: 'open', title: 'LIFE-782: fix the redirect', assignee: 'Writer', brief: 'x' }, 'a')
  const [card] = h.cards()
  assert.equal(card.key, 'LIFE-782')
  const refused = await h.tool({ action: 'open', title: 'LIFE-782: write the test', assignee: 'Coder', brief: 'y' }, 'a')
  assert.match(JSON.stringify(refused), new RegExp(`LIFE-782 already has an open card, ${card.id} \\(Writer\\): put this work on it with board note ${card.id}`))
  await h.tool({ action: 'complete', id: card.id, result: 'Merged' }, 'b')
  assert.match(await h.tool({ action: 'open', title: 'LIFE-782: write the test', assignee: 'Coder', brief: 'y' }, 'a'), new RegExp(`LIFE-782 already has an open card, ${card.id}`))
  await h.post('move', { id: card.id, status: 'done' })
  await h.tool({ action: 'open', title: 'LIFE-782: write the test', assignee: 'Coder', brief: `After ${card.id} (merged): add the test.` }, 'a')
  assert.equal(h.cards().length, 2)
})

test('a reply to a push about a card becomes a note on it, with the reply\'s own request id', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'a')
  const [card] = h.cards()
  assert.equal(await h.team.cardNote({ cardId: 'c_nope', text: 'x', requestId: 'im:telegram:1' }), false)
  assert.equal(await h.team.cardNote({ cardId: card.id, text: 'use node 22', requestId: 'im:telegram:2' }), true)
  assert.deepEqual(h.team.sent.at(-1), [`ct-${card.id}`, `Note on card ${card.id} "Fix CI": use node 22`])
  assert.equal(h.team.requests.at(-1), 'im:telegram:2')
  assert.deepEqual(h.cards()[0].notes.map(note => note.text), ['use node 22'])
})

test('the board adds its rules to every Bot\'s prompt and its open cards to the Main Bot\'s digest', async (t) => {
  const h = host(t)
  const rules = id => h.sections.get('ds-bot-board-rules').text({ agent: { id } })
  assert.match(rules('a'), /^## The board\n- A task becomes a card: board open/)
  assert.match(rules('ga'), /do not also message_bot it/)
  assert.match(rules('a'), /never pass card work on with @name in a group or message_bot/)
  assert.match(rules('a'), /answer from its status and progress \(team snapshot, board show\) first/)
  assert.match(rules('b'), /open the card yourself \(board open\) with a brief/)
  assert.match(rules('b'), /arrives in a conversation of its own that starts with "\[Card …\]"/)
  assert.match(rules('a'), /One open card per ticket/)
  assert.match(rules('b'), /board update progress in one line at each step/)
  assert.match(rules('gb'), /In this group, answer in a few lines/)
  assert.doesNotMatch(rules('b'), /In this group/)
  assert.doesNotMatch(rules('ga'), /In this group/)
  assert.equal(rules('nobody'), '')
  const [part] = h.team.parts
  assert.equal(part('a'), 'Open cards: none.')
  await h.tool({ action: 'open', title: 'Fix CI', key: 'LIFE-9', assignee: 'Coder', brief: 'x' }, 'a')
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Mine', status: 'todo' }, 'b')
  assert.match(part('a'), /^Open cards:\n- c_\w+ · LIFE-9 · Coder · In progress · Fix CI\n- c_\w+ · Writer · Todo · Mine$/)
  h.handle.dispose()
  assert.equal(h.team.parts.size, 0)
  assert.equal(h.sections.size, 0)
})

test('the watchdog tells the user once about a stuck card, a card left in Review and a card whose Bot is gone', async (t) => {
  let clock = 0
  const h = host(t, { now: () => clock, config: { watchMs: 0 } })
  const hour = 3_600_000
  await h.tool({ action: 'open', title: 'Stuck work', assignee: 'Writer', brief: 'x' }, 'a')
  await h.tool({ action: 'open', brief: 'Do it.', title: 'Needs a look', status: 'review' }, 'b')
  await h.tool({ action: 'open', title: 'Orphan', assignee: 'Coder', brief: 'x', status: 'todo' }, 'a')
  const [stuck, review, orphan] = h.cards()
  clock = 2 * hour
  assert.deepEqual(await h.handle.watchOnce(), [])
  delete h.team.state.bots.c
  clock = 4 * hour
  assert.deepEqual((await h.handle.watchOnce()).map(alert => alert.text), [
    `Writer · ${stuck.id}: "Stuck work" has not moved for 4h`,
    `Board · ${orphan.id}: "Orphan" has no assignee: its Bot is gone`,
  ])
  assert.deepEqual(await h.handle.watchOnce(), [])
  clock = 25 * hour
  assert.deepEqual((await h.handle.watchOnce()).map(alert => alert.text), [`Writer · ${review.id}: "Needs a look" has waited for you in Review for 25h: review it, then move it to Done if you accept it`])
  await h.tool({ action: 'update', id: stuck.id, progress: 'half way' }, 'b')
  clock = 29 * hour
  assert.deepEqual((await h.handle.watchOnce()).map(alert => alert.text), [`Writer · ${stuck.id}: "Stuck work" has not moved for 4h`])
  await h.settle()
  assert.equal(h.team.pushes.length, 4)
})

test('disposing the board stops an in-flight watchdog before it saves or pushes', async (t) => {
  let clock = 0
  let pause = false
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const h = host(t, {
    now: () => clock,
    config: { watchMs: 0, stuckMs: 100 },
    async load() {
      if (!pause) return
      started.resolve()
      await resume.promise
    },
  })
  await h.tool({ action: 'open', title: 'Stuck work', assignee: 'Writer', brief: 'Run the tests.' }, 'a')
  assert.equal(h.cards()[0].status, 'active')
  const before = readFileSync(h.boardFile, 'utf8')
  const change = t.mock.method(h.handle.store, 'change')
  clock = 100
  pause = true
  const pass = h.handle.watchOnce()
  await started.promise
  h.handle.dispose()
  resume.resolve()
  const alerts = await pass
  assert.deepEqual({
    board: readFileSync(h.boardFile, 'utf8'),
    changes: change.mock.callCount(),
    pushes: h.team.pushes,
    alerts,
  }, { board: before, changes: 0, pushes: [], alerts: [] })
})

test('the herdr panes a shell command drives, and a pane read through the herdr CLI', async () => {
  assert.deepEqual(panesIn('H=~/.local/bin/herdr; $H agent prompt w1:p1J "go" --wait; $H pane read w1D:p7 | tail; $H agent get w1:p1J'), ['w1:p1J', 'w1D:p7'])
  assert.deepEqual(panesIn('for p in w1:p1C w1:p1F; do herdr pane close $p; done'), [])
  assert.deepEqual(panesIn('echo w1:p1J'), [])
  assert.equal(commandOf(JSON.stringify({ description: 'Send it', command: 'herdr agent prompt w1:p1T "x"' })), 'herdr agent prompt w1:p1T "x"')
  assert.equal(commandOf({ cmd: 'ls' }), 'ls')
  assert.equal(commandOf({ path: 'a' }), '')
  assert.equal(herdrBinary({ herdr: '/opt/herdr' }), '/opt/herdr')
  assert.equal(herdrBinary({}, '/nowhere'), 'herdr')

  const calls = []
  const answers = {
    read: { ok: true, stdout: '● Running tests\nok  pkg/a  3.1s\n\n', stderr: '' },
    get: { ok: true, stdout: JSON.stringify({ result: { pane: { agent_status: 'working', terminal_title_stripped: ' Integration tests ' } } }), stderr: '' },
  }
  const herdr = createHerdr({ binary: 'hd', exec: async (file, args) => { calls.push([file, ...args]); return answers[args[1]] } })
  assert.deepEqual(await herdr.read('w1:p1T'), { text: '● Running tests\nok  pkg/a  3.1s', status: 'working', title: 'Integration tests' })
  assert.deepEqual(calls, [['hd', 'pane', 'read', 'w1:p1T', '--source', 'recent-unwrapped', '--lines', '200'], ['hd', 'pane', 'get', 'w1:p1T']])
  assert.deepEqual(await herdr.read('--help'), { error: 'Not a pane.' })
  assert.deepEqual(await herdr.read('w1:p1 ; rm'), { error: 'Not a pane.' })
  answers.read = { ok: false, stdout: JSON.stringify({ error: { code: 'pane_not_found', message: 'pane w1:p1T not found' } }), stderr: '' }
  assert.deepEqual(await herdr.read('w1:p1T'), { error: 'pane w1:p1T not found', gone: true })
  const missing = createHerdr({ exec: async () => ({ ok: false, stdout: '', stderr: '', missing: true }) })
  assert.deepEqual(await missing.read('w1:p1T'), { error: 'herdr is not installed here.' })
  assert.deepEqual(await missing.status('w1:p1T'), { error: 'herdr is not installed here.' })
  calls.length = 0
  assert.deepEqual(await herdr.status('w1:p1T'), { status: 'working' })
  assert.deepEqual(calls, [['hd', 'pane', 'get', 'w1:p1T']])
  assert.deepEqual(await herdr.status('--help'), { error: 'Not a pane.' })
  answers.get = answers.read
  assert.deepEqual(await herdr.status('w1:p1T'), { error: 'pane w1:p1T not found', gone: true })
})

test('a card a Bot opened reports that it waits in Review back where it was opened', async (t) => {
  const h = host(t, { now: () => 5000 })
  const inThread = id => { h.team.owners[`ct-${id}`] = { botId: 'b' }; return `ct-${id}` }

  await h.tool({ action: 'open', title: 'Research desk', brief: 'Find out what it is.' }, 'b')
  const [own] = h.cards()
  await h.tool({ action: 'complete', id: own.id, result: 'A funding-arb tool', link: 'https://docs.example.com/desk' }, inThread(own.id))
  assert.deepEqual(h.team.delivered, [{
    toId: 'b', role: 'card', note: `Card ${own.id} ended in its own conversation`,
    text: `Card ${own.id} "Research desk" is finished (Writer) and waits in Review for the user to accept it: A funding-arb tool (https://docs.example.com/desk)\nTell the user here in a line or two how it ended, with the card id; the whole work stays on the card.`,
  }])
  assert.deepEqual(h.cards()[0].log.at(-1), { at: 5000, by: 'b', status: 'review' })

  h.team.delivered.length = 0
  await h.tool({ action: 'open', title: 'Quick one', brief: 'Small.' }, 'b')
  const quick = h.cards().find(card => card.title === 'Quick one')
  await h.tool({ action: 'complete', id: quick.id, result: 'Done' }, 'b')
  assert.deepEqual(h.team.delivered, [])

  h.team.state.rooms.r1.sessions = { a: 'ga', b: 'gb' }
  await h.tool({ action: 'open', title: 'Write docs', assignee: 'Writer', brief: 'Docs for 782.' }, 'ga')
  const docs = h.cards().find(card => card.title === 'Write docs')
  await h.tool({ action: 'cancel', id: docs.id, reason: 'already written' }, inThread(docs.id))
  assert.equal(h.team.delivered.length, 1)
  assert.deepEqual({ ...h.team.delivered[0], text: undefined }, { toId: 'a', sessionId: 'ga', role: 'room', roomId: 'r1', note: `card ${docs.id} ended`, text: undefined })
  assert.match(h.team.delivered[0].text, new RegExp(`^Card ${docs.id} "Write docs" was cancelled \\(Writer\\): already written\\n`))

  h.team.delivered.length = 0
  await h.post('add', { title: 'Mine', assignee: 'b', brief: 'Do it.' })
  const mine = h.cards().find(card => card.title === 'Mine')
  await h.tool({ action: 'complete', id: mine.id, result: 'ok' }, inThread(mine.id))
  assert.deepEqual(h.team.delivered, [])
})

test('a card keeps the herdr panes its Bot drives from the card thread, and the page reads only those', async (t) => {
  const reads = []
  const herdr = { read: async (pane) => { reads.push(pane); return { text: `tail of ${pane}`, status: 'working' } } }
  const h = host(t, { herdr, now: () => 5000 })
  await h.tool({ action: 'open', title: 'Speed up tests', assignee: 'Writer', brief: 'Under 3 minutes.' }, 'a')
  const [card] = h.cards()
  const thread = `ct-${card.id}`
  h.team.owners[thread] = { botId: 'b' }
  const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await h.settle() }
  const call = (sessionId, command) => h.emit('session/event', { id: sessionId }, { type: 'tool/call', data: { callId: `k${reads.length}`, name: 'bash', arguments: JSON.stringify({ command }) } })

  call(thread, 'H=~/.local/bin/herdr; $H agent prompt w1:p1T "Find the slow tests" --wait --timeout 1800000')
  await flush()
  assert.deepEqual(h.cards()[0].panes, [{ id: 'w1:p1T', at: 5000 }])
  call(thread, 'herdr agent get w1:p1T')
  call('b', 'herdr agent prompt w1:p9 "other work"')
  await flush()
  assert.deepEqual(h.cards()[0].panes.map(entry => entry.id), ['w1:p1T'])
  assert.match(await h.tool({ action: 'show' }, 'a'), /herdr pane: w1:p1T/)

  assert.deepEqual((await h.post('pane', { id: card.id, pane: 'w1:p1T' })).value, { pane: 'w1:p1T', at: 5000, text: 'tail of w1:p1T', status: 'working' })
  assert.deepEqual(await h.post('pane', { id: card.id, pane: 'w1:p9' }), { ok: false, error: { code: 'board/refused', message: 'That pane is not on the card.' } })
  assert.equal((await h.post('pane', { id: 'c_nope', pane: 'w1:p1T' })).ok, false)
  assert.deepEqual(reads, ['w1:p1T'])

  assert.match(await h.tool({ action: 'update', id: card.id, pane: '-rf' }, 'b'), /^pane is a herdr pane id/)
  for (const pane of ['w1:p2', 'w1:p3', 'w1:p4', 'w1:p1T']) await h.tool({ action: 'update', id: card.id, pane }, 'b')
  assert.deepEqual(h.cards()[0].panes.map(entry => entry.id), ['w1:p2', 'w1:p3', 'w1:p4', 'w1:p1T'])
})

test('a wait on a herdr pane counts once the pane was seen working, or after a while', () => {
  const waits = {}
  assert.deepEqual(addWait(waits, { pane: 'w1:p1', until: ['soon'], botId: 'b', id: 'w0', at: 0 }), { error: 'until is one or more of idle, done, blocked.' })
  const { wait } = addWait(waits, { pane: 'w1:p1', botId: 'b', id: 'w1', at: 0, note: '  then  open a PR ' })
  assert.deepEqual(wait, { id: 'w1', pane: 'w1:p1', until: ['idle', 'done', 'blocked'], botId: 'b', since: 0, note: 'then open a PR' })
  assert.equal(check(wait, { status: 'idle' }, 1000), undefined)
  assert.deepEqual(check(wait, { status: 'working' }, 2000), { armed: true })
  assert.deepEqual(check({ ...wait, armed: true }, { status: 'done' }, 3000), { kind: 'match', status: 'done' })
  assert.deepEqual(check(wait, { status: 'idle' }, ARM_MS), { kind: 'match', status: 'idle' })
  assert.deepEqual(check(wait, { error: 'gone', gone: true }, 10), { kind: 'gone' })
  assert.equal(check({ ...wait, armed: true }, { error: 'herdr is not installed here.' }, 10), undefined)
  assert.deepEqual(check(wait, { status: 'working' }, WAIT_MAX_MS), { kind: 'expired', status: 'working' })
  assert.equal(addWait(waits, { pane: 'w1:p1', until: ['done'], botId: 'b', id: 'w2', at: 5 }).replaced, true)
  assert.deepEqual(Object.keys(waits), ['w2'])
  for (let i = 1; i < WAITS_PER_BOT; i++) addWait(waits, { pane: `w1:p${i + 1}`, botId: 'b', id: `x${i}`, at: 5 })
  assert.match(addWait(waits, { pane: 'w9:p9', botId: 'b', id: 'y', at: 5 }).error, /already wait on 10 panes/)
  assert.equal(addWait(waits, { pane: 'w9:p9', botId: 'c', id: 'y', at: 5 }).error, undefined)

  const text = wakeText({ ...wait, cardId: 'c_1' }, { kind: 'match', status: 'done' }, 'a\nb\n```\nlast\n')
  assert.equal(text, 'herdr pane w1:p1 is done.\nIt is the work of card c_1.\nYour note when you started waiting: then open a PR\nWhat it shows last:\n```\na\nb\n`\u200b``\nlast\n```\nCheck the result in the pane, board update the card\'s progress in one line, then go on with the work.')
  assert.match(wakeText(wait, { kind: 'match', status: 'done' }), /Check the result in the pane, then go on with the work\.$/)
  assert.match(wakeText({ ...wait, until: ['done'] }, { kind: 'expired', status: 'working' }), /^herdr pane w1:p1 did not get to done within 24 hours; it is working\. The wait ended\./)
})

test('wait_pane keeps the wait on the board and wakes the Bot where it asked, also after a restart', async (t) => {
  let clock = 1000
  const statuses = { 'w1:p1T': 'idle', 'w1:p2': 'working' }
  const herdr = {
    status: async pane => (pane in statuses ? { status: statuses[pane] } : { error: 'pane not found', gone: true }),
    read: async pane => ({ text: `tests passed in ${pane}`, status: statuses[pane] }),
  }
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-board-wait-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'board.json')
  const h = host(t, { file, herdr, now: () => clock })
  const wait = (args, sessionId) => h.registered.tools.find(entry => entry.name === 'wait_pane').execute(args, { agent: { id: sessionId } })

  await h.tool({ action: 'open', title: 'Speed up tests', assignee: 'Writer', brief: 'Under 3 minutes.' }, 'a')
  const [card] = h.cards()
  const thread = `ct-${card.id}`
  h.team.owners[thread] = { botId: 'b' }
  assert.equal(await wait({ pane: 'w1:p1T', until: ['done', 'idle'], note: 'open the PR' }, thread),
    'Waiting for herdr pane w1:p1T to be done or idle. When it gets there you are woken here with what it shows, also after a restart. End your turn now; do not wait for it with herdr agent wait, --wait or a background job. It is idle now.')
  assert.equal(await wait({ pane: 'w1:p2' }, 'b'), 'Waiting for herdr pane w1:p2 to be idle, done or blocked. When it gets there you are woken here with what it shows, also after a restart. End your turn now; do not wait for it with herdr agent wait, --wait or a background job. It is working now.')
  assert.equal(await wait({ pane: 'w1:p404' }, 'b'), 'herdr has no pane w1:p404.')
  assert.equal(await wait({ pane: 'w1:p1T' }, 'nobody'), 'Only Bots on the team can use wait_pane.')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const waits = Object.values(saved.waits)
  assert.deepEqual(waits.map(entry => [entry.pane, entry.botId, entry.cardId]), [['w1:p1T', 'b', card.id], ['w1:p2', 'b', undefined]])
  assert.deepEqual(saved.cards[card.id].panes.map(entry => entry.id), ['w1:p1T'])

  assert.deepEqual(await h.handle.waits.poll(), [])
  statuses['w1:p1T'] = 'working'
  assert.deepEqual(await h.handle.waits.poll(), [])
  assert.equal(h.team.delivered.length, 0)

  h.handle.dispose()
  const again = host(t, { file, herdr, now: () => clock })
  again.team.state.bots.b.openParts = []
  addCardThreadFor(again.team.state.bots.b, thread, card.id)
  statuses['w1:p1T'] = 'done'
  statuses['w1:p2'] = 'blocked'
  clock += 5000
  assert.equal((await again.handle.waits.poll()).length, 2)
  assert.deepEqual(again.team.delivered.map(entry => [entry.toId, entry.sessionId, entry.role, entry.note]), [
    ['b', thread, 'wake', 'herdr pane w1:p1T · the wait you started is over'],
    ['b', undefined, 'wake', 'herdr pane w1:p2 · the wait you started is over'],
  ])
  assert.match(again.team.delivered[0].text, new RegExp(`^herdr pane w1:p1T is done\\.\\nIt is the work of card ${card.id}\\.\\nYour note when you started waiting: open the PR\\nWhat it shows last:\\n\`\`\`\\ntests passed in w1:p1T\\n`))
  assert.match(again.team.delivered[1].text, /^herdr pane w1:p2 is blocked\./)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).waits, undefined)
  assert.deepEqual(await again.handle.waits.poll(), [])
})

test('wait_pane stop ends a wait, and a pane that is gone wakes its Bot once', async (t) => {
  const statuses = { 'w1:p1': 'working' }
  const herdr = { status: async pane => (pane in statuses ? { status: statuses[pane] } : { error: 'pane not found', gone: true }), read: async () => ({ text: '' }) }
  const h = host(t, { herdr })
  const wait = (args, sessionId = 'b') => h.registered.tools.find(entry => entry.name === 'wait_pane').execute(args, { agent: { id: sessionId } })
  await wait({ pane: 'w1:p1' })
  assert.equal(await wait({ pane: 'w1:p1', stop: true }), 'Stopped waiting on w1:p1.')
  assert.equal(await wait({ pane: 'w1:p1', stop: true }), 'You do not wait on w1:p1.')
  await wait({ pane: 'w1:p1' }, 'gb')
  delete statuses['w1:p1']
  h.team.state.rooms.r1.sessions = { a: 'ga', b: 'gb' }
  await h.handle.waits.poll()
  assert.deepEqual(h.team.delivered.map(entry => [entry.sessionId, entry.role, entry.roomId]), [['gb', 'room', 'r1']])
  assert.match(h.team.delivered[0].text, /^herdr pane w1:p1 is gone \(closed, or its agent left\)\.\nCheck the result/)
  await h.handle.waits.poll()
  assert.equal(h.team.delivered.length, 1)
})

test('the herdr-panes skill tells a Bot how to hand work to a pane without holding its turn', async () => {
  const provider = herdrSkillProvider()
  const [candidate] = await provider.list()
  assert.equal(candidate.name, 'herdr-panes')
  assert.equal(candidate.source, 'bundled')
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  assert.ok(existsSync(candidate.locator))
  const skill = await provider.get(candidate)
  assert.doesNotMatch(skill.content, /^---/)
  assert.match(skill.content, /herdr agent prompt <pane> "<task>"`, without `--wait`/)
  assert.match(skill.content, /call `wait_pane` with the pane, and end your turn/)
  assert.match(skill.content, /Never close a pane/)
})

test('a card finished while its PR is open waits in Review, and the user moves it to Done once every PR is merged', async (t) => {
  const prs = { 'https://github.com/o/r/pull/7': 'OPEN', 'https://github.com/o/r/pull/8': 'OPEN' }
  const h = host(t, { prs })
  await h.tool({ action: 'open', title: 'Draft the newsletter', assignee: 'Writer', brief: 'Write it.' }, 'a')
  const [{ id }] = h.cards()
  await h.tool({ action: 'update', id, link: 'https://github.com/o/r/pull/7/files' })
  const said = await h.tool({ action: 'complete', id, result: 'Draft in docs/news.md', link: 'https://github.com/o/r/pull/8' })
  assert.match(said, /waits in Review until o\/r#7, o\/r#8 are merged; after that the user moves it to Done/)
  let [card] = h.cards()
  assert.deepEqual([card.status, card.result, card.waitsMerge, card.doneAt], ['review', 'Draft in docs/news.md', true, undefined])
  assert.equal(card.need, 'Merge [o/r#7](https://github.com/o/r/pull/7), [o/r#8](https://github.com/o/r/pull/8).')
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => part.card), [id])
  assert.match(h.team.pushes.at(-1).text, /is ready for review, merge o\/r#7, o\/r#8: Draft in docs\/news\.md/)
  assert.deepEqual([h.team.delivered.at(-1).toId, h.team.delivered.at(-1).text.split('\n')[0]], ['a', `Card ${id} "Draft the newsletter" is finished (Writer) and waits in Review until o/r#7, o/r#8 are merged: Draft in docs/news.md (https://github.com/o/r/pull/8)`])
  const reports = h.team.delivered.length

  prs['https://github.com/o/r/pull/7'] = 'MERGED'
  prs['https://github.com/o/r/pull/8'] = undefined
  assert.deepEqual(await h.handle.mergeOnce(), [])
  assert.equal(h.cards()[0].status, 'review')

  prs['https://github.com/o/r/pull/8'] = 'MERGED'
  assert.deepEqual(await h.handle.mergeOnce(), [id]);
  [card] = h.cards()
  assert.deepEqual([card.status, card.result, card.waitsMerge, card.need, card.doneAt], ['review', 'Draft in docs/news.md', undefined, 'Review the result, then move the card to Done if you accept it.', undefined])
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => part.card), [id])
  assert.match(h.team.pushes.at(-1).text, /"Draft the newsletter": o\/r#7, o\/r#8 merged, waiting for your review/)
  assert.equal(h.team.delivered.length, reports)
  assert.deepEqual(await h.handle.mergeOnce(), [])

  await h.post('move', { id, status: 'done' })
  card = h.cards()[0]
  assert.deepEqual([card.status, typeof card.doneAt, card.need], ['done', 'number', undefined])
  assert.deepEqual(h.team.state.bots.b.openParts, [])
})

test('a card whose PRs are already merged, or that has none, goes to Review at once', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Fix CI', brief: 'Fix it.', progress: 'x' })
  assert.match(await h.tool({ action: 'complete', result: 'Fixed', link: 'https://github.com/o/r/pull/9' }), /^Finished/)
  assert.deepEqual([h.cards()[0].status, h.cards()[0].doneAt], ['review', undefined])
  await h.tool({ action: 'open', title: 'Write notes', brief: 'Write them.' })
  assert.match(await h.tool({ action: 'complete', result: 'Written', link: 'https://example.com/notes' }), /^Finished/)
  assert.deepEqual([h.cards()[1].status, h.cards()[1].doneAt], ['review', undefined])
})

test('a card moved into Review with a PR waits for the merge; leaving Review stops the wait', async (t) => {
  const prs = { 'https://github.com/o/r/pull/7': 'OPEN' }
  const h = host(t, { prs })
  await h.tool({ action: 'open', title: 'Ship it', brief: 'Ship.' })
  await h.tool({ action: 'update', status: 'review', need: 'Look at it.' })
  assert.equal(h.cards()[0].waitsMerge, undefined)
  await h.tool({ action: 'update', link: 'https://github.com/o/r/pull/7', need: 'Merge it.' })
  assert.equal(h.cards()[0].waitsMerge, true)
  const [{ id }] = h.cards()
  await h.post('move', { id, status: 'active' })
  assert.equal(h.cards()[0].waitsMerge, undefined)
  prs['https://github.com/o/r/pull/7'] = 'MERGED'
  assert.deepEqual(await h.handle.mergeOnce(), [])
  assert.equal(h.cards()[0].status, 'active')
  await h.tool({ action: 'update', status: 'review' })
  assert.deepEqual(await h.handle.mergeOnce(), [id])
  assert.deepEqual([h.cards()[0].status, h.cards()[0].result, h.cards()[0].doneAt], ['review', 'Merged o/r#7', undefined])
  assert.equal(h.cards()[0].need, 'Review the result, then move the card to Done if you accept it.')
})

test('PR addresses and gh states', async () => {
  assert.equal(prUrl(' https://github.com/o/r.js/pull/12/files?x=1 '), 'https://github.com/o/r.js/pull/12')
  assert.equal(prUrl('https://github.com/o/r/issues/12'), undefined)
  assert.equal(prUrl('https://github.com/o/r/pull/12x'), undefined)
  assert.deepEqual(prsOf([{ url: 'https://github.com/o/r/pull/1' }, 'https://github.com/o/r/pull/1#top', undefined, { url: 'https://example.com' }]), ['https://github.com/o/r/pull/1'])
  assert.equal(ghBinary({ gh: '/opt/gh' }), '/opt/gh')
  const calls = []
  const signedOut = { ok: false, stdout: '' }
  const answers = [{ ok: true, stdout: '{"state":"MERGED"}' }, { ok: false, stdout: '' }, signedOut, { ok: true, stdout: '{"state":"DRAFT"}' }, signedOut]
  const gh = createPrs({ binary: 'gh', exec: async (file, args) => { calls.push([file, ...args]); return answers.shift() } })
  assert.equal(await gh.state('https://github.com/o/r/pull/3/files'), 'MERGED')
  assert.deepEqual(calls[0], ['gh', 'pr', 'view', 'https://github.com/o/r/pull/3', '--json', 'state'])
  assert.equal(await gh.state('https://github.com/o/r/pull/3'), undefined)
  assert.deepEqual(calls[2], ['gh', 'auth', 'status', '--json', 'hosts'])
  assert.equal(await gh.state('https://github.com/o/r/pull/3'), undefined)
  assert.equal(await gh.state('https://example.com'), undefined)
  assert.equal(calls.length, 5)
})

test('a PR the active gh account cannot see is read as the next signed-in account, which then reads that owner first', async () => {
  const url = 'https://github.com/org/r/pull/82'
  const hosts = { hosts: { 'github.com': [
    { state: 'success', active: true, login: 'mine' },
    { state: 'success', active: false, login: 'work' },
    { state: 'error', active: false, login: 'broken' },
  ] } }
  const calls = []
  const exec = async (file, args, env) => {
    calls.push([args.join(' '), env?.GH_TOKEN])
    if (args[0] === 'auth' && args[1] === 'status') return { ok: true, stdout: JSON.stringify(hosts) }
    if (args[0] === 'auth' && args[1] === 'token') return { ok: true, stdout: `token-${args[3]}\n` }
    return env?.GH_TOKEN === 'token-work' ? { ok: true, stdout: '{"state":"MERGED"}' } : { ok: false, stdout: '' }
  }
  const gh = createPrs({ exec })
  assert.deepEqual(await gh.accounts(), ['mine', 'work'])
  calls.length = 0
  assert.equal(await gh.state(url), 'MERGED')
  assert.deepEqual(calls.filter(([, token]) => token !== undefined).map(([, token]) => token), ['token-mine', 'token-work'])
  calls.length = 0
  assert.equal(await gh.state('https://github.com/org/r/pull/83'), 'MERGED')
  assert.deepEqual(calls, [['auth token -u work', undefined], [`pr view https://github.com/org/r/pull/83 --json state`, 'token-work']])
})

test('a card in progress that nothing runs for nudges its Bot, then tells the user, once each', async (t) => {
  let clock = 0
  const h = host(t, { now: () => clock, config: { watchMs: 0 } })
  const min = 60_000
  await h.tool({ action: 'open', title: 'Ship the fix', assignee: 'Writer', brief: 'Ship it.' }, 'a')
  const [{ id }] = h.cards()
  const before = h.team.delivered.length
  h.team.live.set(`ct-${id}`, { turn: {} })
  clock = 30 * min
  assert.deepEqual(await h.handle.idleOnce(), [])
  h.team.live.delete(`ct-${id}`)
  assert.deepEqual(await h.handle.idleOnce(), [{ id, step: 'nudge' }])
  const nudge = h.team.delivered.at(-1)
  assert.deepEqual([nudge.toId, nudge.sessionId, nudge.role, nudge.note], ['b', `ct-${id}`, 'wake', `card ${id} · nothing runs for it`])
  assert.match(nudge.text, /is In progress, but nothing runs for it/)
  assert.deepEqual(await h.handle.idleOnce(), [])
  clock = 49 * min
  assert.deepEqual(await h.handle.idleOnce(), [])
  clock = 50 * min
  assert.deepEqual(await h.handle.idleOnce(), [{ id, step: 'tell' }])
  assert.equal(h.team.pushes.at(-1).text, `Writer · ${id}: "Ship the fix" is In progress but nothing has run for it for 50 min; send it a note or move it`)
  clock = 500 * min
  assert.deepEqual(await h.handle.idleOnce(), [])
  assert.equal(h.team.delivered.length, before + 1)
  await h.post('note', { id, text: 'Go on.' })
  assert.equal(h.cards()[0].idle, undefined)
})

test('a card that waits on a pane, waits for an answer or left In progress is not idle', async (t) => {
  let clock = 0
  const herdr = { status: async () => ({ status: 'working' }), read: async () => ({ text: '' }) }
  const h = host(t, { now: () => clock, herdr, config: { watchMs: 0 } })
  await h.tool({ action: 'open', title: 'Run the suite', brief: 'Run it.' })
  const [{ id }] = h.cards()
  const waitPane = h.registered.tools.find(entry => entry.name === 'wait_pane')
  await waitPane.execute({ pane: 'w1:p1' }, { agent: { id: `ct-${id}` } })
  clock = 3_600_000
  assert.deepEqual(await h.handle.idleOnce(), [])
  await waitPane.execute({ pane: 'w1:p1', stop: true }, { agent: { id: `ct-${id}` } })
  await h.tool({ action: 'update', id, status: 'review', need: 'Look.' })
  clock = 2 * 3_600_000
  assert.deepEqual(await h.handle.idleOnce(), [])
  await h.tool({ action: 'update', id, status: 'active' })
  clock = 3 * 3_600_000
  assert.deepEqual(await h.handle.idleOnce(), [{ id, step: 'nudge' }])
  await waitPane.execute({ pane: 'w1:p1' }, { agent: { id: `ct-${id}` } })
  assert.deepEqual(await h.handle.idleOnce(), [])
  assert.equal(h.cards()[0].idle, undefined)
})

test('in a card thread a board call without an id is about that card, not the newest one', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'First', brief: 'One.' })
  await h.tool({ action: 'open', title: 'Second', brief: 'Two.' })
  const [first, second] = h.cards()
  assert.match(await h.tool({ action: 'update', progress: 'half way' }, `ct-${first.id}`), new RegExp(`^Updated ${first.id}`))
  assert.deepEqual(h.cards().map(card => card.progress), ['half way', ''])
  assert.match(await h.tool({ action: 'complete', result: 'Done one' }, `ct-${first.id}`), new RegExp(`^Finished ${first.id}`))
  assert.deepEqual(h.cards().map(card => card.status), ['review', 'active'])
  assert.match(await h.tool({ action: 'update', progress: 'from chat' }), new RegExp(`^Updated ${second.id}`))
  await h.tool({ action: 'open', title: 'Third', brief: 'Three.' })
  assert.match(await h.tool({ action: 'update', id: second.id, progress: 'named' }, `ct-${h.cards()[2].id}`), new RegExp(`^Updated ${second.id}`))
})

test('the user finishing or cancelling a card tells its opener quietly and stops a turn that still runs', async (t) => {
  const h = host(t)
  for (const [endpoint, payload, what, stop] of [
    ['move', { status: 'done' }, 'was moved to Done by the user', 'The user moved card ID to Done on the board. Stop the work on it now and end your turn.'],
    ['cancel', { reason: 'Not needed' }, 'was cancelled by the user: Not needed', 'The user cancelled card ID on the board: Not needed. Stop the work on it now and end your turn.'],
  ]) {
    await h.tool({ action: 'open', title: 'Draft', assignee: 'Writer', brief: 'Draft it.' }, 'a')
    const { id } = h.cards().at(-1)
    h.team.live.set(`ct-${id}`, { turn: {} })
    await h.post(endpoint, { id, ...payload })
    const [told, report] = h.team.delivered.slice(-2)
    assert.deepEqual([told.toId, told.sessionId, told.steer, told.text], ['b', `ct-${id}`, true, stop.replace('ID', id)])
    assert.deepEqual([report.toId, report.role], ['a', 'wake'])
    assert.equal(report.text, `Card ${id} "Draft" ${what}\nThe user did this on the board, so there is nothing to tell them. Do not go on with the card, and do not open it again.`)
    assert.deepEqual(h.cards().at(-1).log.at(-1).by, 'user')
    h.team.live.delete(`ct-${id}`)
  }
  const { value } = await h.post('add', { title: 'Mine', assignee: 'b', brief: 'x' })
  const mine = Object.values(value.cards).find(card => card.title === 'Mine')
  const count = h.team.delivered.length
  await h.post('cancel', { id: mine.id })
  assert.equal(h.team.delivered.length, count)
})

test('a finished card moved back to In progress starts its Bot again in a new thread', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Fix CI', brief: 'Fix the flaky job.' })
  const [{ id }] = h.cards()
  await h.tool({ action: 'complete', id, result: 'Pinned the runner' })
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => part.card), [id])
  await h.post('move', { id, status: 'done' })
  assert.deepEqual(h.team.state.bots.b.openParts, [])
  const sent = h.team.sent.length
  await h.post('move', { id, status: 'active' })
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => part.card), [id])
  const [sessionId, text] = h.team.sent.at(-1)
  assert.equal(h.team.sent.length, sent + 1)
  assert.equal(sessionId, `ct-${id}`)
  assert.match(text, new RegExp(`^\\[Card ${id} · "Fix CI"\\] was Done; the user moved it back to In progress\\.\\n\\nFix the flaky job\\.\\n\\nResult so far: Pinned the runner\\.`))
  await h.post('move', { id, status: 'done' })
  await h.post('move', { id, status: 'todo' })
  assert.equal(h.team.sent.length, sent + 1)
})

test('the user moving a Review card back to In progress starts its Bot again, not a Done one', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Fix CI', brief: 'Fix the flaky job.' })
  const [{ id }] = h.cards()
  await h.tool({ action: 'complete', id, result: 'Pinned the runner' })
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => part.card), [id])

  await h.post('move', { id, status: 'active' })
  assert.deepEqual(h.team.state.bots.b.openParts.map(part => part.card), [id])
  const [sessionId, text] = h.team.sent.at(-1)
  assert.equal(sessionId, `ct-${id}`)
  assert.match(text, new RegExp(`^\\[Card ${id} · "Fix CI"\\] was in Review; the user moved it back to In progress\\.`))
  assert.match(text, /The user did not accept it\./)
  const [card] = h.cards()
  assert.deepEqual([card.status, card.completedBy, card.doneAt], ['active', undefined, undefined])
})

test('a Review card the Bot did not complete is not rejected when the user moves it back', async (t) => {
  const h = host(t)
  await h.tool({ action: 'open', title: 'Deploy it', brief: 'Deploy.' })
  const [{ id }] = h.cards()
  await h.tool({ action: 'update', id, status: 'review', need: 'Approve the deploy' })
  const sent = h.team.sent.length

  await h.post('move', { id, status: 'active' })
  assert.equal(h.cards()[0].status, 'active')
  assert.equal(h.cards()[0].completedBy, undefined)
  assert.equal(h.team.sent.length, sent)
  assert.doesNotMatch(JSON.stringify(h.team.sent.slice(sent)), /did not accept/i)
})

test('completing again with the same result after the PR merged, before the poller ran, sends no second report', async (t) => {
  const url = 'https://github.com/o/r/pull/41'
  const prs = { [url]: 'OPEN' }
  const h = host(t, { prs })
  await h.tool({ action: 'open', title: 'Merge it', brief: 'x' })
  const [{ id }] = h.cards()
  await h.tool({ action: 'complete', id, result: 'PR open', link: url })
  assert.deepEqual([h.cards()[0].status, h.cards()[0].waitsMerge], ['review', true])
  const pushes = h.team.pushes.length
  const reports = h.team.delivered.length

  prs[url] = 'MERGED'
  assert.match(await h.tool({ action: 'complete', id, result: 'PR open', link: url }), /already in Review and waits for the user to accept it/)
  const [card] = h.cards()
  assert.deepEqual([card.status, card.waitsMerge, card.need, card.doneAt], ['review', undefined, 'Review the result, then move the card to Done if you accept it.', undefined])
  assert.equal(h.team.pushes.length, pushes)
  assert.equal(h.team.delivered.length, reports)
})

test('a PR closed without merging, or one gh cannot read, is said on the card and told once', async (t) => {
  const url = 'https://github.com/o/r/pull/7'
  const prs = { [url]: 'OPEN' }
  const h = host(t, { prs })
  await h.tool({ action: 'open', title: 'Ship it', brief: 'Ship.' })
  await h.tool({ action: 'complete', result: 'Shipped', link: url })
  const pushes = () => h.team.pushes.length
  let count = pushes()
  prs[url] = 'CLOSED'
  assert.deepEqual(await h.handle.mergeOnce(), [])
  let [card] = h.cards()
  assert.deepEqual([card.status, card.mergeIssue], ['review', 'closed'])
  assert.equal(card.need, `[o/r#7](${url}) was closed without merging. Reopen and merge it, send a note with what to do instead, or move the card to Done if you accept it.`)
  assert.equal(h.team.pushes.at(-1).text, `Writer · ${card.id}: "Ship it": o/r#7 closed without merging, the card stays in Review`)
  assert.equal(pushes(), count + 1)
  await h.handle.mergeOnce()
  assert.equal(pushes(), count + 1)
  prs[url] = 'OPEN'
  await h.handle.mergeOnce();
  [card] = h.cards()
  assert.deepEqual([card.mergeIssue, card.need], [undefined, `Merge [o/r#7](${url}).`])
  prs[url] = undefined
  count = pushes()
  await h.handle.mergeOnce()
  await h.handle.mergeOnce()
  assert.deepEqual([h.cards()[0].mergeIssue, pushes()], [undefined, count])
  await h.handle.mergeOnce();
  [card] = h.cards()
  assert.equal(card.mergeIssue, 'unread')
  assert.match(card.need, /^gh could not read \[o\/r#7\]\(\S+\) as mine or work \(/)
  assert.match(h.team.pushes.at(-1).text, /cannot read o\/r#7 as mine or work, the card stays in Review$/)
  assert.equal(pushes(), count + 1)
  await h.handle.mergeOnce()
  assert.equal(pushes(), count + 1)
  prs[url] = 'MERGED'
  assert.deepEqual(await h.handle.mergeOnce(), [card.id]);
  [card] = h.cards()
  assert.deepEqual([card.status, card.mergeIssue, card.mergeMisses, card.need, card.doneAt], ['review', undefined, undefined, 'Review the result, then move the card to Done if you accept it.', undefined])
})

test('board update really moves a card to another Bot, with its brief, status, progress, links and notes', async (t) => {
  const closes = []
  const h = host(t, { wrap: notes => ({ ...notes, closeCard: async payload => { closes.push(payload); return notes.closeCard(payload) } }) })
  const id = (await h.tool({ action: 'open', title: 'Review gate', assignee: 'user', brief: 'Gate the review.', key: 'LIFE-901' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  await h.tool({ action: 'update', id, status: 'review', progress: 'PR up', link: 'https://github.com/o/r/pull/7', need: 'Approve it.' }, 'a')
  await h.post('note', { id, text: 'wait for CI' })
  const before = h.cards().find(card => card.id === id)
  const said = await h.tool({ action: 'update', id, assignee: 'Coder' }, 'a')
  assert.match(said, new RegExp(`Updated ${id}`))
  assert.match(said, /Moved c_[0-9a-f]{8} · LIFE-901 to Coder\./)
  const after = h.cards().find(card => card.id === id)
  assert.equal(after.assignee, 'c')
  assert.deepEqual(
    [after.brief, after.status, after.progress, after.key, after.links, after.notes],
    [before.brief, before.status, before.progress, before.key, before.links, before.notes])
  assert.deepEqual(after.log.at(-1).by, 'a')
  assert.equal(closes.length, 0)
  assert.equal(h.team.sent.length, 1)
  const [sessionId, text] = h.team.sent[0]
  assert.equal(sessionId, `ct-${id}`)
  assert.match(text, /Gate the review\./)
  assert.match(text, /Status: Review\./)
  assert.match(text, /PR up/)
  assert.match(text, /https:\/\/github\.com\/o\/r\/pull\/7/)
  assert.match(text, /wait for CI/)
  assert.match(text, new RegExp(`board update \\(id ${id}\\)`))

  const refused = await h.tool({ action: 'update', id, assignee: 'Nobody', progress: 'should not land' }, 'a')
  assert.equal(refused, 'No Bot named Nobody. Use an exact name from list_bots, or "user".')
  const unchanged = h.cards().find(card => card.id === id)
  assert.equal(unchanged.assignee, 'c')
  assert.equal(unchanged.progress, before.progress)
})

test('only a Main Bot or the current assignee may move a card', async (t) => {
  const h = host(t)
  const id = (await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'b')).match(/c_[0-9a-f]{8}/)[0]
  assert.equal(await h.tool({ action: 'update', id, assignee: 'Writer' }, 'b'), `${id} belongs to Coder.`)
  assert.equal(await h.tool({ action: 'update', id, assignee: 'user' }, 'b'), `${id} belongs to Coder.`)
  assert.equal(h.cards().find(card => card.id === id).assignee, 'c')

  const userId = (await h.tool({ action: 'open', title: 'Approve it', assignee: 'user' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  assert.equal(await h.tool({ action: 'update', id: userId, assignee: 'Coder' }, 'c'), `${userId} belongs to the user.`)
  const opened = (await h.tool({ action: 'open', title: 'Sign off', assignee: 'user', brief: 'Check it.' }, 'b')).match(/c_[0-9a-f]{8}/)[0]
  assert.equal(await h.tool({ action: 'update', id: opened, assignee: 'Writer' }, 'b'), `${opened} belongs to the user.`)

  assert.doesNotMatch(await h.tool({ action: 'update', id, assignee: 'Writer' }, 'c'), /belongs|No Bot/)
  assert.equal(h.cards().find(card => card.id === id).assignee, 'b')
  assert.doesNotMatch(await h.tool({ action: 'update', id, assignee: 'Coder' }, 'a'), /belongs|No Bot/)
  assert.equal(h.cards().find(card => card.id === id).assignee, 'c')
})

test('moving a card to its current assignee is a no-op, and other fields still apply', async (t) => {
  const closes = []
  const h = host(t, { wrap: notes => ({ ...notes, closeCard: async payload => { closes.push(payload); return notes.closeCard(payload) } }) })
  const id = (await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  const sent = h.team.sent.length
  const said = await h.tool({ action: 'update', id, assignee: 'Coder', progress: 'still on it' }, 'a')
  assert.match(said, new RegExp(`Updated ${id}`))
  assert.doesNotMatch(said, /Moved|belongs|No Bot/)
  assert.equal(h.cards().find(card => card.id === id).progress, 'still on it')
  assert.equal(h.team.sent.length, sent)
  assert.equal(closes.length, 0)
  assert.equal(cardThreadSession(h.team.state.bots.c, id), `ct-${id}`)
})

test('a card moved Bot to Bot closes the old thread with a stop and keeps its room', async (t) => {
  const closes = []
  const h = host(t, { wrap: notes => ({ ...notes, closeCard: async payload => { closes.push(payload); return notes.closeCard(payload) } }) })
  const id = (await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.', key: 'LIFE-902' }, 'ga')).match(/c_[0-9a-f]{8}/)[0]
  await h.tool({ action: 'update', id, progress: 'half way', link: 'https://github.com/o/r/pull/9' }, 'a')
  const before = h.cards().find(card => card.id === id)
  const sent = h.team.sent.length
  await h.tool({ action: 'update', id, assignee: 'Writer' }, 'a')
  assert.equal(closes.length, 1)
  assert.equal(closes[0].botId, 'c')
  assert.equal(closes[0].cardId, id)
  assert.match(closes[0].stop, new RegExp(`Chief moved card ${id} · LIFE-902 to Writer\\.`))
  assert.equal(cardThreadSession(h.team.state.bots.c, id), undefined)
  assert.equal(cardThreadSession(h.team.state.bots.b, id), `ct-${id}`)
  assert.equal(h.team.sent.length, sent + 1)
  assert.match(h.team.sent.at(-1)[1], /The lint job fails\./)
  assert.match(h.team.sent.at(-1)[1], /half way/)
  const after = h.cards().find(card => card.id === id)
  assert.deepEqual([after.assignee, after.roomId, after.brief, after.links], ['b', before.roomId, before.brief, before.links])

  const sentToUser = h.team.sent.length
  await h.tool({ action: 'update', id, assignee: 'user' }, 'a')
  assert.equal(closes.length, 2)
  assert.equal(closes[1].botId, 'b')
  assert.match(closes[1].stop, new RegExp(`Chief moved card ${id} · LIFE-902 to the user\\.`))
  assert.equal(cardThreadSession(h.team.state.bots.b, id), undefined)
  assert.equal(h.team.sent.length, sentToUser)
  assert.equal(h.cards().find(card => card.id === id).assignee, 'user')
})

test('the assignee moving its own card on is not told to stop by itself', async (t) => {
  const closes = []
  const h = host(t, { wrap: notes => ({ ...notes, closeCard: async payload => { closes.push(payload); return notes.closeCard(payload) } }) })
  const id = (await h.tool({ action: 'open', title: 'Fix CI', assignee: 'Coder', brief: 'The lint job fails.' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  await h.tool({ action: 'update', id, assignee: 'Writer' }, 'c')
  assert.equal(closes.length, 1)
  assert.equal(closes[0].botId, 'c')
  assert.equal(closes[0].stop, undefined)
  assert.equal(h.cards().find(card => card.id === id).assignee, 'b')
})

test('a failed start for a moved card does not fall back, and adoptOnce delivers it exactly once', async (t) => {
  let fails = 1
  const h = host(t, { wrap: notes => ({ ...notes, startCard: async payload => (fails-- > 0 ? { error: 'boom' } : notes.startCard(payload)) }) })
  const id = (await h.tool({ action: 'open', title: 'Review gate', assignee: 'user', brief: 'Gate the review.' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  const sent = h.team.sent.length
  const said = await h.tool({ action: 'update', id, assignee: 'Coder' }, 'a')
  assert.match(said, /The new assignee gets the card as soon as it can\./)
  assert.doesNotMatch(said, /do its work here/)
  assert.equal(h.cards().find(card => card.id === id).assignee, 'c')
  assert.equal(h.team.sent.length, sent)
  assert.equal(cardThreadSession(h.team.state.bots.c, id), undefined)

  h.team.live.set('c', { turn: 't1' })
  assert.deepEqual(await h.handle.adoptOnce(), { moved: [], waiting: 1 })
  assert.equal(h.team.sent.length, sent)
  h.team.live.clear()
  assert.deepEqual(await h.handle.adoptOnce(), { moved: [id], waiting: 0 })
  assert.equal(h.team.sent.length, sent + 1)
  assert.equal(h.team.sent.at(-1)[0], `ct-${id}`)
  assert.deepEqual(await h.handle.adoptOnce(), { moved: [], waiting: 0 })
  assert.equal(h.team.sent.length, sent + 1)
})

test('a failed start on a move is retried by itself after the startup adopt loop stopped, and only once', async (t) => {
  let fails = 1
  const h = host(t, {
    config: { adoptMs: 10 },
    wrap: notes => ({ ...notes, startCard: async payload => (fails-- > 0 ? { error: 'boom' } : notes.startCard(payload)) }),
  })
  await delay(100)
  const id = (await h.tool({ action: 'open', title: 'Review gate', assignee: 'user', brief: 'Gate the review.' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  const sent = h.team.sent.length
  await h.tool({ action: 'update', id, assignee: 'Coder' }, 'a')
  assert.equal(h.cards().find(card => card.id === id).assignee, 'c')
  assert.equal(cardThreadSession(h.team.state.bots.c, id), undefined)

  h.team.live.set('c', { turn: 't1' })
  await delay(50)
  assert.equal(h.team.sent.length, sent)
  h.team.live.clear()
  const deadline = Date.now() + 2000
  while (cardThreadSession(h.team.state.bots.c, id) === undefined && Date.now() < deadline) await delay(10)
  assert.equal(cardThreadSession(h.team.state.bots.c, id), `ct-${id}`)
  await delay(50)
  assert.equal(h.team.sent.filter(entry => entry[0] === `ct-${id}`).length, 1)
  assert.equal(h.team.sent.length, sent + 1)
})

test('the board route moves a card between the user and its Bots', async (t) => {
  const closes = []
  const h = host(t, { wrap: notes => ({ ...notes, closeCard: async payload => { closes.push(payload); return notes.closeCard(payload) } }) })
  const id = (await h.tool({ action: 'open', title: 'Review gate', assignee: 'user', brief: 'Gate the review.' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  const sent = h.team.sent.length
  const moved = await h.post('reassign', { id, assignee: 'c' })
  assert.equal(moved.ok, true)
  assert.equal(moved.value.cards[id].assignee, 'c')
  assert.equal(h.team.sent.length, sent + 1)
  assert.equal(cardThreadSession(h.team.state.bots.c, id), `ct-${id}`)
  assert.equal(h.cards().find(card => card.id === id).log.at(-1).by, 'user')

  const again = await h.post('reassign', { id, assignee: 'c' })
  assert.equal(again.ok, true)
  assert.equal(h.team.sent.length, sent + 1)
  assert.deepEqual((await h.post('reassign', { id, assignee: 'zz' })).error, { code: 'board/refused', message: 'No such Bot.' })
  assert.equal((await h.post('reassign', { id: 'c_00000000', assignee: 'c' })).error.message, 'No such card.')
  assert.equal(h.cards().find(card => card.id === id).assignee, 'c')

  const back = await h.post('reassign', { id, assignee: 'user' })
  assert.equal(back.value.cards[id].assignee, 'user')
  assert.equal(cardThreadSession(h.team.state.bots.c, id), undefined)
  assert.equal(closes.length, 1)
  assert.match(closes[0].stop, /user/i)
  await h.post('cancel', { id })
  assert.equal((await h.post('reassign', { id, assignee: 'b' })).error.message, 'That card is already finished.')
})

test('a completed card in Review cannot be reassigned, while its other updates still apply', async (t) => {
  const h = host(t)
  const id = (await h.tool({ action: 'open', title: 'Review gate', brief: 'Gate it.' }, 'b')).match(/c_[0-9a-f]{8}/)[0]
  await h.tool({ action: 'complete', id, result: 'Checked' }, 'b')
  let card = h.cards().find(entry => entry.id === id)
  assert.deepEqual([card.status, card.assignee, card.completedBy], ['review', 'b', 'b'])

  assert.equal(await h.tool({ action: 'update', id, assignee: 'Coder' }, 'a'), `${id} is already finished.`)
  card = h.cards().find(entry => entry.id === id)
  assert.deepEqual([card.status, card.assignee, card.completedBy, card.progress], ['review', 'b', 'b', ''])

  assert.match(await h.tool({ action: 'update', id, progress: 'Looks good' }, 'b'), /Updated/)
  assert.match(await h.tool({ action: 'update', id, link: 'https://github.com/o/r/pull/7' }, 'b'), /Updated/)
  card = h.cards().find(entry => entry.id === id)
  assert.deepEqual([card.status, card.progress, card.links.map(link => link.url)], ['review', 'Looks good', ['https://github.com/o/r/pull/7']])

  assert.match(await h.tool({ action: 'update', id, status: 'active' }, 'b'), /Updated/)
  assert.equal(h.cards().find(entry => entry.id === id).completedBy, undefined)
  assert.match(await h.tool({ action: 'update', id, assignee: 'Coder' }, 'b'), /Moved/)
  assert.equal(h.cards().find(entry => entry.id === id).assignee, 'c')
})

test('the board route refuses to reassign a card that waits in Review', async (t) => {
  const h = host(t)
  const id = (await h.tool({ action: 'open', title: 'Review gate', brief: 'Gate it.' }, 'b')).match(/c_[0-9a-f]{8}/)[0]
  await h.tool({ action: 'complete', id, result: 'Checked' }, 'b')
  const sent = h.team.sent.length

  assert.equal((await h.post('reassign', { id, assignee: 'c' })).error.message, 'That card is already finished.')
  assert.equal(h.cards().find(entry => entry.id === id).assignee, 'b')
  assert.equal(h.team.sent.length, sent)

  await h.post('move', { id, status: 'active' })
  const resumed = h.team.sent.length
  const moved = await h.post('reassign', { id, assignee: 'c' })
  assert.equal(moved.ok, true)
  assert.equal(h.cards().find(entry => entry.id === id).assignee, 'c')
  assert.equal(h.team.sent.length, resumed + 1)
})

test('the board tool says assignee also works on update', async (t) => {
  const h = host(t)
  const tool = h.registered.tools.find(entry => entry.name === 'board')
  assert.match(tool.parameters.properties.assignee.description, /update/)
})

test('a follow-up note from a Bot on a Review card wakes that Bot when the assignee replies, including presented files', async (t) => {
  const h = host(t)
  const id = (await h.tool({ action: 'open', title: 'Draft invoice', assignee: 'Writer', brief: 'Create draft.' }, 'a')).match(/c_[0-9a-f]{8}/)[0]
  const thread = `ct-${id}`
  h.emit('session/event', { id: thread }, { type: 'deliverables/presented', data: { files: [{ path: '/tmp/draft-1.png' }] } })
  await h.tool({ action: 'complete', id, result: 'Draft created' }, thread)
  assert.equal(h.team.delivered.length, 1)
  assert.match(h.team.delivered[0].text, /\/tmp\/draft-1\.png/)

  await h.tool({ action: 'note', id, text: 'Redo on Mat Bao and send PNG' }, 'a')
  const card = h.cards().find(entry => entry.id === id)
  assert.equal(card.replyToBot?.botId, 'a')
  const reqId = card.awaiting?.requests?.at(-1)
  h.emit('session/event', { id: thread }, { type: 'deliverables/presented', data: { files: [{ path: '/tmp/matbao.png' }] } })
  h.team.reply({ botId: 'b', sessionId: thread, text: 'Done on Mat Bao', since: Date.now(), heard: reqId ? [reqId] : [] })
  await delay(20)
  assert.equal(h.team.delivered.length, 2)
  assert.equal(h.team.delivered[1].toId, 'a')
  assert.match(h.team.delivered[1].text, /Done on Mat Bao/)
  assert.match(h.team.delivered[1].text, /\/tmp\/matbao\.png/)
  assert.equal(h.cards().find(entry => entry.id === id).replyToBot, undefined)
})

test('closedPanes extracts pane ids only from herdr pane close segments', () => {
  assert.deepEqual(closedPanes('herdr pane close w1:p3V'), ['w1:p3V'])
  assert.deepEqual(closedPanes('~/.local/bin/herdr pane close --force w1:p3V w1:p4V'), ['w1:p3V', 'w1:p4V'])
  assert.deepEqual(closedPanes('H=~/.local/bin/herdr; $H pane close w1:p3V'), ['w1:p3V'])
  assert.deepEqual(closedPanes('herdr agent read w1:p1T && herdr pane close w1:p3V'), ['w1:p3V'])
  assert.deepEqual(closedPanes('herdr agent prompt w1:p1T "hi"'), [])
  assert.deepEqual(closedPanes('pane close w1:p3V'), [])
})

test('moving a card to Review or reassigning it drops its waits so a gone pane does not wake the Bot', async (t) => {
  const statuses = { 'w1:p3V': 'working', 'w1:p4V': 'working', 'w1:p5V': 'working' }
  const herdr = { status: async pane => (pane in statuses ? { status: statuses[pane] } : { error: 'pane not found', gone: true }), read: async () => ({ text: '' }) }
  const h = host(t, { herdr })
  const wait = (args, sessionId) => h.registered.tools.find(entry => entry.name === 'wait_pane').execute(args, { agent: { id: sessionId } })

  await h.tool({ action: 'open', title: 'Fix nightly panic', assignee: 'Writer', brief: 'Fix it.' }, 'a')
  const [card] = h.cards()
  const thread = `ct-${card.id}`
  await wait({ pane: 'w1:p3V' }, thread)
  await h.tool({ action: 'complete', id: card.id, result: 'Deployed rev 02139' }, thread)
  delete statuses['w1:p3V']
  const before = h.team.delivered.length
  assert.deepEqual(await h.handle.waits.poll(), [])
  assert.equal(h.team.delivered.length, before)

  await h.post('move', { id: card.id, status: 'active' })
  await h.tool({ action: 'update', id: card.id, status: 'review', need: 'Check nightly.' }, thread)
  await wait({ pane: 'w1:p4V' }, thread)
  assert.deepEqual(await h.handle.waits.poll(), [])
  await h.tool({ action: 'update', id: card.id, progress: 'Follow-up check' }, thread)
  statuses['w1:p4V'] = 'done'
  assert.equal((await h.handle.waits.poll()).length, 1)

  await h.tool({ action: 'update', id: card.id, status: 'active' }, thread)
  await wait({ pane: 'w1:p5V' }, thread)
  await h.tool({ action: 'update', id: card.id, assignee: 'Coder' }, 'b')
  delete statuses['w1:p5V']
  const afterReassign = h.team.delivered.length
  assert.deepEqual(await h.handle.waits.poll(), [])
  assert.equal(h.team.delivered.length, afterReassign)
})

test('a Bot closing a pane with herdr pane close drops its own wait without a gone wake', async (t) => {
  const statuses = { 'w1:p3V': 'working' }
  const herdr = { status: async pane => (pane in statuses ? { status: statuses[pane] } : { error: 'pane not found', gone: true }), read: async () => ({ text: '' }) }
  const h = host(t, { herdr })
  const wait = (args, sessionId) => h.registered.tools.find(entry => entry.name === 'wait_pane').execute(args, { agent: { id: sessionId } })
  const runBash = async (sessionId, callId, command, { isError = false, text = '' } = {}) => {
    h.emit('session/event', { id: sessionId }, { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } })
    h.emit('session/event', { id: sessionId }, { type: 'tool/result', data: { message: { toolCallId: callId, isError, content: [{ type: 'text', text }] } } })
    await delay(10)
  }

  await wait({ pane: 'w1:p3V' }, 'b')
  await wait({ pane: 'w1:p3V' }, 'c')

  await runBash('b', 'k1', 'herdr pane close w1:p3V', { isError: true, text: 'failed' })
  await runBash('b', 'k2', 'herdr pane close w1:p3V', { text: 'boom\n[Command finished with exit code 1]' })

  await runBash('b', 'k3', 'herdr pane close w1:p3V', { text: '{"ok":true}\n[Command finished with exit code 0]' })
  delete statuses['w1:p3V']
  await h.handle.waits.poll()
  assert.deepEqual(h.team.delivered.map(entry => entry.toId), ['c'])
  assert.match(h.team.delivered[0].text, /^herdr pane w1:p3V is gone/)
})

test('a Board ask has one winning pick and delivers it in the original Board thread', async (t) => {
  let started
  const deliveryStarted = new Promise(resolve => { started = resolve })
  let allowDelivery
  const gate = new Promise(resolve => { allowDelivery = resolve })
  t.after(() => allowDelivery())
  const h = host(t, { wrap: notes => ({
    ...notes,
    async deliver(input) {
      if (input.text === 'Yes') { started(); await gate }
      return notes.deliver(input)
    },
  }) })
  await h.tool({ action: 'open', brief: 'Deliver it.', title: 'Release' })
  const [card] = h.cards()
  await h.post('note', { id: card.id, text: 'Release conversation' })
  const rootId = h.cards()[0].notes.at(-1).id
  await h.tool({ action: 'ask', id: card.id, threadId: rootId, question: 'Ship?', options: ['Yes', 'No'] })
  const askId = h.cards()[0].notes.at(-1).id
  const first = h.post('answer', { askId, answer: 'Yes' })
  await deliveryStarted
  assert.equal((await h.post('answer', { askId, answer: 'No' })).error.code, 'bot/stale')
  assert.equal(h.team.cardEvents.filter(event => event.event === 'card.closed').length, 0)
  allowDelivery()
  assert.equal((await first).ok, true)
  assert.deepEqual(h.cards()[0].notes.filter(note => note.answerTo === askId).map(note => [note.threadId, note.text]), [[rootId, 'Yes']])
  assert.deepEqual(h.team.cardEvents.filter(event => event.event === 'card.closed').map(entry => [entry.id, entry.picked]), [[askId, 'Yes']])
})

test('readPane reads live output when a reused pane id belongs to a different card, and notePanes accepts Bash/pwsh tools', async (t) => {
  const reads = []
  const herdr = {
    read: async (pane) => { reads.push(pane); return { text: `live output of ${pane}`, status: 'working' } },
    status: async () => ({ status: 'working', terminal: 'term-2' }),
  }
  const h = host(t, { herdr, now: () => 5000 })
  await h.tool({ action: 'open', title: 'Old card', assignee: 'Writer', brief: 'First.' }, 'a')
  await h.tool({ action: 'open', title: 'New card', assignee: 'Writer', brief: 'Second.' }, 'a')
  const [oldCard, newCard] = h.cards()
  const oldThread = `ct-${oldCard.id}`
  const newThread = `ct-${newCard.id}`

  h.emit('session/event', { id: oldThread }, { type: 'tool/call', data: { callId: 'b1', name: 'Bash', arguments: JSON.stringify({ command: 'cd /repo && herdr tab create --label old' }) } })
  h.emit('session/event', { id: oldThread }, { type: 'tool/result', data: { message: { toolCallId: 'b1', isError: false, content: [{ type: 'text', text: JSON.stringify({ result: { type: 'tab_created', root_pane: { pane_id: 'w1:p2', terminal_id: 'term-1' } } }) }] } } })
  await delay(10)
  await h.handle.store.change(data => {
    data.owned['w1:p2'].closed = { text: 'archived old output', at: 5000 }
  })

  await h.tool({ action: 'update', id: newCard.id, pane: 'w1:p2' }, newThread)
  const oldView = await h.post('pane', { id: oldCard.id, pane: 'w1:p2' })
  assert.equal(oldView.value.closed, true)
  assert.equal(oldView.value.text, 'archived old output')

  const newView = await h.post('pane', { id: newCard.id, pane: 'w1:p2' })
  assert.equal(newView.value.closed, undefined)
  assert.equal(newView.value.text, 'live output of w1:p2')
  assert.deepEqual(reads, ['w1:p2'])

  const calls = []
  const cli = createHerdr({
    binary: 'hd',
    exec: async (_file, args) => {
      calls.push(args)
      if (args[0] === 'agent' && args[1] === 'get') {
        return { ok: true, stdout: JSON.stringify({ result: { agent: { pane_id: 'w3B:p3', agent_status: 'idle', terminal_id: 'term-x', state_change_seq: 99 } } }), stderr: '' }
      }
      return { ok: true, stdout: JSON.stringify({ result: { pane: { agent_status: 'working', terminal_id: 'term-y' } } }), stderr: '' }
    },
  })
  assert.deepEqual(await cli.status('review-spending'), { pane: 'w3B:p3', status: 'idle', terminal: 'term-x', seq: 99 })
  assert.deepEqual(await cli.status('w1:p1T'), { status: 'working', terminal: 'term-y' })
  assert.equal(await cli.agentSeq('w3B:p3'), 99)
})
