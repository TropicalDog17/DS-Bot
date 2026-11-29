// Telegram Bot API adapter: getUpdates long polling in, sendMessage out. Parts of the
// protocol mapping follow dsh-im (MIT, © 2026 xmanrui — see NOTICE).
import { chunkTelegram } from '../format.ts'
import { splitTopicKey, topicKey } from '../topics.ts'
import { retryDelay, retryWait } from './retry.ts'

const CLOUD_API = 'https://api.telegram.org'
const TEXT_LIMIT = 4096
const POLL_TIMEOUT = 50
// Cloud Bot API `getFile` rejects files larger than 20 MiB.
const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024
// Upload limits: the cloud Bot API takes 50 MB, a local Bot API server 2000 MB.
const CLOUD_UPLOAD_BYTES = 50 * 1024 * 1024
const LOCAL_UPLOAD_BYTES = 2000 * 1024 * 1024
const UPLOAD_TIMEOUT = 120_000
const UPDATES = ['message', 'callback_query']
const TOPIC_NAME_MAX = 128
const ignoreUnchanged = (error) => {
  if (!/TOPIC_NOT_MODIFIED/i.test(String(error?.message ?? ''))) throw error
}

const reason = (error) => {
  const text = [error, error?.cause].map(part => String(part?.message ?? part ?? '')).filter(Boolean).join(': ')
  return text.slice(0, 300) || 'error'
}

// In a forum supergroup a message in a topic other than General carries the topic's
// thread id; every other message of the chat goes to General.
const chatKeyOf = (message) => {
  const chat = message?.chat ?? {}
  const thread = chat.is_forum === true && message.is_topic_message === true ? message.message_thread_id : undefined
  return typeof thread === 'number' ? topicKey(String(chat.id), thread) : String(chat.id)
}
const chatOf = (message, from) => {
  const chat = message?.chat ?? {}
  return {
    key: chatKeyOf(message),
    kind: chat.type === 'private' ? 'direct' : 'group',
    title: chat.title ?? nameOf(from),
    ...(chat.is_forum === true ? { forum: true } : {}),
  }
}
// Telegram marks every message in a topic as a reply to the topic's first service message.
const realReply = message => (message?.reply_to_message?.forum_topic_created === undefined ? message?.reply_to_message : undefined)
const targetOf = (chat) => {
  const { base, thread } = splitTopicKey(chat.key)
  return { chat_id: base, ...(thread === undefined ? {} : { message_thread_id: thread }) }
}
const topicGone = error => /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(String(error?.message ?? ''))

const nameOf = (from) => {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim()
  return from?.username ? `@${from.username}` : (name || String(from?.id ?? ''))
}

