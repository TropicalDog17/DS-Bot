import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HISTORY_TIMEOUT_MS, SOURCE_KIND } from './constants.ts'
import { within } from './folders.ts'
import { PREVIEW_EDGE, previewImage } from './preview.ts'
import { relayRange } from '../shared/group-replies.ts'
import { textOf } from './text.ts'
import { hourKeys } from './usage.ts'

const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

export const API_VERSION = 2
export const API_MIN = API_VERSION
export const CAPABILITIES = [
  'state',
  'state-avatar-refs',
  'avatar',
  'chat',
  'room-chat',
  'send',
  'send-images',
  'feed',
  'feed-room',
  'notices',
  'questions',
  'views',
  'approvals',
  'stop-member-work',
  'memory',
  'memory-edit',
  'usage-summary',
  'stop-chat',
  'row-meta',
  'chat-steps',
  'link-feed',
  'images',
  'image-preview',
  'file-download',
  'markdown-image',
  'file-download-chunks',
  'write-state',
]
export const NOTICE_KINDS = ['message', 'group', 'done', 'question', 'view', 'approval', 'board', 'secret']

const NOTICES_KEPT = 200
const PREVIEWS_KEPT = 200
const NOTICE_TEXT_MAX = 300
const ROOM_PAGE = 60
const ROOM_SIGNAL_MS = 150
const LIVE_SIGNAL_MS = 50
const ROUND_EVENTS = new Set(['done', 'stopped', 'working', 'approval', 'failed', 'missed', 'lookup', 'resumed', 'cut'])
const POST_HEADER = /^\[Group post from [^\r\n]*\]\r?\n/

const flat = text => String(text ?? '').replace(/\s+/g, ' ').trim()
const noticeText = (text) => {
  const line = flat(text)
  return line.length > NOTICE_TEXT_MAX ? `${line.slice(0, NOTICE_TEXT_MAX)}…` : line
}
// DSH names an image's type `mediaType`; older records said `mime`.
const mediaOf = attachment => attachment?.mediaType ?? attachment?.mime ?? attachment?.mimeType
export const avatarRef = image => createHash('sha256').update(image).digest('hex').slice(0, 16)

function reminderText(text) {
  const one = /^reminder_prompt_json: (.*)$/m.exec(text)
  const batch = /^reminders_json: (.*)$/m.exec(text)
  try {
    const prompts = [...(one ? [JSON.parse(one[1])] : []), ...(batch ? JSON.parse(batch[1]).map(entry => entry?.reminder_prompt) : [])]
    return prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '').join(' · ')
  } catch {
    return ''
  }
}

function replyItem(reply, id, extra = {}) {
  const who = { ...(reply.botId ? { botId: reply.botId } : {}), ...(reply.name ? { name: reply.name } : {}), ...(reply.color ? { color: reply.color } : {}) }
  const time = Number.isFinite(reply.time) ? reply.time : null
  if (Number.isInteger(reply.seq) && reply.kind === undefined) extra = { roomRoot: reply.seq, ...extra }
  if (reply.kind === 'user') return { id, kind: 'user', text: String(reply.text ?? ''), time, ...extra }
  if (reply.kind === undefined) return { id, kind: 'bot', ...who, text: String(reply.text ?? ''), time, ...(Number.isFinite(reply.duration) ? { duration: reply.duration } : {}), ...extra }
  if (!ROUND_EVENTS.has(reply.kind)) return undefined
  return {
    id, kind: 'event', event: reply.kind, ...who,
    ...(typeof reply.text === 'string' && reply.text !== '' ? { text: reply.text } : {}),
    ...(reply.code ? { code: reply.code } : {}),
    time, ...extra,
  }
}

