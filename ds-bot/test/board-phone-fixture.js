import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { startRelayServer } from '../../link/server/server.ts'
import { API_VERSION } from '../src/host/mobile.ts'
import * as hostPlugin from '../index.js'
import { RelayTransport, RpcClient, SecureTransport, deviceIdFor, generateKeyPair, parsePairingUri, randomToken } from '../link.js'
import * as boardPlugin from '../src/board/entry.ts'
import { ROUTE } from '../src/board/plugin.ts'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}
export const TITLE = 'Check the release'
const server = await startRelayServer()
after(() => server.close())

export async function pair(t, { mountBoard = true, fixture } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-board-phone-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const root = new Context()
  let client
  t.after(async () => {
    try {
      await client?.close()
      await root.fiber.dispose()
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const file = join(home, 'bot-board', 'board.json')
  const fake = fakeContext()
  for (const name of ['tools', 'systemPrompt', 'llm']) root.provide(name, fake[name])
  for (const name of ['sessions', 'sessionTitle', 'sessionController', 'workspaceRegistry']) root.provide(name, {})
  const routes = new Map()
  root.provide('connection', { fetch: { register: route => {
    if (route.methods.includes('POST')) routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  await root.plugin(hostPlugin, { home, github: false })
  const post = async (path, endpoint, payload) => {
    const response = await routes.get(path).fetch(new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const local = (endpoint, payload) => post('/api/bot', endpoint, payload)
  let card
  if (mountBoard) {
    if (fixture !== undefined) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(fixture))
    }
    await root.plugin(boardPlugin, { file, watchMs: -1, adoptMs: -1, waitPollMs: -1, teardownPollMs: -1, mergePollMs: -1 })
    if (fixture === undefined) {
      const created = await post(ROUTE, 'add', { title: TITLE })
      assert.equal(created.ok, true)
      ;[card] = Object.values(created.value.cards)
    }
  }

  assert.equal((await local('phone-set', { server: server.url, on: true })).ok, true)
  let phone
  for (let tries = 0; tries < 200; tries += 1) {
    phone = (await local('state', {})).value.phone
    if (phone.status === 'online') break
    await delay(25)
  }
  assert.equal(phone.status, 'online')
  const paired = await local('phone-pair', {})
  assert.equal(paired.ok, true)
  const offer = parsePairingUri(paired.value.pairing.uri)
  const keys = generateKeyPair()
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const peer = { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }
  const relay = new RelayTransport(offer.server, { deviceId: self.deviceId, identityKey: self.publicKey, accessToken: randomToken(), targetDeviceId: peer.deviceId })
  const secure = new SecureTransport(relay, self, peer, { hello: { pairingCode: offer.code, name: 'Pixel' }, handshakeTimeoutMs: 2_000 })
  client = new RpcClient(secure, 5_000)
  await client.connect()
  const board = (endpoint, payload) => client.rpc('bot', { api: API_VERSION, endpoint: 'board', payload: { endpoint, payload } })
  const stored = () => JSON.parse(readFileSync(file, 'utf8')).cards[card.id]
  return { board, card, stored, file, local, webBoard: (endpoint, payload) => post(ROUTE, endpoint, payload) }
}