export default {
  id: 'telegram',

  async check(fields, env) {
    const token = String(fields.token ?? '').trim()
    if (token === '') throw new Error('Paste the bot token first')
    const me = await callApi(env, token, 'getMe', {})
    if (typeof me?.id !== 'number' || typeof me.username !== 'string') throw new Error('Telegram did not say who this token belongs to')
    return { account: { id: String(me.id), name: `@${me.username}` } }
  },

  connect(fields, env, handlers) {
    const token = String(fields.token ?? '').trim()
    const api = apiBase(env)
    const isCloudApi = api === CLOUD_API
    const base = `${api}/bot${token}`
    const fileBase = `${api}/file/bot${token}`
    let stopped = false
    // Every call in flight keeps its own controller, so stop() ends them all —
    // a long poll must not outlive the adapter by ~65 s and collide with the
    // restarted one (Telegram answers 409).
    const inFlight = new Set<AbortController>()
    let selfName = ''

    const call = async (method, params, { download = false, timeout = 30_000 } = {}) => {
      const abort = new AbortController()
      inFlight.add(abort)
      if (stopped) abort.abort(stoppedError())
      const timer = setTimeout(() => abort.abort(new Error('timeout')), timeout)
      try {
        // fetch sets the multipart boundary itself for a FormData body.
        const payload = params instanceof FormData ? { body: params } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) }
        const response = await env.fetch(download ? `${fileBase}/${method}` : `${base}/${method}`, download ? { signal: abort.signal } : {
          method: 'POST',
          ...payload,
          signal: abort.signal,
        })
        if (download) {
          if (!response.ok) throw Object.assign(new Error(`Telegram answered ${response.status}`), { status: response.status, permanent: response.status >= 400 && response.status < 500 })
          return new Uint8Array(await response.arrayBuffer())
        }
        const body = await response.json().catch(() => ({}))
        if (!body.ok) {
          const error: any = new Error(String(body.description ?? `Telegram answered ${response.status}`))
          error.status = body.error_code ?? response.status
          if (body.parameters?.retry_after !== undefined) error.retryAfter = Number(body.parameters.retry_after)
          error.permanent = error.status >= 400 && error.status < 500 && error.status !== 429
          throw error
        }
        return body.result
      } catch (error) {
        if (stopped) throw stoppedError()
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
          const timeout: any = new Error('Telegram did not answer in time')
          timeout.unknown = true
          throw timeout
        }
        throw error
      } finally {
        clearTimeout(timer)
        inFlight.delete(abort)
      }
    }
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })

    const getMe = async () => {
      const me = await call('getMe', {})
      selfName = me.username ? `@${me.username}` : ''
      return me
    }

    const strip = (text) => {
      if (selfName === '') return text
      return text.replaceAll(selfName, ' ').replace(/\s+/g, ' ').trim()
    }

    const fetchMedia = async (item, kind) => {
      const label = item.file_name ? `${kind} "${item.file_name}"` : kind
      const sizeNote = typeof item.file_size === 'number' && item.file_size > 0
        ? ` (${(item.file_size / (1024 * 1024)).toFixed(1)} MB)`
        : ''
      if (isCloudApi && typeof item.file_size === 'number' && item.file_size > TELEGRAM_MAX_FILE_BYTES) {
        env.log?.warn?.('ds-bot im: telegram %s not fetched: file is too big (%s bytes)', kind, item.file_size)
        return { note: `[Telegram ${label}${sizeNote} could not be downloaded: exceeds Telegram Bot API 20 MB download limit. Tell the user.]` }
      }
      try {
        const file = await call('getFile', { file_id: item.file_id })
        if (!file?.file_path) throw new Error('Telegram did not return a file path')
        const data = await call(file.file_path, {}, { download: true, timeout: 60_000 })
        return { file, data }
      } catch (error) {
        if (error?.stopped || stopped) throw error
        const why = reason(error)
        env.log?.warn?.('ds-bot im: telegram %s not fetched: %s', kind, why)
        const detail = /file is too big/i.test(why)
          ? 'exceeds Telegram Bot API 20 MB download limit'
          : why
        return { note: `[Telegram ${label}${sizeNote} could not be downloaded: ${detail}. Tell the user.]` }
      }
    }

    const fileBlocks = async (message) => {
      const images = []
      const files = []
      const notes = []
      const photo = Array.isArray(message.photo) && message.photo.length > 0 ? message.photo.reduce((a, b) => ((b.file_size ?? 0) > (a.file_size ?? 0) ? b : a)) : undefined
      if (photo?.file_id !== undefined) {
        const got = await fetchMedia(photo, 'photo')
        if (got.data !== undefined) images.push({ mediaType: 'image/jpeg', data: Buffer.from(got.data).toString('base64') })
        else if (got.note !== undefined) notes.push(got.note)
      }
      // Check animation before document: Telegram also sets document on animations for compatibility.
      const media = [
        ['video', message.video],
        ['animation', message.animation],
        ['video_note', message.video_note],
        ['document', message.document],
        ['voice', message.voice],
        ['audio', message.audio],
      ].find(([, item]) => item?.file_id !== undefined)
      if (media !== undefined) {
        const [kind, item] = media
        const got = await fetchMedia(item, kind)
        if (got.data !== undefined) {
          files.push({ name: item.file_name ?? got.file.file_path?.split('/').pop() ?? kind, data: got.data })
        } else if (got.note !== undefined) {
          notes.push(got.note)
        }
      }
      return { images, files, notes }
    }

    const onUpdate = async (update) => {
      if (update.message !== undefined) {
        const message = update.message
        const from = message.from ?? {}
        const chat = chatOf(message, from)
        const kind = chat.kind
        const raw = String(message.text ?? message.caption ?? '')
        const replied = realReply(message)
        const mentioned = kind === 'group' && (
          (selfName !== '' && raw.includes(selfName))
          || (message.entities ?? []).some(entity => entity.type === 'mention' && raw.slice(entity.offset, entity.offset + entity.length) === selfName)
          || replied?.from?.is_bot === true && selfName !== '' && replied?.from?.username === selfName.slice(1)
          || /^\/\w+@/.test(raw) && raw.toLowerCase().includes(selfName.toLowerCase())
        )
        const { images, files, notes } = await fileBlocks(message)
        const body = kind === 'group' ? strip(raw) : raw
        await handlers.onMessage({
          chat,
          sender: { id: String(from.id ?? ''), name: nameOf(from) },
          text: [body, ...notes].filter(Boolean).join('\n'),
          images,
          files,
          mentioned,
          messageId: message.message_id,
          ...(replied?.message_id === undefined ? {} : { replyTo: replied.message_id }),
        })
        return
      }
      if (update.callback_query !== undefined) {
        const query = update.callback_query
        const message = query.message ?? {}
        const from = query.from ?? {}
        await call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {})
        await handlers.onAction({
          chat: chatOf(message, from),
          sender: { id: String(from.id ?? ''), name: nameOf(from) },
          data: String(query.data ?? ''),
          messageId: message.message_id,
        })
      }
    }

    let attempt = 0
    let ready = false
    const poll = async () => {
      while (!stopped) {
        try {
          if (!ready) {
            const me = await getMe()
            ready = true
            attempt = 0
            handlers.onStatus({ state: 'ready', account: { id: String(me.id), name: selfName || String(me.id) } })
          }
          const updates = await call('getUpdates', { offset: env.runtime.get().offset ?? 0, timeout: POLL_TIMEOUT, allowed_updates: UPDATES }, { timeout: (POLL_TIMEOUT + 15) * 1000 })
          for (const update of Array.isArray(updates) ? updates : []) {
            if (typeof update.update_id === 'number') env.runtime.set({ offset: update.update_id + 1 })
            await onUpdate(update).catch(error => env.log?.warn?.('ds-bot im: telegram update failed: %s', reason(error)))
          }
          attempt = 0
          handlers.onStatus({ state: 'ready' })
        } catch (error) {
          if (error.stopped || stopped) return
          if (error.status === 409) {
            handlers.onStatus({ state: 'error', error: 'A webhook or another program uses this bot' })
            return
          }
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: reason(error) })
            return
          }
          handlers.onStatus({ state: 'retrying', error: reason(error) })
          const wait = error.retryAfter !== undefined ? Math.max(0, Number(error.retryAfter)) * 1000 : retryDelay(attempt)
          attempt += 1
          await retryWait(wait)
        }
      }
    }
    void poll()

    // A topic deleted in Telegram takes the message to General instead, and DS Bot
    // forgets the topic so the next message makes a new one.
    const toChat = async (chat, method, params) => {
      const target = targetOf(chat)
      try {
        return await call(method, { ...target, ...params })
      } catch (error) {
        if (target.message_thread_id === undefined || !topicGone(error)) throw error
        handlers.onTopicGone?.(chat.key)
        return await call(method, { chat_id: target.chat_id, ...params })
      }
    }

    const send = async (chat, { text, buttons }) => {
      const chunks = chunkTelegram(text, TEXT_LIMIT)
      let messageId
      for (const [index, chunk] of chunks.entries()) {
        const markup = index === chunks.length - 1 && buttons?.length > 0
          ? { reply_markup: { inline_keyboard: buttons.map(button => [{ text: button.label, callback_data: button.data }]) } }
          : {}
        const sendOne = async (body) => {
          try {
            return await toChat(chat, 'sendMessage', { text: body, parse_mode: 'HTML', ...markup })
          } catch (error) {
            // Telegram rejects entities it cannot parse; the same text goes plain.
            if (body !== chunk.text && /can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
              return await toChat(chat, 'sendMessage', { text: chunk.text, ...markup })
            }
            throw error
          }
        }
        const sent = await sendOne(chunk.html)
        messageId = sent?.message_id ?? messageId
      }
      return { messageId }
    }

    const sendFile = async (chat, { name, data, caption }) => {
      const upload = (target) => {
        const form = new FormData()
        form.append('chat_id', target.chat_id)
        if (target.message_thread_id !== undefined) form.append('message_thread_id', String(target.message_thread_id))
        form.append('document', new Blob([data]), name)
        if (caption) form.append('caption', caption)
        return call('sendDocument', form, { timeout: UPLOAD_TIMEOUT })
      }
      const target = targetOf(chat)
      let sent
      try {
        sent = await upload(target)
      } catch (error) {
        if (target.message_thread_id === undefined || !topicGone(error)) throw error
        handlers.onTopicGone?.(chat.key)
        sent = await upload({ chat_id: target.chat_id })
      }
      return { messageId: sent?.message_id }
    }

    return {
      send,
      sendFile,
      fileLimit: isCloudApi ? CLOUD_UPLOAD_BYTES : LOCAL_UPLOAD_BYTES,
      edit: async (chat, messageId, { text, buttons }) => {
        const markup = { reply_markup: { inline_keyboard: (buttons ?? []).map(button => [{ text: button.label, callback_data: button.data }]) } }
        try {
          await call('editMessageText', { chat_id: targetOf(chat).chat_id, message_id: messageId, text: chunkTelegram(text, TEXT_LIMIT)[0]?.html ?? '', parse_mode: 'HTML', ...markup })
        } catch (error) {
          if (/can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
            await call('editMessageText', { chat_id: targetOf(chat).chat_id, message_id: messageId, text: chunkTelegram(text, TEXT_LIMIT)[0]?.text ?? '', ...markup })
            return
          }
          throw error
        }
      },
      typing: chat => call('sendChatAction', { ...targetOf(chat), action: 'typing' }).catch(() => {}),
      // Forum topics, for a supergroup with Topics on; the bot must be an admin that may manage topics.
      topics: {
        create: async (base, name) => {
          const topic = await call('createForumTopic', { chat_id: base, name: String(name).slice(0, TOPIC_NAME_MAX) || 'DS Bot' })
          if (typeof topic?.message_thread_id !== 'number') throw new Error('Telegram did not return the new topic')
          return topic.message_thread_id
        },
        close: (base, thread) => call('closeForumTopic', { chat_id: base, message_thread_id: thread }).catch(ignoreUnchanged),
        reopen: (base, thread) => call('reopenForumTopic', { chat_id: base, message_thread_id: thread }).catch(ignoreUnchanged),
      },
      stop: () => {
        stopped = true
        for (const abort of inFlight) abort.abort(stoppedError())
      },
    }
  },
}

const apiBase = env => String(env.config?.api ?? 'https://api.telegram.org').replace(/\/+$/, '')

async function callApi(env, token, method, params) {
  const response = await env.fetch(`${apiBase(env)}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const body = await response.json().catch(() => ({}))
  if (!body.ok) throw new Error(String(body.description ?? `Telegram answered ${response.status}`))
  return body.result
}