export function roomItems(events, rowsOf: (range: any) => any[] = () => [], rootOf: (event: any, text: string) => number | undefined = () => undefined) {
  const items = []
  const relays = new Map()
  for (const event of events) {
    const seq = event.seq
    if (event.type === 'user/message') {
      const source = event.data?.source
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      if (source?.kind === 'user') {
        const imageBlocks = content.filter(block => block?.type === 'image' && block.attachment !== undefined)
        const imageRefs = imageBlocks.map(block => ({ attachmentId: block.attachment.attachmentId, mime: mediaOf(block.attachment), name: block.attachment.name }))
        const text = textOf(content)
        const roomRoot = rootOf(event, text)
        items.push({ id: `${seq}`, kind: 'user', text, ...(roomRoot === undefined ? {} : { roomRoot }), ...(imageBlocks.length > 0 ? { images: imageBlocks.length, imageRefs } : {}), time: event.time ?? null })
      } else if (source?.kind === 'schedule') {
        items.push({ id: `${seq}`, kind: 'event', event: 'schedule', text: reminderText(textOf(content)), time: event.time ?? null })
      } else if (source?.kind === SOURCE_KIND && source.role === 'post') {
        if (source.logged !== undefined || source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true) continue
        const file = source.length === undefined ? undefined : content.find(block => block?.type === 'file')?.attachment
        const text = textOf(content).replace(POST_HEADER, '')
        const roomRoot = rootOf(event, text)
        items.push({
          id: `${seq}`, kind: 'bot', botId: source.senderSessionId ?? null, name: source.senderName ?? null,
          text, time: event.time ?? null, ...(roomRoot === undefined ? {} : { roomRoot }),
          ...(file ? { whole: { length: source.length, file } } : {}),
        })
      }
      continue
    }
    if (event.type === 'tool/call' && event.data?.name === 'group_relay') {
      relays.set(event.data.callId, items.length)
      continue
    }
    if (event.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    const text = textOf(event.data?.message?.content)
    const range = relayRange(text)
    let replies
    if (range !== undefined) replies = rowsOf(range)
    else {
      try { replies = JSON.parse(text)?.replies } catch { continue }
    }
    if (!Array.isArray(replies)) continue
    relays.delete(callId)
    replies.forEach((reply, index) => {
      const item = replyItem(reply ?? {}, `${callId ?? seq}:${index}`)
      if (item !== undefined) items.push(item)
    })
  }
  return { items, open: [...relays.entries()].map(([callId, at]) => ({ callId, at })) }
}

const totals = rows => rows.reduce((sum, row) => ({
  input: sum.input + row[4], cacheRead: sum.cacheRead + row[5], cacheWrite: sum.cacheWrite + row[6], output: sum.output + row[7], calls: sum.calls + row[8],
}), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 })

export function install(rt) {
  const { ctx, state } = rt
  const boot = randomUUID()
  let seq = 0
  const kept = []

  function addNotice(entry) {
    if (!NOTICE_KINDS.includes(entry.kind)) return undefined
    seq += 1
    const notice = { seq, time: Date.now(), ...entry, text: noticeText(entry.text) }
    kept.push(notice)
    if (kept.length > NOTICES_KEPT) kept.splice(0, kept.length - NOTICES_KEPT)
    rt.publishFeed?.('notice', notice)
    return notice
  }

  const botNotice = (botId, entry) => {
    const bot = rt.botOf(botId)
    return bot === undefined ? undefined : addNotice({ botId, name: bot.name, ...entry })
  }

  const roomTimers = new Map()
  const roomChanged = (roomId) => {
    if (roomTimers.has(roomId)) return
    const timer = setTimeout(() => {
      roomTimers.delete(roomId)
      rt.publishFeed?.('room', { roomId })
    }, ROOM_SIGNAL_MS)
    // Not unref'd: the signal is due shortly and dispose clears it; an unref'd timer left
    // a client waiting on it with nothing else to keep the loop alive (Node 22).
    roomTimers.set(roomId, timer)
  }

  let liveTimer
  const liveChanged = () => {
    if (liveTimer !== undefined) return
    liveTimer = setTimeout(() => {
      liveTimer = undefined
      rt.publishFeed?.('live', {})
    }, LIVE_SIGNAL_MS)
  }

  const offHolds = rt.browserChannel?.subscribeHolds?.(() => liveChanged())

  ctx.effect(() => () => {
    for (const timer of roomTimers.values()) clearTimeout(timer)
    roomTimers.clear()
    clearTimeout(liveTimer)
    liveTimer = undefined

    offHolds?.()
  }, 'ds-bot: mobile room signals')

  ctx.effect(() => rt.feedTap((event, data) => {
    if (event === 'card.open' && data.push?.includes('phone')) {
      const { kind, key, id, sessionId, roomId, botId, card, threadId } = data
      botNotice(botId, { kind, key, cardId: card.cardId ?? id, sessionId, roomId, rootSeq: threadId, title: rt.roomOf(roomId)?.name, text: card.question ?? card.title ?? card.tool ?? card.text })
    }
    if (event === 'reply' && data.push.includes('phone')) {
      botNotice(data.botId, { kind: 'message', sessionId: data.sessionId, text: data.text })
    }
    if (event === 'turn.state' && data.roomId !== undefined) roomChanged(data.roomId)
    if (event === 'room.line' || event === 'thread.line') {
      roomChanged(data.roomId)
      const { line, roomId, threadId } = data
      if (line.botId === undefined || !data.push.includes('phone')) return
      const title = rt.roomOf(roomId)?.name
      if (line.kind === undefined) botNotice(line.botId, { kind: 'group', roomId, title, text: line.text, rootSeq: threadId })
      else if (line.kind === 'done') botNotice(line.botId, { kind: 'done', roomId, title, text: '' })
    }
  }), 'ds-bot: mobile surface events')
  rt.apiVersion = API_VERSION
  rt.noticeCursor = () => ({ boot, seq })

  function hello(body) {
    const offered = Array.isArray(body.api) ? body.api.filter(Number.isInteger) : []
    const common = offered.filter(version => version >= API_MIN && version <= API_VERSION)
    const rpc = rt.remoteRpc?.()
    return {
      api: common.length > 0 ? Math.max(...common) : null,
      apiMin: API_MIN,
      apiMax: API_VERSION,
      plugin: { name: PKG.name, version: PKG.version },
      capabilities: rpc ? [...CAPABILITIES, 'rpc'] : CAPABILITIES,
      boot,
      seq,
      revision: state.revision,
      readOnly: rt.readOnly() ?? null,
      memory: rt.memoryEnabled !== false,
      feed: 'api/bot/feed',
      ...(rpc ? { rpc } : {}),
    }
  }

  function notices(body) {
    const fresh = body.boot !== boot
    const since = fresh ? 0 : Number.isInteger(body.since) ? body.since : 0
    const oldest = kept[0]?.seq ?? seq + 1
    const gap = !fresh && since < oldest - 1
    const open = new Set(rt.openCards().map(entry => entry.key))
    return { boot, seq, reset: fresh || gap, notices: kept.filter(notice => notice.seq > since && (notice.key === undefined || open.has(notice.key))) }
  }

  rt.slimAvatars = value => (Array.isArray(value?.bots)
    ? { ...value, bots: value.bots.map(bot => (typeof bot.avatar?.image === 'string' ? { ...bot, avatar: { ...bot.avatar, image: undefined, imageRef: avatarRef(bot.avatar.image) } } : bot)) }
    : value)

  function avatar(body) {
    const bot = rt.botOf(String(body.botId ?? ''))
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const image = bot.avatar?.image
    return typeof image === 'string' ? { botId: bot.id, ref: avatarRef(image), image } : { botId: bot.id, ref: null, image: null }
  }

  async function roomChat(body) {
    const room = rt.roomOf(String(body.roomId ?? ''))
    if (room === undefined) throw Object.assign(new Error('Unknown group chat'), { code: 'bot/not-found' })
    const cursor = body.cursor ?? undefined
    const parts = rt.partsOf(undefined, room.id)
    const index = Number.isInteger(cursor?.part) ? cursor.part : parts.length - 1
    if (index < 0 || index >= parts.length) return { roomId: room.id, items: [], cursor: null, running: false, speaking: null }
    const part = parts[index]
    const agent = await rt.resolveAgent(part.sessionId).catch((error) => {
      if (index === parts.length - 1) throw error
      return undefined
    })
    const page = await ctx.sessionController.page({
      address: { kind: 'session', sessionId: part.sessionId },
      ...(agent ? { throughSeq: Number(agent.session.seq) - 1 } : {}),
      ...(Number.isInteger(cursor?.beforeSeq) ? { beforeSeq: cursor.beforeSeq } : {}),
      maxMessages: ROOM_PAGE,
    }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
    const events = page.records.map(record => record.event)
    const roots = rt.roomRoots(room.id)
    const rootOf = (event, text) => {
      const source = event.data?.source
      const byRequest = typeof source?.rpcId === 'string' ? roots.find(line => line.request === source.rpcId) : undefined
      if (byRequest !== undefined) return byRequest.seq
      const from = source?.kind === 'user' ? undefined : source?.senderSessionId
      return roots.findLast(line => line.session === true && line.botId === from && line.text === text
        && Math.abs(line.time - (event.time ?? 0)) < 10_000)?.seq
    }
    const { items, open } = roomItems(events, range => rt.groupRows?.(room.id, range.from, range.to, range.anchor) ?? [], rootOf)
    for (const item of items) {
      if (item.sessionId === undefined && (item.kind === 'bot' || item.kind === 'post')) item.sessionId = part.sessionId
    }
    if (body.steps === true) await rt.applySteps?.(items, events, part.sessionId, { atTip: !Number.isInteger(cursor?.beforeSeq) && index === parts.length - 1 })
    const running = [...rt.roomProgress.entries()].filter(([, round]) => round.roomId === room.id && round.threadId === undefined)
    if (cursor === undefined) {
      for (const { callId, at } of open.reverse()) {
        const round = rt.roomProgress.get(callId)
        if (round === undefined) continue
        const said = Number.isInteger(round.from) ? rt.groupRows?.(room.id, round.from) ?? [] : round.replies ?? []
        const live = said.map((reply, index) => replyItem(reply, `${callId}:${index}`, { live: true })).filter(Boolean)
        items.splice(at, 0, ...live)
      }
    }
    const more = page.hasMore && events.length > 0
    return {
      roomId: room.id,
      items,
      cursor: more ? { part: index, beforeSeq: events[0].seq } : index > 0 ? { part: index - 1 } : null,
      running: running.length > 0,
      speaking: running.map(([, round]) => round.slots?.find(slot => slot.status === 'speaking')?.id ?? round.speaking).find(Boolean) ?? null,
    }
  }

  function memoryTarget(body) {
    return body.roomId !== undefined && body.roomId !== null ? { roomId: String(body.roomId) } : { botId: String(body.botId ?? '') }
  }

  async function usageSummary(body) {
    const bot = rt.botOf(String(body.botId ?? ''))
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const timeZone = typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined
    const view = await rt.usageView({ timeZone })
    const owner = view.owners.findIndex(entry => entry.kind === 'bot' && entry.id === bot.id)
    const rows = owner < 0 ? [] : view.rows.filter(row => row[1] === owner)
    const hourOf = hourKeys(timeZone)
    const since = hours => hourOf(Date.now() - (hours - 1) * 3_600_000)
    const within = hours => rows.filter(row => row[0] >= since(hours))
    const month = within(24 * 30)
    const models = view.models.map((model, index) => ({ key: model.key, name: model.name, ...totals(month.filter(row => row[2] === index)) }))
      .filter(model => model.calls > 0 || model.input > 0 || model.output > 0)
    return { botId: bot.id, day: totals(within(24)), week: totals(within(24 * 7)), month: totals(month), models, scanning: view.scanning }
  }

  const previews = new Map()
  const keep = (key, small) => {
    previews.delete(key)
    previews.set(key, small)
    while (previews.size > PREVIEWS_KEPT) previews.delete(previews.keys().next().value)
  }
  const shown = (key) => {
    const small = previews.get(key)
    keep(key, small)
    return { mime: 'image/jpeg', data: small.toString('base64'), preview: true }
  }

  async function image(body) {
    const sessionId = String(body.sessionId ?? '')
    const room = rt.roomOf(sessionId) ?? rt.roomOf(rt.pastOwners.get(sessionId)?.roomId)
    const botId = room === undefined ? rt.chatOwners.get(sessionId) ?? rt.pastOwners.get(sessionId)?.botId : undefined
    if (botId === undefined && room === undefined) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) throw Object.assign(new Error('Attachments unavailable'), { code: 'bot/refused' })
    const sessions = [...new Set([
      ...(room !== undefined ? [rt.sessionOfRoom(room)] : []),
      sessionId,
      ...rt.partsOf(botId, room?.id).map(part => part.sessionId).reverse(),
    ])]
    for (const targetId of sessions) {
      let beforeSeq
      for (;;) {
        const page = await ctx.sessionController.page({
          address: { kind: 'session', sessionId: targetId },
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          maxMessages: 500,
        }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
        for (const record of page.records) {
          const content = Array.isArray(record.event?.data?.content) ? record.event.data.content : []
          for (const block of content) {
            if (block?.type === 'image' && String(block.attachment?.attachmentId) === String(body.attachmentId)) {
              const key = String(block.attachment.attachmentId)
              if (body.preview === true && previews.get(key)) return shown(key)
              // An image block's ref names no file: DSH reads it as an image, not a file.
              const bytes = Buffer.from((await attachments.readImage(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))).data)
              const mime = mediaOf(block.attachment) ?? 'image/png'
              const { width, height } = block.attachment
              if (body.preview === true && !(Math.max(width, height) <= PREVIEW_EDGE)) {
                const small = await previewImage(bytes, mime).catch(() => null)
                keep(key, small)
                if (small !== null) return shown(key)
              }
              return { mime, data: bytes.toString('base64') }
            }
          }
        }
        if (page.hasMore !== true) break
        beforeSeq = page.records[0]?.event?.seq
        if (beforeSeq === undefined) break
      }
    }
    throw Object.assign(new Error('Unknown attachment'), { code: 'bot/not-found' })
  }

  const FILE_DOWNLOAD_MAX = 16 * 1024 * 1024
  const FILE_CHUNK_BYTES = 512 * 1024
  const FILE_MIMES = { pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp3: 'audio/mpeg', mp4: 'video/mp4' }
  const nameOf = value => String(value).split(/[\\/]/).pop() || 'file'
  const mimeOf = value => FILE_MIMES[(nameOf(value).split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream'
  const tooLarge = () => Object.assign(new Error('This file is too large to save here (over 16 MB)'), { code: 'bot/refused' })
  const unavailable = () => Object.assign(new Error('This file is no longer available'), { code: 'bot/not-found' })

  async function fileDownload(body) {
    const chunked = body.offset !== undefined
    const offset = chunked ? body.offset : 0
    if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error('Invalid file offset'), { code: 'bot/invalid' })
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) throw Object.assign(new Error('Attachments unavailable'), { code: 'bot/refused' })
    const attachmentId = typeof body.attachmentId === 'string' ? body.attachmentId : undefined
    const presentedSeq = Number.isInteger(body.seq) ? body.seq : undefined
    const presentedIndex = Number.isInteger(body.index) ? body.index : 0
    if (attachmentId === undefined && presentedSeq === undefined) throw Object.assign(new Error('No file named'), { code: 'bot/invalid' })
    const sessionId = String(body.sessionId ?? '')
    const groupOwner = rt.groupOwners?.get(sessionId)
    const pastOwner = rt.pastOwners.get(sessionId)
    const memberBotId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
    const room = rt.roomOf(sessionId) ?? rt.roomOf(groupOwner?.roomId ?? pastOwner?.roomId)
    const botId = memberBotId ?? (room === undefined
      ? rt.chatOwners.get(sessionId) ?? pastOwner?.botId ?? rt.botOf(sessionId)?.id
      : undefined)
    if (botId === undefined && room === undefined) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const botCardSessions = (id) => {
      const bot = id === undefined ? undefined : rt.botOf(id)
      if (bot === undefined) return []
      return [
        ...(bot.openParts ?? []).flatMap(part => [part.sessionId, ...(part.segments ?? []).map(s => s.sessionId)]),
        ...(bot.closedCards ?? []).flatMap(part => [part.sessionId, ...(part.segments ?? []).map(s => s.sessionId)]),
      ]
    }
    const owned = new Set([
      ...(room !== undefined && memberBotId === undefined ? [rt.sessionOfRoom(room)] : []),
      ...(room !== undefined && memberBotId !== undefined && room.sessions?.[memberBotId] ? [room.sessions[memberBotId]] : []),
      ...(room === undefined && botId !== undefined ? [rt.chatOf(botId), ...botCardSessions(botId)] : []),
      ...rt.partsOf(botId, room?.id).map(part => part.sessionId),
    ].filter(Boolean))
    if (presentedSeq !== undefined && !owned.has(sessionId)) throw unavailable()
    const sessions = presentedSeq !== undefined ? [sessionId] : [...owned].reverse()
    for (const targetId of sessions) {
      let beforeSeq
      for (;;) {
        const page = await ctx.sessionController.page({
          address: { kind: 'session', sessionId: targetId },
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          maxMessages: 500,
        }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
        for (const record of page.records) {
          const event = record.event
          if (presentedSeq !== undefined && event?.type === 'deliverables/presented' && Number(event.seq) === presentedSeq) {
            const file = Array.isArray(event.data?.files) ? event.data.files[presentedIndex] : undefined
            if (typeof file?.path !== 'string') continue
            const realPath = await rt.real?.(file.path)
            if (realPath && await rt.inData?.(realPath)) throw unavailable()
            const info = await stat(realPath ?? file.path).catch(() => undefined)
            if (info?.isFile() !== true) throw unavailable()
            if (chunked) {
              const version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
              if (body.version !== undefined && body.version !== version) throw unavailable()
              if (offset > info.size) throw unavailable()
              const handle = await open(realPath ?? file.path, 'r')
              try {
                const bytes = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, info.size - offset))
                const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
                if (bytesRead !== bytes.length) throw unavailable()
                return { name: file.name || nameOf(file.path), mime: mimeOf(file.path), bytes: bytes.toString('base64'), size: info.size, version, nextOffset: offset + bytesRead, done: offset + bytesRead === info.size }
              } finally { await handle.close() }
            }
            if (info.size > FILE_DOWNLOAD_MAX) throw tooLarge()
            const bytes = await readFile(realPath ?? file.path)
            return { name: typeof file.name === 'string' && file.name !== '' ? file.name : nameOf(file.path), mime: mimeOf(file.path), bytes: bytes.toString('base64'), size: bytes.length }
          }
          if (attachmentId === undefined) continue
          const content = Array.isArray(event?.data?.content) ? event.data.content : []
          for (const block of content) {
            if (block?.type !== 'file' || String(block.attachment?.attachmentId) !== attachmentId) continue
            if (chunked) {
              const chunks = []
              let seen = 0
              let length = 0
              for await (const chunk of attachments.readFileStream(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
                const start = Math.max(0, offset - seen)
                seen += chunk.length
                const data = Buffer.from(chunk).subarray(start, start + FILE_CHUNK_BYTES - length)
                if (data.length > 0) { chunks.push(data); length += data.length }
                if (length === FILE_CHUNK_BYTES) break
              }
              const size = block.attachment.bytes
              if (offset > size || (length === 0 && offset < size)) throw unavailable()
              const nextOffset = offset + length
              return { name: nameOf(block.attachment.name), mime: mediaOf(block.attachment) ?? mimeOf(block.attachment.name), bytes: Buffer.concat(chunks).toString('base64'), size, version: attachmentId, nextOffset, done: nextOffset >= size }
            }
            const chunks = []
            let size = 0
            for await (const chunk of attachments.readFileStream(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
              size += chunk.length
              if (size > FILE_DOWNLOAD_MAX) throw tooLarge()
              chunks.push(Buffer.from(chunk))
            }
            const bytes = Buffer.concat(chunks)
            return { name: nameOf(block.attachment.name ?? 'file'), mime: mediaOf(block.attachment) ?? mimeOf(block.attachment.name ?? ''), bytes: bytes.toString('base64'), size: bytes.length }
          }
        }
        if (page.hasMore !== true) break
        beforeSeq = page.records[0]?.event?.seq
        if (beforeSeq === undefined) break
      }
    }
    throw unavailable()
  }

  const MARKDOWN_IMAGE_MAX = 8 * 1024 * 1024
  const MARKDOWN_IMAGE_MIMES = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'],
    ['.webp', 'image/webp'],
    ['.bmp', 'image/bmp'],
    ['.svg', 'image/svg+xml'],
  ])

  async function markdownImage(body) {
    const sessionId = String(body.sessionId ?? '')
    const raw = typeof body.path === 'string' ? body.path.trim() : ''
    if (raw === '') throw Object.assign(new Error('No image named'), { code: 'bot/invalid' })
    const noHash = raw.split('#')[0].split('?')[0]
    let decoded = noHash
    try { decoded = decodeURIComponent(noHash) } catch { /* keep raw if malformed % */ }
    if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) && !/^[a-z]:[\\/]/i.test(decoded) && !/^file:\/\//i.test(decoded)) {
      throw Object.assign(new Error('Unsupported image scheme'), { code: 'bot/invalid' })
    }
    let cleanPath = decoded
    if (/^file:\/\//i.test(noHash)) {
      try {
        cleanPath = fileURLToPath(noHash)
      } catch {
        throw Object.assign(new Error('Invalid image URL'), { code: 'bot/invalid' })
      }
    }
    const groupOwner = rt.groupOwners?.get(sessionId)
    const pastOwner = rt.pastOwners.get(sessionId)
    const room = rt.roomOf(sessionId) ?? rt.roomOf(groupOwner?.roomId ?? pastOwner?.roomId)
    const botId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
      ?? (room === undefined ? rt.chatOwners.get(sessionId) ?? pastOwner?.botId ?? rt.botOf(sessionId)?.id : undefined)
    if (botId === undefined && room === undefined) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const authorId = room !== undefined && typeof body.botId === 'string' && rt.botOf(body.botId) !== undefined
      && (room.members?.includes(body.botId) || rt.botOf(body.botId)?.private !== true)
      ? body.botId
      : undefined
    const targetSessionId = room !== undefined
      ? (sessionId === room.id && rt.sessionOfRoom(room) !== sessionId && !(room.parts ?? []).some(part => part.sessionId === sessionId)
        ? rt.sessionOfRoom(room) ?? sessionId
        : sessionId)
      : (sessionId === botId && pastOwner === undefined && !rt.chatOwners.has(sessionId)
        ? rt.chatOf(botId) ?? sessionId
        : sessionId)
    const agent = await rt.resolveAgent(targetSessionId).catch(() => undefined)
    const baseDir = rt.sessionFolder?.(agent?.session) ?? rt.workDirOf?.({ botId, roomId: room?.id }) ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
    if (!baseDir) throw Object.assign(new Error('Workspace unavailable'), { code: 'bot/not-found' })
    const realBase = await rt.real(baseDir)
    const candidate = resolve(realBase, cleanPath)
    const realPath = await (rt.realBeyond?.(candidate) ?? rt.real(candidate))
    let allowed = within(realPath, realBase)
    if (!allowed && isAbsolute(cleanPath)) {
      const extraDirs = [
        rt.teamFolder?.(),
        rt.defaultTeamFolder?.(),
        rt.workDirOf?.({ botId, roomId: room?.id }),
        ...(authorId !== undefined ? [rt.workDirOf?.({ botId: authorId, roomId: room?.id }), rt.workDirOf?.({ botId: authorId })] : []),
      ].filter(Boolean)
      for (const dir of extraDirs) {
        if (within(realPath, await rt.real(dir))) { allowed = true; break }
      }
      if (!allowed) {
        const cardParts = (id) => {
          const bot = id === undefined ? undefined : rt.botOf(id)
          if (bot === undefined) return []
          return [
            ...(bot.openParts ?? []).flatMap(part => [part.sessionId, ...(part.segments ?? []).map(s => s.sessionId)]),
            ...(bot.closedCards ?? []).flatMap(part => [part.sessionId, ...(part.segments ?? []).map(s => s.sessionId)]),
          ]
        }
        const partIds = new Set([
          ...rt.partsOf(botId, room?.id).map(part => part.sessionId),
          ...(room === undefined ? cardParts(botId) : []),
          ...(authorId !== undefined ? [
            ...rt.partsOf(authorId, room?.id).map(part => part.sessionId),
            ...rt.partsOf(authorId).map(part => part.sessionId),
            ...cardParts(authorId),
          ] : []),
        ].filter(Boolean))
        for (const partSessionId of partIds) {
          const partAgent = await rt.resolveAgent(partSessionId).catch(() => undefined)
          const partDir = rt.sessionFolder?.(partAgent?.session)
          if (partDir && within(realPath, await rt.real(partDir))) { allowed = true; break }
        }
      }
    }
    if (!allowed || await rt.inData?.(realPath)) {
      throw Object.assign(new Error('Image outside workspace'), { code: 'bot/forbidden' })
    }
    const mime = MARKDOWN_IMAGE_MIMES.get(extname(realPath).toLowerCase())
    if (mime === undefined) throw Object.assign(new Error('Unsupported image format'), { code: 'bot/invalid' })
    const info = await stat(realPath).catch(() => undefined)
    if (info?.isFile() !== true) throw Object.assign(new Error('Image not found'), { code: 'bot/not-found' })
    if (info.size > MARKDOWN_IMAGE_MAX) throw Object.assign(new Error('Image too large'), { code: 'bot/refused' })
    const bytes = await readFile(realPath)
    const rev = `${bytes.length}:${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`
    if (typeof body.knownRev === 'string' && body.knownRev === rev) {
      return { mime, unchanged: true, size: bytes.length, rev }
    }
    return {
      mime,
      bytes: bytes.toString('base64'),
      size: bytes.length,
      rev,
    }
  }

  async function mobileEndpoint(endpoint, body) {
    switch (endpoint) {
      case 'hello': return hello(body)
      case 'notices': return notices(body)
      case 'avatar': return avatar(body)
      case 'room-chat': return roomChat(body)
      case 'image': return image(body)
      case 'file-download': return fileDownload(body)
      case 'markdown-image': return markdownImage(body)
      case 'usage-summary': return usageSummary(body)
      case 'memory-edit': return rt.memoryEdit({ ...memoryTarget(body), scope: body.scope, topic: body.topic, text: body.text, next: body.next })
      case 'memory-add': return rt.memoryAdd({ ...memoryTarget(body), scope: body.scope, topic: body.topic, text: body.text })
      default: throw Object.assign(new Error(`Unknown endpoint ${endpoint}`), { code: 'bot/not-found' })
    }
  }

  Object.assign(rt, { addNotice, mobileEndpoint })
}
