import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { replaceFile } from '../files.ts'
import { viewCardText } from '../parts.ts'
import { questionTitle, questionsOf } from '../question-card.ts'
import { imPlatform, IM_PLATFORMS } from '../../shared/im-platforms.ts'
import { createReplyOrigin } from '../reply-origin.ts'
import { createImOutbox } from './outbox.ts'
import { adapters } from './platforms/index.ts'
import { threadLinks } from './thread-links.ts'
import { splitTopicKey, topicKey } from './topics.ts'

const RECONCILE_MS = 15_000
const RUNTIME_SAVE_MS = 400
const TYPING_MS = 4_000
const NUMBERS = /^\s*\d+(\s+\d+)*\s*$/
const PUSHED_MAX = 200
const CARD_LABEL_MAX = 48

const secretField = key => key.replace(/[A-Z]/g, char => `_${char}`).toUpperCase()

export function install(rt) {
  const { ctx, state } = rt
  const imDir = join(rt.home, 'im')
  const langKey = () => {
    const label = String(rt.uiLanguage?.() ?? '')
    if (label.startsWith('Traditional Chinese')) return 'zh-TW'
    if (label.startsWith('Chinese')) return 'zh'
    if (label.startsWith('Japanese')) return 'ja'
    if (label.startsWith('Korean')) return 'ko'
    if (label.startsWith('Spanish')) return 'es'
    if (label.startsWith('French')) return 'fr'
    if (label.startsWith('German')) return 'de'
    return 'en'
  }
  const text = (key, values: Record<string, any> = {}) => {
    const lang = langKey()
    const table = {
      en: {
        requested: 'A connection request was sent to DS Bot; allow it in Settings → IM on the computer.',
        unbound: 'This IM bot is not bound to a Bot yet; pick one in DS Bot Settings → IM.',
        unboundGroup: 'This group is not bound yet; pick a group or a Bot for it in DS Bot Settings → IM.',
        connected: `Connected — you can talk to ${values.target} now.`,
        connectedForum: `Connected — talk to ${values.target} in this topic. Each board project gets a topic of its own; reply to a card's line there to reach the card.`,
        stopped: 'Stopped.',
        idle: 'Nothing is running.',
        stale: 'This card was already answered.',
        noFile: 'This file cannot be sent here; send it on the computer.',
        noFileOut: `${values.name} could not be sent here; open it on the computer.`,
        greeting: `Hello, I am ${values.name}.`,
        question: `${values.bot} asks: `,
        approval: `${values.bot} asks for approval: `,
        secretAsk: `${values.bot} needs the key ${values.name} — fill it on the computer or the phone app.`,
        viewShow: `${values.bot} shared a card — answer it on the computer or the phone app.`,
        answered: 'answered',
        numbers: 'reply with the number',
        numbersMulti: 'reply with the numbers, separated by spaces',
        allow: 'Allow once',
        reject: 'Reject',
        approve: 'Approve',
        decline: 'Decline',
        approved: 'approved',
        declined: 'declined',
        learningSkillCreate: `${values.bot} proposes a new skill "${values.name}":`,
        learningSkillUpdate: `${values.bot} proposes updating skill "${values.name}":`,
        learningAgents: `${values.bot} proposes updating AGENTS.md (${values.folder}):`,
        learningReviseHint: 'reply to this message to request changes',
        learningRevised: 'Revision requested.',
      },
      zh: {
        requested: '已向 DS Bot 发出连接请求，请在电脑上的 DS Bot 设置 → IM 里允许。',
        unbound: '这个 IM 机器人还没绑定 Bot，请在 DS Bot 设置 → IM 里选一个。',
        unboundGroup: '这个群还没绑定，请在 DS Bot 设置 → IM 里给它选一个群或 Bot。',
        connected: `已连接，现在可以和 ${values.target} 说话了。`,
        stopped: '已停下。',
        idle: '现在没有在做的活。',
        stale: '这张卡已经答过了。',
        noFile: '这个文件发不过去，请在电脑上发。',
        noFileOut: `${values.name} 发不过来，请在电脑上打开。`,
        greeting: `你好，我是 ${values.name}。`,
        question: `${values.bot} 问你：`,
        approval: `${values.bot} 请你审批：`,
        secretAsk: `${values.bot} 要密钥 ${values.name}，请在电脑或手机 App 上填。`,
        viewShow: `${values.bot} 发了一个卡片，请在电脑或手机 App 上回复。`,
        answered: '已答',
        numbers: '回复编号',
        numbersMulti: '回复编号，多选用空格隔开',
        allow: '允许一次',
        reject: '拒绝',
      },
      'zh-TW': {
        requested: '已向 DS Bot 發出連線請求，請在電腦上的 DS Bot 設定 → IM 裡允許。',
        unbound: '這個 IM 機器人還沒綁定 Bot，請在 DS Bot 設定 → IM 裡選一個。',
        unboundGroup: '這個群還沒綁定，請在 DS Bot 設定 → IM 裡給它選一個群或 Bot。',
        connected: `已連線，現在可以和 ${values.target} 說話了。`,
        stopped: '已停下。',
        idle: '現在沒有在做的活。',
        stale: '這張卡已經答過了。',
        noFile: '這個檔案傳不過去，請在電腦上傳。',
        noFileOut: `${values.name} 傳不過來，請在電腦上開啟。`,
        greeting: `你好，我是 ${values.name}。`,
        question: `${values.bot} 問你：`,
        approval: `${values.bot} 請你審批：`,
        secretAsk: `${values.bot} 要金鑰 ${values.name}，請在電腦或手機 App 上填。`,
        viewShow: `${values.bot} 發了一個卡片，請在電腦或手機 App 上回覆。`,
        answered: '已答',
        numbers: '回覆編號',
        numbersMulti: '回覆編號，多選用空格隔開',
        allow: '允許一次',
        reject: '拒絕',
      },
      ja: {
        requested: 'DS Bot に接続リクエストを送信しました。PC の DS Bot 設定 → IM で許可してください。',
        unbound: 'この IM ボットはまだ Bot に紐付けられていません。DS Bot 設定 → IM で選択してください。',
        unboundGroup: 'このグループはまだ紐付けられていません。DS Bot 設定 → IM でグループまたは Bot を選択してください。',
        connected: `接続しました。${values.target} と話せます。`,
        stopped: '停止しました。',
        idle: '実行中のタスクはありません。',
        stale: 'このカードは回答済みです。',
        noFile: 'このファイルはここでは送信できません。PC から送信してください。',
        noFileOut: `${values.name} はここに送信できません。PC で開いてください。`,
        greeting: `こんにちは、${values.name} です。`,
        question: `${values.bot} からの質問：`,
        approval: `${values.bot} からの承認リクエスト：`,
        secretAsk: `${values.bot} がシークレット ${values.name} を必要としています。PC またはスマホアプリで入力してください。`,
        viewShow: `${values.bot} がカードを共有しました。PC またはスマホアプリで回答してください。`,
        answered: '回答済み',
        numbers: '番号を返信',
        numbersMulti: '番号をスペース区切りで返信',
        allow: '1回許可',
        reject: '拒否',
      },
      ko: {
        requested: 'DS Bot에 연결 요청을 보냈습니다. 컴퓨터의 DS Bot 설정 → IM에서 허용해 주세요.',
        unbound: '이 IM 봇은 아직 Bot에 연결되지 않았습니다. DS Bot 설정 → IM에서 선택해 주세요.',
        unboundGroup: '이 그룹은 아직 연결되지 않았습니다. DS Bot 설정 → IM에서 그룹이나 Bot을 선택해 주세요.',
        connected: `연결되었습니다. 이제 ${values.target}와(과) 대화할 수 있습니다.`,
        stopped: '중지되었습니다.',
        idle: '진행 중인 작업이 없습니다.',
        stale: '이미 응답한 카드입니다.',
        noFile: '이 파일은 여기서 보낼 수 없습니다. 컴퓨터에서 보내 주세요.',
        noFileOut: `${values.name} 파일은 여기로 보낼 수 없습니다. 컴퓨터에서 열어 주세요.`,
        greeting: `안녕하세요, ${values.name}입니다.`,
        question: `${values.bot}의 질문: `,
        approval: `${values.bot}의 승인 요청: `,
        secretAsk: `${values.bot}에서 시크릿 ${values.name}이(가) 필요합니다. 컴퓨터나 휴대폰 앱에서 입력해 주세요.`,
        viewShow: `${values.bot}에서 카드를 보냈습니다. 컴퓨터나 휴대폰 앱에서 응답해 주세요.`,
        answered: '응답함',
        numbers: '번호로 답장',
        numbersMulti: '공백으로 구분하여 번호로 답장',
        allow: '한 번 허용',
        reject: '거부',
      },
      es: {
        requested: 'Se envió una solicitud de conexión a DS Bot; permítela en Ajustes → IM en el ordenador.',
        unbound: 'Este bot de IM aún no está vinculado a un Bot; elige uno en Ajustes de DS Bot → IM.',
        unboundGroup: 'Este grupo aún no está vinculado; elige un grupo o un Bot en Ajustes de DS Bot → IM.',
        connected: `Conectado — ya puedes hablar con ${values.target}.`,
        stopped: 'Detenido.',
        idle: 'No hay nada en curso.',
        stale: 'Esta tarjeta ya fue respondida.',
        noFile: 'Este archivo no se puede enviar por aquí; envíalo desde el ordenador.',
        noFileOut: `${values.name} no se puede enviar por aquí; ábrelo en el ordenador.`,
        greeting: `Hola, soy ${values.name}.`,
        question: `${values.bot} pregunta: `,
        approval: `${values.bot} pide aprobación: `,
        secretAsk: `${values.bot} necesita la clave ${values.name} — rellénala en el ordenador o en la app móvil.`,
        viewShow: `${values.bot} compartió una tarjeta — respóndela en el ordenador o en la app móvil.`,
        answered: 'respondido',
        numbers: 'responde con el número',
        numbersMulti: 'responde con los números separados por espacios',
        allow: 'Permitir una vez',
        reject: 'Rechazar',
      },
      fr: {
        requested: 'Une demande de connexion a été envoyée à DS Bot ; autorisez-la dans Paramètres → IM sur l’ordinateur.',
        unbound: 'Ce bot IM n’est pas encore lié à un Bot ; choisissez-en un dans Paramètres DS Bot → IM.',
        unboundGroup: 'Ce groupe n’est pas encore lié ; choisissez un groupe ou un Bot dans Paramètres DS Bot → IM.',
        connected: `Connecté — vous pouvez maintenant parler à ${values.target}.`,
        stopped: 'Arrêté.',
        idle: 'Rien n’est en cours.',
        stale: 'Cette carte a déjà reçu une réponse.',
        noFile: 'Ce fichier ne peut pas être envoyé ici ; envoyez-le depuis l’ordinateur.',
        noFileOut: `${values.name} ne peut pas être envoyé ici ; ouvrez-le sur l’ordinateur.`,
        greeting: `Bonjour, je suis ${values.name}.`,
        question: `${values.bot} demande : `,
        approval: `${values.bot} demande une approbation : `,
        secretAsk: `${values.bot} a besoin de la clé ${values.name} — renseignez-la sur l’ordinateur ou l’application mobile.`,
        viewShow: `${values.bot} a partagé une carte — répondez-y sur l’ordinateur ou l’application mobile.`,
        answered: 'répondu',
        numbers: 'répondez avec le numéro',
        numbersMulti: 'répondez avec les numéros séparés par des espaces',
        allow: 'Autoriser une fois',
        reject: 'Refuser',
      },
      de: {
        requested: 'Eine Verbindungsanfrage wurde an DS Bot gesendet; erlaube sie am Computer unter Einstellungen → IM.',
        unbound: 'Dieser IM-Bot ist noch keinem Bot zugewiesen; wähle einen in den DS Bot-Einstellungen → IM.',
        unboundGroup: 'Diese Gruppe ist noch nicht zugewiesen; wähle eine Gruppe oder einen Bot in den DS Bot-Einstellungen → IM.',
        connected: `Verbunden — du kannst jetzt mit ${values.target} sprechen.`,
        stopped: 'Gestoppt.',
        idle: 'Aktuell läuft nichts.',
        stale: 'Diese Karte wurde bereits beantwortet.',
        noFile: 'Diese Datei kann hier nicht gesendet werden; sende sie am Computer.',
        noFileOut: `${values.name} kann hier nicht gesendet werden; öffne die Datei am Computer.`,
        greeting: `Hallo, ich bin ${values.name}.`,
        question: `${values.bot} fragt: `,
        approval: `${values.bot} bittet um Freigabe: `,
        secretAsk: `${values.bot} benötigt den Schlüssel ${values.name} — gib ihn am Computer oder in der Smartphone-App ein.`,
        viewShow: `${values.bot} hat eine Karte geteilt — beantworte sie am Computer oder in der Smartphone-App.`,
        answered: 'beantwortet',
        numbers: 'mit der Nummer antworten',
        numbersMulti: 'mit durch Leerzeichen getrennten Nummern antworten',
        allow: 'Einmal erlauben',
        reject: 'Ablehnen',
      },
    }
    return table[lang]?.[key] ?? table.en[key] ?? key
  }

  const runtimes = new Map()
  const runtimeOf = async (id) => {
    let held = runtimes.get(id)
    if (held !== undefined) return held
    let data
    try {
      data = JSON.parse(await readFile(join(imDir, `${id}.json`), 'utf8'))
    } catch { data = undefined }
    held = {
      data: {
        runtime: data?.runtime !== null && typeof data?.runtime === 'object' ? data.runtime : {},
        cards: data?.cards !== null && typeof data?.cards === 'object' ? data.cards : {},
        pushed: data?.pushed !== null && typeof data?.pushed === 'object' ? data.pushed : {},
        threadLinks: data?.threadLinks !== null && typeof data?.threadLinks === 'object' ? data.threadLinks : {},
        topics: data?.topics !== null && typeof data?.topics === 'object' ? data.topics : {},
      },
      timer: undefined,
    }
    runtimes.set(id, held)
    return held
  }
  const scheduleWrite = (id) => {
    const held = runtimes.get(id)
    if (held === undefined || held.timer !== undefined) return
    held.timer = setTimeout(() => {
      held.timer = undefined
      void writeRuntime(id).catch(error => rt.warn('ds-bot: im runtime %s not saved: %s', id, error))
    }, RUNTIME_SAVE_MS)
    held.timer.unref?.()
  }
  const writeRuntime = async (id) => {
    const held = runtimes.get(id)
    if (held === undefined || rt.readOnly() !== undefined) return
    await mkdir(imDir, { recursive: true })
    const temp = join(imDir, `${id}.${process.pid}.tmp`)
    try {
      await writeFile(temp, JSON.stringify(held.data), { encoding: 'utf8', mode: 0o600 })
      await chmod(temp, 0o600)
      await replaceFile(temp, join(imDir, `${id}.json`))
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }
  const runtimeEnv = async (id) => {
    const held = await runtimeOf(id)
    return {
      get: () => held.data.runtime,
      set: (patch) => {
        Object.assign(held.data.runtime, patch)
        scheduleWrite(id)
      },
    }
  }
  const cardsOf = async (id) => (await runtimeOf(id)).data
  const markCard = async (id, cardKey, chatKey, messageId, body) => {
    const data = await cardsOf(id)
    const entries = data.cards[cardKey] ?? []
    const held = entries.find(entry => entry.chatKey === chatKey)
    if (held !== undefined) {
      held.messageId = messageId ?? held.messageId
      held.text = body ?? held.text
    } else {
      entries.push({ chatKey, messageId, text: body })
    }
    data.cards[cardKey] = entries
    scheduleWrite(id)
  }
  const unmarkCard = async (id, cardKey, chatKey) => {
    const data = await cardsOf(id)
    const entries = data.cards[cardKey]
    if (entries === undefined) return
    const kept = entries.filter(entry => entry.chatKey !== chatKey)
    if (kept.length === entries.length) return
    if (kept.length === 0) delete data.cards[cardKey]
    else data.cards[cardKey] = kept
    scheduleWrite(id)
  }
  const settleCard = async (id, cardKey, answer) => {
    const data = await cardsOf(id)
    const entries = data.cards[cardKey]
    if (entries === undefined) return
    for (const entry of entries) entry.answer ??= answer
    scheduleWrite(id)
  }

  const connections = (): Record<string, any> => (state.im ??= { connections: {} }).connections
  const adaptersFor = () => Object.keys(adapters)
  const hasSecrets = conn => Object.values(conn.secrets ?? {}).every(name => rt.secretValue(name) !== undefined)
  const fieldsOf = (conn) => {
    const fields = { ...conn.settings }
    for (const [key, name] of Object.entries(conn.secrets ?? {})) fields[key] = rt.secretValue(name)
    return fields
  }
  const reasonOf = (error) => {
    const parts = []
    for (let at = error, depth = 0; at !== undefined && at !== null && depth < 4; at = at.cause, depth += 1) {
      const text = typeof at === 'string' ? at : at?.message
      if (typeof text === 'string' && text.trim() !== '' && !parts.includes(text.trim())) parts.push(text.trim())
    }
    return parts.length === 0 ? 'The connection failed' : parts.join(': ')
  }

  // The reason can quote the request URL, and a platform URL carries the token:
  // keep the secret field values, also as they appear in a URL, out of the text before it
  // reaches the UI or the log.
  const scrub = (text, fields, platform) => {
    let out = text
    for (const field of platform.fields) {
      const value = fields[field.key]
      if (!field.secret || typeof value !== 'string' || value.length < 4) continue
      for (const form of new Set([value, encodeURIComponent(value)])) out = out.split(form).join('***')
    }
    return out
  }
  const checkAccount = async (platform, fields, env) => {
    try {
      return await adapters[platform.id].check(fields, env)
    } catch (error) {
      throw new Error(scrub(rt.redactSecrets(reasonOf(error)), fields, platform))
    }
  }

  const envFor = async (conn, runtime?) => ({
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: rt.config.im?.[conn.platform],
    runtime: runtime ?? await runtimeEnv(conn.id),
    log: { warn: (template, ...args) => rt.warn(template, ...args) },
    uploadFile: async (sessionId, file) => {
      const uploads = ctx.get?.('fileUploads')
      if (typeof uploads?.uploadStream !== 'function') throw new Error('no upload service')
      const data = file.data?.[Symbol.asyncIterator] !== undefined ? file.data : (async function* () { yield file.data })()
      const value = await uploads.uploadStream({ sessionId, data, name: file.name })
      return value.receiptId
    },
  })

  const runners = new Map()
  const statuses = new Map()
  let stopped = false

  const readPresented = async (path, limit) => {
    if (!isAbsolute(path) || await rt.inData?.(await rt.real(path))) return undefined
    let handle
    try {
      // O_NONBLOCK keeps a FIFO from stalling the chat's queue on open.
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      const info = await handle.stat()
      if (!info.isFile() || info.size > limit) return undefined
      const data = await handle.readFile()
      return data.length > limit ? undefined : data
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  const outbox = createImOutbox({
    isLive: id => connections()[id] !== undefined,
    isStopped: () => stopped,
    redact: value => rt.redactSecrets(value),
    warn: (template, ...args) => rt.warn(template, ...args),
    readFile: readPresented,
    unavailableFileText: name => text('noFileOut', { name }),
  })

  const setStatus = (id, next) => {
    rt.publishFeed('live', {})
    // Adapter errors can echo platform responses that quote the token; keep them out of the UI and logs.
    if (typeof next.error === 'string' && next.error !== '') return statuses.set(id, { ...next, error: rt.redactSecrets(next.error), at: Date.now() })
    return statuses.set(id, { ...next, at: Date.now() })
  }
  const targetsOf = (conn) => {
    const out = []
    for (const [chatKey, chat] of Object.entries(conn.chats ?? {}) as [string, any][]) {
      const target = chat.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
      out.push({ chatKey, chat, target })
    }
    return out
  }
  // A topic of a forum chat shares the chat's record, binding and pairing.
  const chatOf = (conn, chatKey) => conn?.chats?.[chatKey] ?? conn?.chats?.[splitTopicKey(chatKey).base]

  const paired = (conn, senderId) => (conn.paired ?? []).some(entry => entry.id === senderId)

  const bindingOf = (conn, chatKey) => {
    const chat = chatOf(conn, chatKey)
    if (chat === undefined) return undefined
    const target = chat.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
    if (target?.botId !== undefined && rt.botOf(target.botId) !== undefined) return `bot:${target.botId}`
    if (target?.roomId !== undefined && rt.roomOf(target.roomId) !== undefined) return `room:${target.roomId}`
    return undefined
  }
  const chatOfBot = botId => rt.botOf(botId) === undefined ? undefined : rt.chatOf(botId)
  const origin = createReplyOrigin({
    connections, runners, paired, bindingOf, chatOfBot, chatOf,
    savedCarries: create => create ? (state.imReplyOrigins ??= {}) : state.imReplyOrigins,
    save: () => rt.save({ required: true }),
    warn: rt.warn,
    botOfSession: id => rt.botOf(rt.selfOf(id))?.id,
    roomOf: rt.roomOf,
    roomWorking: id => rt.roomActive?.(id) || (rt.roomWorkView?.()[id] ?? []).length > 0,
    isBotChat: id => rt.chatOwners.has(id),
    sessionExists: id => rt.chatOwners.has(id) || rt.groupOwners.has(id) || rt.pastOwners.has(id) || rt.roomOf(id) !== undefined,
  })
  const stopWatchingSessions = rt.onSessionIdentityChange?.(origin.prune)

  const enqueue = (conn, chatKey, job) => outbox.enqueue(conn.id, chatKey, job)

  const mainBotId = () => {
    const main = rt.state.mainBotIds?.[0]
    return main !== undefined && rt.botOf(main) !== undefined ? main : undefined
  }
  const isForum = chat => chat?.kind === 'group' && chat.forum === true

  // Forum topics: the chat's own Bot talks in a home topic, and each board project gets a
  // topic of its own. The ids live in the runtime file, by chat and by project.
  const topicApi = conn => runners.get(conn.id)?.handle?.topics
  const topicsOf = async (conn, base) => {
    const topics = (await runtimeOf(conn.id)).data.topics[base] ??= {}
    topics.projects ??= {}
    return topics
  }
  const knownTopics = (conn, base) => runtimes.get(conn.id)?.data.topics[base]
  const projectOfTopic = (conn, chatKey) => {
    const { base, thread } = splitTopicKey(chatKey)
    if (thread === undefined) return undefined
    return Object.values(knownTopics(conn, base)?.projects ?? {}).find((topic: any) => topic.thread === thread) as any
  }
  const isOwnTopic = (conn, chatKey) => {
    const { base, thread } = splitTopicKey(chatKey)
    return thread !== undefined && (knownTopics(conn, base)?.home === thread || projectOfTopic(conn, chatKey) !== undefined)
  }
  const creatingTopics = new Map<string, Promise<string>>()
  const onceTopic = (key, make: () => Promise<string>) => {
    const held = creatingTopics.get(key)
    if (held !== undefined) return held
    const made = make().finally(() => creatingTopics.delete(key))
    creatingTopics.set(key, made)
    return made
  }
  const homeTopic = (conn, base) => onceTopic(`${conn.id}\u0000${base}\u0000`, async () => {
    const topics = await topicsOf(conn, base)
    if (topics.home !== undefined) return topicKey(base, topics.home)
    const api = topicApi(conn)
    if (api === undefined) return base
    const chat = conn.chats?.[base]
    const name = targetName(conn, chat === undefined ? undefined : resolveTarget(conn, chat)) ?? 'DS Bot'
    try {
      topics.home = await api.create(base, name)
      scheduleWrite(conn.id)
      return topicKey(base, topics.home)
    } catch (error) {
      rt.warn('ds-bot: im home topic not created: %s', rt.redactSecrets(reasonOf(error)))
      return base
    }
  })
  const projectTopic = (conn, base, project) => onceTopic(`${conn.id}\u0000${base}\u0000${project.toLowerCase()}`, async () => {
    const topics = await topicsOf(conn, base)
    const known = topics.projects[project.toLowerCase()]
    if (known !== undefined) return topicKey(base, known.thread)
    const api = topicApi(conn)
    if (api === undefined) return homeTopic(conn, base)
    try {
      const thread = await api.create(base, project)
      topics.projects[project.toLowerCase()] = { name: project, thread, at: Date.now() }
      scheduleWrite(conn.id)
      return topicKey(base, thread)
    } catch (error) {
      rt.warn('ds-bot: im project topic not created: %s', rt.redactSecrets(reasonOf(error)))
      return homeTopic(conn, base)
    }
  })
  // A card's lines go to its project's topic; a card with no project stays in the home topic.
  const cardTopic = (conn, base, cardId) => {
    const project = cardId === undefined ? undefined : rt.cardInfo?.(cardId)?.project
    return typeof project === 'string' && project !== '' ? projectTopic(conn, base, project) : homeTopic(conn, base)
  }
  const forgetTopic = (conn, chatKey) => {
    const { base, thread } = splitTopicKey(chatKey)
    const topics = knownTopics(conn, base)
    if (topics === undefined || thread === undefined) return
    if (topics.home === thread) delete topics.home
    for (const [name, topic] of Object.entries(topics.projects ?? {}) as [string, any][]) if (topic.thread === thread) delete topics.projects[name]
    scheduleWrite(conn.id)
  }
  const cardLabel = (cardId) => {
    const info = rt.cardInfo?.(cardId)
    if (info?.key) return info.key
    const title = String(info?.title ?? '')
    return title === '' ? cardId : title.length > CARD_LABEL_MAX ? `${title.slice(0, CARD_LABEL_MAX - 1)}…` : title
  }

  // Where the Main Bot's own lines go without a message of the user's to answer: its
  // forum chats when it has one (a card's line to its project's topic), else its direct chats.
  const homeTargets = async (conn, { cardId }: { cardId?: string } = {}) => {
    const main = mainBotId()
    if (main === undefined) return []
    const own = targetsOf(conn).filter(({ target }) => target?.botId === main)
    const forums = own.filter(({ chat }) => isForum(chat))
    if (forums.length === 0) {
      if ((conn.paired ?? []).length === 0) return []
      return own
        .filter(({ chatKey, chat }) => chat.kind === 'direct'
          && (chat.senderId !== undefined ? paired(conn, chat.senderId) : !(conn.unpairedChats ?? []).includes(chatKey)))
        .map(({ chatKey, chat }) => ({ conn, chatKey, chat }))
    }
    const out = []
    for (const { chatKey, chat } of forums) out.push({ conn, chatKey: await cardTopic(conn, chatKey, cardId), chat })
    return out
  }
  // A card's lines that answer a message from a forum chat go to its project's topic.
  const placeOf = async (conn, chatKey, sessionId) => {
    const cardId = sessionId === undefined ? undefined : rt.cardOfSession?.(sessionId)
    if (cardId === undefined || !isForum(chatOf(conn, chatKey))) return chatKey
    return cardTopic(conn, splitTopicKey(chatKey).base, cardId)
  }
  const cardTargets = async (conn, sessionId, { allowFallback = true } = {}) => {
    const reply = sessionId === undefined ? undefined : origin.deliveryOf(sessionId)
    if (reply !== undefined) {
      if (reply.conn.id !== conn.id) return []
      return [{ ...reply, chatKey: await placeOf(conn, reply.chatKey, sessionId) }]
    }
    if (!allowFallback) return []
    return homeTargets(conn, { cardId: sessionId === undefined ? undefined : rt.cardOfSession?.(sessionId) })
  }

  const rememberPush = async (id, messageId, entry) => {
    if (messageId === undefined || messageId === null) return
    const data = (await runtimeOf(id)).data
    data.pushed[String(messageId)] = { ...entry, at: Date.now() }
    const keys = Object.keys(data.pushed)
    if (keys.length > PUSHED_MAX) {
      for (const key of keys.sort((a, b) => data.pushed[a].at - data.pushed[b].at).slice(0, keys.length - PUSHED_MAX)) delete data.pushed[key]
    }
    scheduleWrite(id)
  }
  const RECENT_PUSH_MAX = 8
  const RECENT_PUSH_TTL_MS = 30 * 60 * 1000
  const recentPushes = new Map<string, { cardId?: string; text: string; at: number }[]>()
  const noteRecentPush = (connId, chatKey, body, cardId?) => {
    const key = `${connId}:${chatKey}`
    const cutoff = Date.now() - RECENT_PUSH_TTL_MS
    const list = (recentPushes.get(key) ?? []).filter(entry => entry.at > cutoff)
    list.push({ ...(cardId === undefined ? {} : { cardId }), text: body, at: Date.now() })
    recentPushes.set(key, list.slice(-RECENT_PUSH_MAX))
  }
  const forgetRecentPush = (connId, chatKey, cardId) => {
    const key = `${connId}:${chatKey}`
    const list = recentPushes.get(key)
    if (list === undefined) return
    const kept = list.filter(entry => entry.cardId !== cardId)
    if (kept.length === 0) recentPushes.delete(key)
    else recentPushes.set(key, kept)
  }
  const takeRecentPushes = (connId, chatKey) => {
    const key = `${connId}:${chatKey}`
    const list = recentPushes.get(key)
    recentPushes.delete(key)
    if (list === undefined || list.length === 0) return []
    const cutoff = Date.now() - RECENT_PUSH_TTL_MS
    return list.filter(entry => entry.at > cutoff).map(entry => entry.text)
  }
  const imPush = async ({ text: body, cardId, botId }: { text: string; cardId?: string; botId?: string }) => {
    let sent = 0
    for (const conn of Object.values(connections())) {
      if (!runners.has(conn.id)) continue
      for (const { chatKey, chat } of await homeTargets(conn, { cardId })) {
        if (!runners.has(conn.id)) break
        sent += 1
        noteRecentPush(conn.id, chatKey, body, cardId)
        const after = cardId === undefined ? undefined : (done) => { void rememberPush(conn.id, done?.messageId, { cardId, botId }) }
        sendTo(conn, chatKey, { key: chatKey, kind: chat.kind, title: chat.title }, body, undefined, after)
      }
    }
    return sent
  }
  const replyToPush = async (conn, msg, body) => {
    if (msg.replyTo === undefined || msg.replyTo === null || typeof msg.text !== 'string' || msg.text === '') return false
    const pushed = (await runtimeOf(conn.id)).data.pushed[String(msg.replyTo)]
    if (pushed === undefined) return false
    forgetRecentPush(conn.id, msg.chat.key, pushed.cardId)
    const requestId = `im:${conn.platform}:${randomUUID()}`
    origin.rememberRequest(requestId, conn, msg.chat.key, msg.sender.id)
    const result = await rt.cardNote?.({ cardId: pushed.cardId, text: msg.text, requestId, ...(pushed.askId === undefined ? {} : { askId: pushed.askId }) })
    if (result === true) return true
    if (result?.error !== undefined) {
      origin.forgetRequest(requestId)
      await sendTo(conn, msg.chat.key, msg.chat, result.error)
      return true
    }
    if (body === '') {
      origin.forgetRequest(requestId)
      return false
    }
    const thread = rt.cardSession?.(pushed.botId, pushed.cardId)
    if (thread !== undefined) {
      await rt.sendMessage({ sessionId: thread, content: [{ type: 'text', text: body }], requestId, origin: 'im' })
      return true
    }
    origin.forgetRequest(requestId)
    return pushed
  }

  const sendText = (conn, chat, body, buttons?, after?) => enqueue(conn, chat.key, { chat, text: body, buttons, after })
  const sendTo = (conn, chatKey, chat, body, buttons?, after?) => enqueue(conn, chatKey, { chat, text: body, buttons, after })

  const requested = (conn, msg) => {
    if ((conn.requests ?? []).some(entry => entry.id === msg.sender.id)) return false
    conn.requests = [...(conn.requests ?? []), { id: msg.sender.id, name: msg.sender.name, chatKey: msg.chat.key, chatKind: msg.chat.kind, at: Date.now() }]
    return true
  }

  const targetName = (conn, target) => {
    if (target?.botId !== undefined) return rt.botOf(target.botId)?.name
    if (target?.roomId !== undefined) return rt.roomOf(target.roomId)?.name
    return undefined
  }
  const resolveTarget = (conn, chat) => {
    const target = chat.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
    if (target?.botId !== undefined && rt.botOf(target.botId) !== undefined) return target
    if (target?.roomId !== undefined && rt.roomOf(target.roomId) !== undefined) return target
    return undefined
  }

  const openCard = (conn, chatKey, cardKey) => {
    const entries = runtimes.get(conn.id)?.data?.cards[cardKey]
    const entry = entries?.find(item => item.chatKey === chatKey && item.answer === undefined)
    return entry === undefined ? undefined : { cardKey, entry }
  }
  const questionById = id => {
    const entry = rt.questionCard(id)
    return entry === undefined ? undefined : { sessionId: entry.sessionId, question: entry.card }
  }
  const answerQuestionCard = async (conn, chat, cardKey, labels, senderId) => {
    const held = openCard(conn, chat.key, cardKey)
    if (held === undefined) return false
    const found = questionById(held.cardKey.slice(2))
    if (found === undefined) {
      await sendCardReply(conn, chat, text('stale'))
      return 'stale'
    }
    if (questionsOf(found.question).length > 1) return false
    const valid = labels.filter(label => (found.question.options ?? []).some(option => option.label === label))
    if (valid.length === 0) return false
    const requestId = `im:${conn.platform}:${randomUUID()}`
    origin.rememberRequest(requestId, conn, chat.key, senderId)
    try {
      await rt.answerCard({ kind: 'question', sessionId: found.sessionId, id: found.question.id, answer: { selected: valid }, requestId, origin: 'im' })
    } catch (error) {
      origin.forgetRequest(requestId)
      if (error?.code === 'bot/stale') {
        await sendCardReply(conn, chat, text('stale'))
        return 'stale'
      }
      throw error
    }
    return 'answered'
  }
  const answerApprovalCard = async (conn, chat, cardKey, choice) => {
    const held = openCard(conn, chat.key, cardKey)
    if (held === undefined) return false
    try {
      await rt.answerCard({ kind: 'approval', id: held.cardKey.slice(2), answer: choice, origin: 'im' })
    } catch (error) {
      if (error?.code === 'bot/stale') {
        await sendCardReply(conn, chat, text('stale'))
        return 'stale'
      }
      throw error
    }
    return 'answered'
  }
  const answerBoardAsk = async (conn, chat, cardKey, label, senderId) => {
    const held = openCard(conn, chat.key, cardKey)
    if (held === undefined || typeof held.entry.cardId !== 'string') return false
    const requestId = `im:${conn.platform}:${randomUUID()}`
    origin.rememberRequest(requestId, conn, chat.key, senderId)
    try {
      await rt.answerCard({ kind: 'board', id: cardKey.slice(2), answer: label, requestId, origin: 'im' })
    } catch (error) {
      origin.forgetRequest(requestId)
      await sendCardReply(conn, chat, error?.code === 'bot/stale' ? text('stale') : String(error?.message ?? error))
      return 'stale'
    }
    return 'answered'
  }
  const answerLearningCard = async (conn, chat, cardKey, approve) => {
    const held = openCard(conn, chat.key, cardKey)
    if (held === undefined) return false
    try {
      await rt.learningEndpoint?.('learning-answer', { id: held.cardKey.slice(2), approve })
      await settleCard(conn.id, held.cardKey, approve ? text('approved') : text('declined'))
      await settledEdits(conn)
    } catch (error) {
      if (error?.code === 'bot/stale') {
        await settleCard(conn.id, held.cardKey, text('answered'))
        await sendCardReply(conn, chat, text('stale'))
        await settledEdits(conn)
        return 'stale'
      }
      await sendCardReply(conn, chat, String(error?.message ?? error))
      return 'answered'
    }
    return 'answered'
  }
  const replyToLearning = async (conn, msg, body) => {
    if (msg.replyTo === undefined || msg.replyTo === null || body === '') return false
    const data = (await runtimeOf(conn.id)).data
    const replyId = String(msg.replyTo)
    for (const [cardKey, entries] of Object.entries(data.cards) as [string, any[]][]) {
      if (!cardKey.startsWith('l:')) continue
      const match = entries.find(entry => entry.chatKey === msg.chat.key && entry.answer === undefined && entry.messageId !== undefined && String(entry.messageId) === replyId)
      if (match === undefined) continue
      try {
        await rt.learningEndpoint?.('learning-revise', { id: cardKey.slice(2), note: body })
        await sendCardReply(conn, msg.chat, text('learningRevised'))
      } catch (error) {
        await sendCardReply(conn, msg.chat, String(error?.message ?? error))
      }
      return true
    }
    return false
  }
  const sendCardReply = async (conn, chat, body) => sendText(conn, { key: chat.key, kind: chat.kind, title: chat.title }, body)

  const newestOpenCard = (conn, chatKey, messageId?) => {
    const data = runtimes.get(conn.id)?.data
    if (data === undefined) return undefined
    for (const [cardKey, entries] of (Object.entries(data.cards) as [string, any[]][]).reverse()) {
      if (!cardKey.startsWith('q:') && !cardKey.startsWith('a:') && !cardKey.startsWith('b:') && !cardKey.startsWith('l:')) continue
      const entry = entries.find(item => item.chatKey === chatKey && item.answer === undefined
        && (messageId === undefined || String(item.messageId) === messageId))
      if (entry !== undefined) return { cardKey, entry }
    }
    return undefined
  }
  const cardForNumber = (conn, msg) => {
    if (msg.replyTo !== undefined && msg.replyTo !== null) {
      const replied = newestOpenCard(conn, msg.chat.key, String(msg.replyTo))
      if (replied !== undefined) return replied
    }
    if (msg.chat.kind === 'group' && !msg.mentioned) return undefined
    return newestOpenCard(conn, msg.chat.key)
  }

  const roomRequests = new Map()
  const threadRoutes = new Map()
  const inRoomThread = (roomId, rootSeq) => JSON.stringify([roomId, rootSeq])
  const rememberRoomRequest = (requestId, conn, msg, roomId, rootSeq?) => {
    if (conn.platform !== 'telegram' || !Number.isInteger(msg.messageId)) return
    if (roomRequests.size >= 256) roomRequests.delete(roomRequests.keys().next().value)
    roomRequests.set(requestId, { conn, chat: msg.chat, messageId: msg.messageId, roomId })
    if (rootSeq !== undefined) {
      if (threadRoutes.size >= 1000) threadRoutes.delete(threadRoutes.keys().next().value)
      threadRoutes.set(inRoomThread(roomId, rootSeq), { conn, chat: msg.chat, chatKey: msg.chat.key, senderId: msg.sender.id })
    }
  }

  const onMessage = (conn) => async (msg) => {
    if (!paired(conn, msg.sender.id)) {
      if (msg.chat.kind === 'group' && !msg.mentioned) return
      if (!requested(conn, msg)) return
      await rt.save()
      await sendText(conn, msg.chat, text('requested'))
      return
    }
    conn.chats ??= {}
    const { data } = await runtimeOf(conn.id)
    const base = splitTopicKey(msg.chat.key).base
    const address = conn.platform === 'telegram' && msg.replyTo !== undefined ? threadLinks(data.threadLinks).address(msg.chat.key, msg.replyTo) : undefined
    if (address === undefined && msg.chat.kind === 'group' && !msg.mentioned && !(isForum(conn.chats[base]) && isOwnTopic(conn, msg.chat.key))) return
    const joined = await recordChat(conn, base, msg.chat)
    const body = String(msg.text ?? '').trim()
    const chat = conn.chats[base]
    const target = resolveTarget(conn, chat)
    if (joined && isForum(chat) && target !== undefined) {
      const home = await homeTopic(conn, base)
      await sendTo(conn, home, { key: home, kind: chat.kind, title: chat.title }, text('connectedForum', { target: targetName(conn, target) }))
      if (/^\/start(?:@\S+)?\s*$/.test(body)) return
    }
    if (/^\/start(?:@\S+)?\s*$/.test(body)) {
      const name = target === undefined ? undefined : targetName(conn, target)
      await sendText(conn, msg.chat, name === undefined ? text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound') : text('greeting', { name }))
      return
    }
    if (/^\/stop(?:@\S+)?\s*$/.test(body)) {
      if (target === undefined) {
        await sendText(conn, msg.chat, text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound'))
        return
      }
      const stopped = await rt.stopTurn(target)
      await sendText(conn, msg.chat, text(stopped ? 'stopped' : 'idle'))
      return
    }
    if (await replyToLearning(conn, msg, body)) return
    const aboutCard = await replyToPush(conn, msg, body)
    if (aboutCard === true) return
    if (await answerByNumber(conn, msg, body)) return
    if (target === undefined) {
      await sendText(conn, msg.chat, text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound'))
      return
    }
    if (address !== undefined && address.roomId === target.roomId) {
      if (body === '') return
      const requestId = `im:${conn.platform}:${randomUUID()}`
      rememberRoomRequest(requestId, conn, msg, address.roomId, address.rootSeq)
      await rt.sendMessage({ sessionId: address.roomId, rootSeq: address.rootSeq, content: [{ type: 'text', text: body }], requestId, origin: 'im' })
      return
    }
    const sessionId = target.botId ?? target.roomId
    // The receipt has to sit on the Session that takes the message. A group's own
    // Session moves on to a fresh part (`room.sessionId`) while `room.id` stays the
    // first one, so uploading under the id leaves the receipt on a Session the
    // message never reaches and DSH drops the file (#1121).
    const uploadTo = target.botId !== undefined
      ? rt.chatOf(target.botId)
      : rt.sessionOfRoom(rt.roomOf(target.roomId))
    const content = []
    if (body !== '') {
      const pushedContext = aboutCard === false && target.botId !== undefined && target.botId === rt.state.mainBotIds?.[0]
        ? takeRecentPushes(conn.id, msg.chat.key)
        : []
      const project = projectOfTopic(conn, msg.chat.key)?.name
      const textBody = aboutCard !== false
        ? `[A reply to your message about card ${aboutCard.cardId}] ${body}`
        : project !== undefined
          ? `[Written in the chat's topic for project ${project}] ${body}`
        : pushedContext.length > 0
          ? `[Recent board notifications shown to the user in this chat]\n${pushedContext.map(line => `- ${line}`).join('\n')}\n\n${body}`
          : body
      content.push({ type: 'text', text: textBody })
    }
    for (const image of msg.images ?? []) content.push({ type: 'image', mediaType: image.mediaType, data: image.data })
    const env = await envFor(conn)
    for (const file of msg.files ?? []) {
      try {
        const receiptId = await env.uploadFile(uploadTo, file)
        content.push({ type: 'file', receiptId })
      } catch {
        await sendText(conn, msg.chat, text('noFile'))
      }
    }
    if (content.length === 0) return
    const requestId = `im:${conn.platform}:${randomUUID()}`
    origin.rememberRequest(requestId, conn, msg.chat.key, msg.sender.id)
    if (target.roomId !== undefined) rememberRoomRequest(requestId, conn, msg, target.roomId)
    await rt.sendMessage({ sessionId, content, requestId, origin: 'im' })
  }

  const recordChat = async (conn, base, seen) => {
    const held = conn.chats[base]
    const forum = seen.forum === true ? { forum: true } : {}
    if (held === undefined) {
      conn.chats[base] = { kind: seen.kind, title: seen.title, at: Date.now(), ...forum, ...(seen.forum === true && conn.botId !== undefined ? { target: { botId: conn.botId } } : {}) }
      await rt.save()
      return true
    }
    if (seen.forum === true && held.forum !== true) {
      held.forum = true
      if (held.target === undefined && conn.botId !== undefined) held.target = { botId: conn.botId }
      await rt.save()
      return true
    }
    return false
  }

  const answerByNumber = async (conn, msg, body) => {
    if (!NUMBERS.test(body)) return false
    const picked = body.trim().split(/\s+/).map(Number)
    const held = cardForNumber(conn, msg)
    if (held !== undefined && held.cardKey.startsWith('q:')) {
      const found = questionById(held.cardKey.slice(2))
      if (found === undefined) return false
      const options = found.question.options ?? []
      const inRange = picked.length > 0 && (found.question.multiSelect === true || picked.length === 1)
        && picked.every(index => options[index - 1] !== undefined)
      if (!inRange) return false
      return await answerQuestionCard(conn, msg.chat, held.cardKey, picked.map(index => options[index - 1].label), msg.sender.id) !== false
    }
    if (held !== undefined && held.cardKey.startsWith('a:')
      && picked.length === 1 && (picked[0] === 1 || picked[0] === 2)
) {
      const answered = await answerApprovalCard(conn, msg.chat, held.cardKey, picked[0] === 1 ? 'allow' : 'reject')
      if (answered === 'answered') origin.claimChat(conn, msg.chat, msg.sender.id)
      return answered !== false
    }
    if (held !== undefined && held.cardKey.startsWith('b:')
      && picked.length === 1 && held.entry.options?.[picked[0] - 1] !== undefined) {
      return await answerBoardAsk(conn, msg.chat, held.cardKey, held.entry.options[picked[0] - 1], msg.sender.id) !== false
    }
    if (held !== undefined && held.cardKey.startsWith('l:')
      && picked.length === 1 && (picked[0] === 1 || picked[0] === 2)
      && learningProposals().some(entry => `l:${entry.id}` === held.cardKey)) {
      return await answerLearningCard(conn, msg.chat, held.cardKey, picked[0] === 1) !== false
    }
    return false
  }

  const onAction = (conn) => async (action) => {
    if (!paired(conn, action.sender.id)) return
    const data = String(action.data ?? '')
    const chat = { key: action.chat.key, kind: action.chat.kind, title: action.chat.title }
    const cut = data.lastIndexOf(':')
    const cardKey = data.slice(0, cut)
    const choice = data.slice(cut + 1)
    if (data.startsWith('q:') && cut > 2) {
      const found = questionById(cardKey.slice(2))
      const label = found?.question.options?.[Number(choice)]?.label
      if (label === undefined) {
        await sendCardReply(conn, chat, text('stale'))
        return
      }
      const answered = await answerQuestionCard(conn, chat, cardKey, [label], action.sender.id)
      if (answered === false) await sendCardReply(conn, chat, text('stale'))
      return
    }
    if (data.startsWith('a:') && cut > 2) {
      if (choice === 'allow' || choice === 'reject') {
        const answered = await answerApprovalCard(conn, chat, cardKey, choice)
        if (answered === 'answered') origin.claimChat(conn, chat, action.sender.id)
        else if (answered === false) await sendCardReply(conn, chat, text('stale'))
      }
      return
    }
    if (data.startsWith('b:') && cut > 2) {
      const held = openCard(conn, chat.key, cardKey)
      const label = held?.entry.options?.[Number(choice)]
      if (label === undefined) {
        await sendCardReply(conn, chat, text('stale'))
        return
      }
      const answered = await answerBoardAsk(conn, chat, cardKey, label, action.sender.id)
      if (answered === false) await sendCardReply(conn, chat, text('stale'))
      return
    }
    if (data.startsWith('l:') && cut > 2) {
      if (choice === 'approve' || choice === 'decline') {
        const answered = await answerLearningCard(conn, chat, cardKey, choice === 'approve')
        if (answered === false) await sendCardReply(conn, chat, text('stale'))
      }
    }
  }

  const clipText = (value, max) => {
    const s = String(value ?? '').trim()
    return s.length > max ? `${s.slice(0, max)} […]` : s
  }
  const learningProposals = (): any[] => (Object.values(rt.learningView?.() ?? {}) as any[][]).flat()

  const cardText = {
    question: (bot, question) => {
      const asked = questionsOf(question)
      if (asked.length > 1) {
        return [text('viewShow', { bot }), ...asked.map((item, index) => `${index + 1}. ${questionTitle(item)} — ${(item.options ?? []).map(option => option.label).join(' / ')}`)].join('\n')
      }
      const options = (question.options ?? []).map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`).join('\n')
      const hint = question.multiSelect === true ? text('numbersMulti') : text('numbers')
      return `${text('question', { bot })}${question.question}${question.detail ? `\n${question.detail}` : ''}\n${options}\n(${hint})`
    },
    approval: (bot, entry) => `${text('approval', { bot })}${entry.tool}${entry.reason ? ` — ${entry.reason}` : ''}${entry.detail?.text ? `\n${entry.detail.text}` : ''}${entry.detail?.code ? `\n${entry.detail.code}` : ''}`,
    learning: (bot, proposal, hasButtons) => {
      const lines = []
      if (proposal.kind === 'agents') {
        lines.push(text('learningAgents', { bot, folder: proposal.folder }))
        for (const edit of proposal.edits ?? []) {
          const prefix = edit.op === 'add' ? '+' : edit.op === 'remove' ? '-' : '~'
          const body = clipText(edit.op === 'remove' ? edit.old : edit.text, 300)
          lines.push(`${prefix} ${body}${edit.why ? `\n  (${clipText(edit.why, 200)})` : ''}`)
        }
      } else {
        lines.push(text(proposal.action === 'create' ? 'learningSkillCreate' : 'learningSkillUpdate', { bot, name: proposal.name }))
        if (proposal.description) lines.push(proposal.description)
        if (proposal.why) lines.push(`Why: ${proposal.why}`)
        if (proposal.content) lines.push(clipText(proposal.content, 1200))
      }
      lines.push(hasButtons
        ? `(${text('learningReviseHint')})`
        : `(1 ${text('approve')} / 2 ${text('decline')}; ${text('learningReviseHint')})`)
      return lines.join('\n')
    },
  }
  const cardButtons = {
    question: (question) => (question.multiSelect === true || questionsOf(question).length > 1 ? undefined : (question.options ?? []).map((option, index) => ({ data: `q:${question.id}:${index}`, label: option.label }))),
    approval: (id) => [{ data: `a:${id}:allow`, label: text('allow') }, { data: `a:${id}:reject`, label: text('reject') }],
    learning: (id) => [{ data: `l:${id}:approve`, label: text('approve') }, { data: `l:${id}:decline`, label: text('decline') }],
  }

  const sendCard = async (conn, cardKey, targets, body, buttons?, board?) => {
    const data = await cardsOf(conn.id)
    if (!runners.has(conn.id)) return
    const entries = data.cards[cardKey] ??= []
    const recorded = new Set(entries.map(entry => entry.chatKey))
    const pending = targets.filter(({ chatKey }) => !recorded.has(chatKey))
    if (pending.length === 0) return
    for (const { chatKey } of pending) entries.push({ chatKey, messageId: undefined, text: body, ...board })
    scheduleWrite(conn.id)
    for (const { chatKey, chat, canSend } of pending) {
      enqueue(conn, chatKey, {
        chat: { key: chatKey, kind: chat.kind, title: chat.title },
        text: body,
        buttons,
        canSend,
        after: (sent) => {
          void markCard(conn.id, cardKey, chatKey, sent?.messageId, body).then(() => settledEdits(conn))
          if (board !== undefined) void rememberPush(conn.id, sent?.messageId, { cardId: board.cardId, botId: board.botId, askId: cardKey.slice(2) })
        },
        onDrop: () => unmarkCard(conn.id, cardKey, chatKey),
      })
    }
  }

  const sendOpenCard = async (conn, entry) => {
    const { key, kind, card, botId, sessionId, roomId } = entry
    const place = roomId === undefined ? sessionId : (rt.roomOf(roomId)?.sessionId ?? roomId)
    const thread = threadOrigin(entry)
    const reply = thread ?? origin.deliveryOf(place)
    if (rt.allowUnboundPush() === true && conn.platform !== 'telegram' && reply?.conn.id !== conn.id) return
    const bot = rt.botOf(botId)
    if (bot === undefined) return
    const supportsButtons = imPlatform(conn.platform)?.buttons === true
    if (kind === 'board') {
      const targets = await homeTargets(conn, { cardId: card.cardId })
      const body = `${bot.name} asks "${card.title}": ${card.text} (${card.options.join(' / ')})`
      const buttons = supportsButtons ? card.options.map((label, index) => ({ data: `${key}:${index}`, label })) : undefined
      await sendCard(conn, key, targets, body, buttons, { cardId: card.cardId, botId, options: card.options })
      return
    }
    const targets = thread === undefined
      ? await cardTargets(conn, place, { allowFallback: card.askedBy === undefined && (kind === 'approval' || rt.chatOwners.has(sessionId)) })
      : thread.conn.id === conn.id ? [thread] : []
    if (targets.length === 0) return
    if (kind === 'question') await sendCard(conn, key, targets, cardText.question(bot.name, card), supportsButtons ? cardButtons.question(card) : undefined)
    if (kind === 'approval') await sendCard(conn, key, targets, cardText.approval(bot.name, card), supportsButtons ? cardButtons.approval(card.id) : undefined)
    if (kind === 'secret') await sendCard(conn, key, targets, text('secretAsk', { bot: bot.name, name: card.name }))
    if (kind === 'view') {
      const form = viewCardText({ title: card.title, view: card.view })
      await sendCard(conn, key, targets, `${text('viewShow', { bot: bot.name })}${form !== '' ? `
${form}` : card.title ? `
${card.title}` : ''}`)
    }
  }

  const reconcileLearning = async (conn, data) => {
    const proposals = learningProposals()
    const keys = new Set(proposals.map(proposal => `l:${proposal.id}`))
    for (const key of Object.keys(data.cards)) {
      if (key.startsWith('l:') && !keys.has(key)) await settleCard(conn.id, key, text('answered'))
    }
    for (const proposal of proposals) {
      const bot = rt.botOf(proposal.botId)
      const targets = await homeTargets(conn)
      if (targets.length === 0) continue
      const buttons = imPlatform(conn.platform)?.buttons === true
      await sendCard(conn, `l:${proposal.id}`, targets, cardText.learning(bot?.name ?? '?', proposal, buttons), buttons ? cardButtons.learning(proposal.id) : undefined)
    }
  }

  const settledEdits = async (conn) => {
    const runner = runners.get(conn.id)
    const data = runtimes.get(conn.id)?.data
    if (runner === undefined || data === undefined) return
    const edits = []
    for (const [key, entries] of Object.entries(data.cards) as [string, any[]][]) {
      for (const entry of entries) {
        if (entry.answer === undefined || entry.messageId === undefined || entry.edited === true) continue
        const chat = chatOf(conn, entry.chatKey)
        entry.edited = true
        if (runner.handle?.edit !== undefined && chat !== undefined) {
          const body = entry.text !== undefined ? `${entry.text}
— ${entry.answer}` : `(${text('answered')})`
          edits.push(runner.handle.edit({ key: entry.chatKey, kind: chat.kind, title: chat.title }, entry.messageId, { text: body })
            .then(() => unmarkCard(conn.id, key, entry.chatKey), () => { entry.edited = false }))
        } else {
          edits.push(unmarkCard(conn.id, key, entry.chatKey))
        }
      }
    }
    await Promise.all(edits)
  }
  const reconcileCards = async (conn) => {
    if (rt.readOnly() !== undefined || !runners.has(conn.id)) return
    const data = await cardsOf(conn.id)
    const open = rt.openCards()
    const keys = new Set(open.map(entry => entry.key))
    for (const key of Object.keys(data.cards)) {
      if (!key.startsWith('l:') && !keys.has(key)) await settleCard(conn.id, key, text('answered'))
    }
    await settledEdits(conn)
    for (const entry of open) if (rt.pushSurfaces(entry.kind, entry).includes('im')) await sendOpenCard(conn, entry)
    await reconcileLearning(conn, data)
    await settledEdits(conn)
  }

  const fresh = id => connections()[id]
  const onStatus = (id) => (next) => {
    setStatus(id, { state: next.state, error: next.error, at: Date.now() })
    const conn = fresh(id)
    if (conn !== undefined && next.account !== undefined && (conn.account?.id !== next.account.id || conn.account?.name !== next.account.name)) {
      conn.account = next.account
      void rt.save().catch(() => {})
    }
  }

  const start = async (conn) => {
    const adapter = adapters[conn.platform]
    if (adapter === undefined || runners.has(conn.id)) return
    const platform = imPlatform(conn.platform)
    if ((platform as any)?.ws === true && globalThis.WebSocket === undefined) {
      setStatus(conn.id, { state: 'error', error: 'This dsh runs on a Node without WebSocket', at: Date.now() })
      return
    }
    const runner = { handle: undefined, typing: undefined }
    runners.set(conn.id, runner)
    const token = outbox.open(conn.id)
    setStatus(conn.id, { state: 'connecting', at: Date.now() })
    try {
      const env = await envFor(conn)
      const handle = adapter.connect(fieldsOf(conn), env, {
        onMessage: (msg) => {
          const current = fresh(conn.id)
          return current === undefined ? undefined : onMessage(current)(msg).catch(error => rt.warn('ds-bot: im message failed: %s', error))
        },
        onAction: (action) => {
          const current = fresh(conn.id)
          return current === undefined ? undefined : onAction(current)(action).catch(error => rt.warn('ds-bot: im action failed: %s', error))
        },
        onStatus: onStatus(conn.id),
        onTopicGone: (chatKey) => {
          const current = fresh(conn.id)
          if (current !== undefined) forgetTopic(current, chatKey)
        },
      })
      if (runners.get(conn.id) !== runner) {
        void Promise.resolve(handle?.stop?.()).catch(() => {})
        return
      }
      runner.handle = handle
      outbox.ready(conn.id, token, handle)
      if (typeof runner.handle?.typing === 'function') {
        runner.typing = setInterval(() => {
          for (const entry of rt.deliveryActive()) {
            const route = destinationOf(entry)
            if (route?.conn.id !== conn.id) continue
            void placeOf(conn, route.chatKey, entry.sessionId).then(key => {
              if (runners.get(conn.id) !== runner) return
              return runner.handle.typing({ key, kind: route.chat.kind, title: route.chat.title })
            }).catch(() => {})
          }
        }, TYPING_MS)
        runner.typing.unref?.()
      }
      await reconcileCards(conn)
    } catch (error) {
      runners.delete(conn.id)
      await outbox.abortOpen(conn.id, token)
      setStatus(conn.id, { state: 'error', error: String(error?.message ?? error).slice(0, 300), at: Date.now() })
    }
  }
  const stop = async (id) => {
    const runner = runners.get(id)
    runners.delete(id)
    const dropOnly = stopped || connections()[id] === undefined
    if (runner === undefined) {
      await outbox.detach(id, { dropOnly: true })
      if (statuses.get(id)?.state !== 'error') setStatus(id, { state: 'off', at: Date.now() })
      return
    }
    if (runner.typing !== undefined) clearInterval(runner.typing)
    await outbox.detach(id, { dropOnly })
    await Promise.resolve(runner.handle?.stop?.()).catch(() => {})
    if (statuses.get(id)?.state !== 'error') setStatus(id, { state: 'off', at: Date.now() })
  }

  let syncing = Promise.resolve()
  const sync = () => {
    const run = syncing.then(async () => {
      const conns = connections()
      for (const conn of Object.values(conns)) {
        const wants = stopped !== true && adapters[conn.platform] !== undefined && conn.enabled !== false
          && rt.readOnly() === undefined && hasSecrets(conn)
        if (wants && !runners.has(conn.id)) await start(conn)
        else if (!wants && runners.has(conn.id)) await stop(conn.id)
      }
      for (const id of [...runners.keys()]) if (conns[id] === undefined) await stop(id)
      for (const id of [...statuses.keys()]) if (conns[id] === undefined) { statuses.delete(id); outbox.remove(id) }
      for (const conn of Object.values(conns)) {
        if (conn.enabled === false || !runners.has(conn.id)) {
          if (statuses.get(conn.id)?.state !== 'error') setStatus(conn.id, { state: 'off', at: Date.now() })
        }
      }
    })
    syncing = run.catch(() => {})
    return run
  }

  const secretName = (conn, key) => `IM_${conn.platform.toUpperCase()}_${conn.id.slice(3, 9).toUpperCase()}_${secretField(key)}`
  const cleanFields = (platform, fields, base = {}) => {
    const given = fields !== null && typeof fields === 'object' ? fields : {}
    const out = {}
    for (const field of platform.fields) {
      const value = given[field.key]
      if (field.options !== undefined) {
        out[field.key] = field.options.some(([id]) => id === value) ? value
          : (value === undefined && base[field.key] !== undefined ? base[field.key] : field.options[0][0])
      } else if (typeof value === 'string' && value.trim() !== '') {
        out[field.key] = value.trim()
      } else if (!field.secret) {
        if (value !== undefined && typeof value !== 'string') throw new Error(`${field.label} must be text`)
        out[field.key] = value === undefined && base[field.key] !== undefined ? base[field.key] : ''
      }
      // Missing secret fields are allowed only on update, where the saved one stays.
    }
    return out
  }

  const saveSecrets = async (conn, platform, fields) => {
    for (const field of platform.fields) {
      if (!field.secret || fields[field.key] === undefined) continue
      const name = conn.secrets[field.key] ?? secretName(conn, field.key)
      await rt.secretEndpoint('secret-set', { name, value: fields[field.key], purpose: `${platform.name} IM bot`, scope: [] })
      conn.secrets[field.key] = name
    }
  }

  const viewOf = (conn) => ({
    id: conn.id,
    platform: conn.platform,
    account: conn.account ?? null,
    botId: conn.botId ?? null,
    settings: conn.settings ?? {},
    secrets: Object.keys(conn.secrets ?? {}),
    enabled: conn.enabled !== false,
    paired: conn.paired ?? [],
    requests: conn.requests ?? [],
    chats: Object.fromEntries((Object.entries(conn.chats ?? {}) as [string, any][]).map(([key, chat]) => [key, { ...chat }])),
    createdAt: conn.createdAt,
  })

  const endpoints = {
    async 'im-add'(body) {
      const platform = imPlatform(String(body.platform ?? ''))
      if (platform === undefined || adapters[platform.id] === undefined) throw new Error('This platform is not available yet')
      const bot = rt.botOf(String(body.botId ?? ''))
      if (bot === undefined) throw new Error('Choose a Bot first')
      if (platform.login === 'qr') throw new Error('This platform signs in by scanning a code; not available yet')
      const fields = cleanFields(platform, body.fields)
      for (const field of platform.fields) {
        if (!field.options && (fields[field.key] === undefined || String(fields[field.key]).trim() === '')) throw new Error(`${field.label} is required`)
      }
      const env = await envFor({ id: 'im_check', platform: platform.id, settings: fields, secrets: {} }, { get: () => ({}), set: () => {} })
      const { account } = await checkAccount(platform, fields, env)
      const conn = {
        id: `im_${randomBytes(4).toString('hex')}`,
        platform: platform.id,
        account,
        botId: bot.id,
        settings: Object.fromEntries(platform.fields.filter(field => !field.secret).map(field => [field.key, fields[field.key]])),
        secrets: {},
        enabled: true,
        paired: [],
        requests: [],
        chats: {},
        createdAt: Date.now(),
      }
      await saveSecrets(conn, platform, fields)
      connections()[conn.id] = conn
      await rt.save()
      await sync()
      return viewOf(conn)
    },
    async 'im-update'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      const platform = imPlatform(conn.platform)
      if (platform === undefined) throw new Error('No such platform')
      if (body.botId !== undefined) {
        const bot = rt.botOf(String(body.botId))
        if (bot === undefined) throw new Error('Choose a Bot first')
        conn.botId = bot.id
      }
      if (body.enabled !== undefined) conn.enabled = body.enabled === true
      if (body.fields !== undefined) {
        const fields = cleanFields(platform, body.fields, conn.settings)
        const env = await envFor(conn)
        const check = { ...fields }
        for (const field of platform.fields) {
          if (field.secret && check[field.key] === undefined) check[field.key] = rt.secretValue(conn.secrets[field.key])
        }
        const { account } = await checkAccount(platform, check, env)
        conn.account = account
        await saveSecrets(conn, platform, fields)
        for (const field of platform.fields) {
          if (!field.secret && fields[field.key] !== undefined) conn.settings[field.key] = fields[field.key]
        }
      }
      await rt.save()
      if (runners.has(conn.id)) await stop(conn.id)
      await sync()
      return viewOf(conn)
    },
    async 'im-remove'(body) {
      const id = String(body.id ?? '')
      const conn = connections()[id]
      if (conn === undefined) throw new Error('No such IM bot')
      await stop(id)
      for (const name of Object.values(conn.secrets ?? {})) {
        await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
      }
      delete connections()[id]
      outbox.remove(id)
      runtimes.delete(id)
      await rm(join(imDir, `${id}.json`), { force: true }).catch(() => {})
      await rt.save()
      return true
    },
    async 'im-pair'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      const at = (conn.requests ?? []).findIndex(entry => entry.id === String(body.senderId ?? ''))
      if (at === -1) throw new Error('This request is gone')
      const [request] = conn.requests.splice(at, 1)
      if (body.allow === true) {
        conn.paired = [...(conn.paired ?? []), { id: request.id, name: request.name, at: Date.now() }]
        conn.chats ??= {}
        const base = splitTopicKey(request.chatKey).base
        conn.chats[base] ??= { kind: request.chatKind, title: request.name, at: Date.now(), ...(request.chatKind === 'direct' ? { senderId: request.id } : {}) }
        if (request.chatKind === 'direct') conn.chats[base].senderId = request.id
        if (Array.isArray(conn.unpairedChats)) conn.unpairedChats = conn.unpairedChats.filter(key => key !== base)
        await rt.save()
        const chat = conn.chats[base]
        const target = resolveTarget(conn, chat)
        const name = target === undefined ? undefined : targetName(conn, target)
        await sendTo(conn, request.chatKey, { key: request.chatKey, kind: request.chatKind, title: chat.title },
          name === undefined ? text(request.chatKind === 'group' ? 'unboundGroup' : 'unbound') : text('connected', { target: name }))
      } else {
        await rt.save()
      }
      return true
    },
    async 'im-unpair'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      const senderId = String(body.senderId ?? '')
      conn.paired = (conn.paired ?? []).filter(entry => entry.id !== senderId)
      const dropped = new Set<string>(conn.unpairedChats ?? [])
      for (const [chatKey, chat] of Object.entries(conn.chats ?? {}) as [string, any][]) {
        if (chat.kind === 'direct' && (chat.senderId === senderId || chatKey === senderId)) dropped.add(chatKey)
      }
      if (dropped.size > 0) conn.unpairedChats = [...dropped]
      await rt.save()
      return true
    },
    async 'im-chat'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      const chat = conn.chats?.[String(body.chatKey ?? '')]
      if (chat === undefined) throw new Error('No such chat')
      if (body.remove === true) {
        delete conn.chats[String(body.chatKey ?? '')]
      } else if (body.target === null) {
        delete chat.target
      } else if (body.target !== undefined) {
        const target = body.target
        if (target.botId !== undefined && rt.botOf(target.botId) === undefined) throw new Error('Choose a Bot or a group')
        if (target.roomId !== undefined && rt.roomOf(target.roomId) === undefined) throw new Error('Choose a Bot or a group')
        chat.target = target.botId !== undefined ? { botId: String(target.botId) } : { roomId: String(target.roomId) }
      }
      await rt.save()
      return true
    },
    async 'im-retry'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      if (statuses.get(conn.id)?.state !== 'ready') {
        if (runners.has(conn.id)) await stop(conn.id)
        await sync()
      }
      if (!runners.has(conn.id)) return true
      outbox.retry(conn.id)
      return true
    },
    async 'im-login-start'(body) {
      const platform = imPlatform(String(body.platform ?? ''))
      const adapter = platform === undefined ? undefined : adapters[platform.id]
      if (platform === undefined || typeof adapter?.loginStart !== 'function') throw new Error('This platform has no QR login')
      const bot = rt.botOf(String(body.botId ?? ''))
      if (bot === undefined) throw new Error('Choose a Bot first')
      const env = await envFor({ id: 'im_login', platform: platform.id, settings: {}, secrets: {} }, { get: () => ({}), set: () => {} })
      const login = await adapter.loginStart(env)
      return { loginId: login.loginId, qr: login.qr, expiresAt: login.expiresAt, botId: bot.id }
    },
    async 'im-login-wait'(body) {
      const platform = imPlatform(String(body.platform ?? 'weixin'))
      const adapter = platform === undefined ? undefined : adapters[platform.id]
      if (platform === undefined || typeof adapter?.loginWait !== 'function') throw new Error('This platform has no QR login')
      const bot = rt.botOf(String(body.botId ?? ''))
      if (bot === undefined) throw new Error('Choose a Bot first')
      const env = await envFor({ id: 'im_login', platform: platform.id, settings: {}, secrets: {} }, { get: () => ({}), set: () => {} })
      const login = await adapter.loginWait(String(body.loginId ?? ''), env)
      if (login.status !== 'done') return { status: login.status }
      const conn = {
        id: `im_${randomBytes(4).toString('hex')}`,
        platform: platform.id,
        account: login.connection.account,
        botId: bot.id,
        settings: login.connection.settings ?? {},
        secrets: {},
        enabled: true,
        paired: login.owner === undefined ? [] : [{ id: login.owner.id, name: login.owner.name, at: Date.now() }],
        requests: [],
        chats: login.owner === undefined ? {} : { [login.owner.id]: { kind: 'direct', title: login.owner.name, at: Date.now() } },
        createdAt: Date.now(),
      }
      for (const [key, value] of Object.entries(login.connection.secrets ?? {})) {
        const name = secretName(conn, key)
        await rt.secretEndpoint('secret-set', { name, value, purpose: `${platform.name} IM bot`, scope: [] })
        conn.secrets[key] = name
      }
      connections()[conn.id] = conn
      await rt.save()
      await sync()
      return { status: 'done', id: conn.id }
    },
  }

  const imEndpoint = async (endpoint, body) => {
    const result = await endpoints[endpoint]?.(body ?? {})
    if (result === undefined) throw new Error(`Unknown endpoint ${endpoint}`)
    if (endpoint !== 'im-retry') void sync()
    for (const conn of Object.values(connections())) void reconcileCards(conn).catch(() => {})
    return result
  }

  // A forum chat waits for the card's topic; one lane per Session keeps the lines in order.
  const sessionLanes = new Map<string, Promise<void>>()
  const inLane = (sessionId, job: () => Promise<void>) => {
    const next = (sessionLanes.get(sessionId) ?? Promise.resolve()).then(job).catch(error => rt.warn('ds-bot: im line not sent: %s', error))
    sessionLanes.set(sessionId, next)
    void next.then(() => { if (sessionLanes.get(sessionId) === next) sessionLanes.delete(sessionId) })
  }
  const threadOrigin = (entry) => {
    if (entry?.threadId === undefined) return undefined
    const route = threadRoutes.get(inRoomThread(entry.roomId, entry.threadId))
    if (route === undefined) return undefined
    const conn = connections()[route.conn.id]
    if (conn !== undefined && runners.has(conn.id) && paired(conn, route.senderId) && bindingOf(conn, route.chatKey) === `room:${entry.roomId}`) return { ...route, conn }
  }
  const destinationOf = (entry) => {
    const forced = rt.allowUnboundPush() === true
    const thread = threadOrigin(entry)
    if (thread !== undefined) return thread
    if (entry.threadId !== undefined) {
      const binding = `room:${entry.roomId}`
      for (const [id, runtime] of runtimes) {
        const saved = connections()[id]
        if (saved?.platform !== 'telegram' || !runners.has(id) || (saved.paired ?? []).length === 0) continue
        const root = (Object.values(runtime.data.threadLinks) as any[]).find(link => link.isRoot && link.roomId === entry.roomId && link.rootSeq === entry.threadId && bindingOf(saved, link.chatKey) === binding)
        if (root !== undefined) return { conn: saved, chatKey: root.chatKey, chat: chatOf(saved, root.chatKey) }
      }
    }
    const direct = origin.deliveryOf(entry.sessionId)
    if (direct !== undefined) return direct
    if (!forced) return undefined
    for (const conn of Object.values(connections())) {
      if (conn.platform !== 'telegram' || !runners.has(conn.id)) continue
      for (const { chatKey, chat, target } of targetsOf(conn)) {
        if (target === undefined || (entry.roomId === undefined ? target.botId !== entry.botId : target.roomId !== entry.roomId)) continue
        const home = isForum(chat) ? knownTopics(conn, chatKey)?.home : undefined
        return { conn, chat, chatKey: home === undefined ? chatKey : topicKey(chatKey, home) }
      }
    }
  }
  ctx.on('session/event', (session, event) => origin.onEvent(session.id, event))

  const rootPending = new Map()
  const rememberThreadLine = async (conn, chatKey, sent, roomId, seq, isRoot) => {
    const { data } = await runtimeOf(conn.id)
    const links = threadLinks(data.threadLinks)
    for (const messageId of sent?.messageIds ?? [sent?.messageId]) links.remember(chatKey, messageId, roomId, seq, isRoot)
    scheduleWrite(conn.id)
  }
  const threadText = line => line.kind === 'notice' ? (line.detail ?? line.message)
    : line.kind === 'resumed' || line.kind === 'cut' ? `${line.who} is picking up after a restart.`
      : line.kind === 'stopped' ? `${line.who} stopped.` : line.text
  const sendRoomLine = async (reply, entry) => {
    const { conn, chatKey } = reply
    const { line, root, roomId, threadId } = entry
    const body = threadText(line)
    if (line.botId === undefined && (threadId === undefined || line.kind !== 'notice') || !body?.trim()) return
    const chat = { key: chatKey, kind: reply.chat.kind, title: reply.chat.title }
    const send = job => enqueue(conn, chatKey, { chat, canSend: reply.canSend, ...job })
    const text = line.kind === undefined ? `**${line.who}**: ${body}` : body
    if (conn.platform !== 'telegram') {
      if (threadId === undefined && line.kind === undefined) send({ text })
      return
    }
    if (threadId === undefined) {
      if (line.kind === undefined) send({ text, after: sent => { void rememberThreadLine(conn, chatKey, sent, roomId, line.seq, true) } })
      return
    }
    const { data } = await runtimeOf(conn.id)
    const rootMessageId = threadLinks(data.threadLinks).root(chatKey, roomId, threadId)
    const sendReply = replyTo => send({
      text, replyTo, keepTopic: true,
      after: sent => { void rememberThreadLine(conn, chatKey, sent, roomId, threadId, false) },
    })
    if (rootMessageId !== undefined) { sendReply(rootMessageId); return }
    if (root === undefined || typeof root.text !== 'string' || root.text === '') return
    const pendingKey = JSON.stringify([conn.id, chatKey, roomId, threadId])
    const pending = rootPending.get(pendingKey)
    if (pending !== undefined) { pending.push(sendReply); return }
    rootPending.set(pendingKey, [sendReply])
    send({
      text: `**${root.who}**: ${root.text}`, keepTopic: true,
      onDrop: () => { rootPending.delete(pendingKey) },
      after: sent => {
        const queued = rootPending.get(pendingKey) ?? []
        rootPending.delete(pendingKey)
        if (sent?.messageId === undefined) return
        void rememberThreadLine(conn, chatKey, sent, roomId, threadId, true)
        for (const follow of queued) follow(sent.messageId)
      },
    })
  }

  const captured = new Map()
  rt.captureDelivery = entry => {
    if (!entry.push.includes('im')) return
    const route = destinationOf(entry)
    if (route !== undefined) captured.set(entry.deliveryId, route)
    return () => captured.delete(entry.deliveryId)
  }
  const stopWatchingDelivery = rt.feedTap((event, entry) => {
    if (event !== 'step' && event !== 'reply' && event !== 'room.line' && event !== 'thread.line') return
    if (entry.line?.request !== undefined) {
      const heard = roomRequests.get(entry.line.request)
      if (heard !== undefined) {
        roomRequests.delete(entry.line.request)
        if (heard.roomId === entry.roomId) void rememberThreadLine(heard.conn, heard.chat.key, heard, entry.roomId, entry.threadId ?? entry.line.seq, entry.threadId === undefined)
      }
    }
    if (!entry.push.includes('im') || (event === 'reply' && entry.imDelivered === true)) return
    const reply = entry.deliveryId === undefined ? destinationOf(entry) : captured.get(entry.deliveryId)
    if (reply === undefined) return
    if (entry.line !== undefined) { void sendRoomLine(reply, entry).catch(error => rt.warn('ds-bot: im room line failed: %s', error)); return }
    const sendAt = (chatKey) => {
      const chat = { key: chatKey, kind: reply.chat.kind, title: reply.chat.title }
      const send = (job) => enqueue(reply.conn, chatKey, { chat, canSend: (reply as any).canSend, ...job })
      const botName = rt.botOf(entry.botId)?.name ?? '?'
      const card = entry.cardId === undefined ? '' : `${botName} · ${cardLabel(entry.cardId)}`
      const crossBot = card === '' && entry.botId !== undefined && bindingOf(reply.conn, reply.chatKey) !== `bot:${entry.botId}`
      const label = card !== '' ? `**${card}**: ` : crossBot ? `**${botName}**: ` : ''
      if (entry.text) send({ text: label + entry.text })
      for (const item of entry.items ?? []) send({ text: label + (viewCardText({ title: item.title, view: item.view }) || item.title || '') })
      for (const file of entry.files ?? []) send({ file: { path: file.path, label, ...(card === '' ? {} : { caption: card }) } })
    }
    if (entry.cardId === undefined || !isForum(reply.chat)) sendAt(reply.chatKey)
    else inLane(entry.sessionId, async () => sendAt(await placeOf(reply.conn, reply.chatKey, entry.sessionId)))
  })

  let cardEvents = Promise.resolve()
  const stopWatchingCards = rt.feedTap((event, entry) => {
    if (event !== 'card.open' && event !== 'card.closed' && event !== 'learning.changed') return
    cardEvents = cardEvents.then(async () => {
      for (const conn of Object.values(connections())) {
        if (!runners.has(conn.id)) continue
        if (event === 'learning.changed') await cardsOf(conn.id).then(data => reconcileLearning(conn, data)).then(() => settledEdits(conn))
        else if (event === 'card.open') { if (entry.push?.includes('im')) await sendOpenCard(conn, entry) }
        else {
          const picked = entry.kind === 'approval' && (entry.picked === 'allow' || entry.picked === 'reject') ? text(entry.picked) : entry.picked
          await settleCard(conn.id, entry.key, picked ?? text('answered'))
          await settledEdits(conn)
        }
      }
    }).catch(error => rt.warn('ds-bot: im card event failed: %s', error))
  })

  rt.onSaved(() => { void sync().catch(() => {}) })
  const stopWatchingStoreSync = rt.onStoreSync?.(() => {
    if (rt.readOnly() !== undefined) return
    for (const [id, held] of [...runtimes]) {
      if (runners.has(id)) continue
      if (held.timer !== undefined) clearTimeout(held.timer)
      runtimes.delete(id)
    }
  })

  const syncOrigins = () => {
    origin.prune()
    return sync()
  }
  let interval
  ctx.effect(() => {
    interval = setInterval(() => {
      void rt.refresh().then(syncOrigins).catch(() => {})
    }, RECONCILE_MS)
    interval.unref?.()
    void rt.load().then(syncOrigins).catch(() => {})
    return () => {
      stopped = true
      clearInterval(interval)
      stopWatchingSessions?.()
      stopWatchingStoreSync?.()
      stopWatchingCards()
      stopWatchingDelivery()
      origin.clear()
      threadRoutes.clear()
      rootPending.clear()
      captured.clear()
      roomRequests.clear()
      return Promise.all([...runners.keys()].map(stop)).then(async () => {
        for (const held of runtimes.values()) if (held.timer !== undefined) clearTimeout(held.timer)
        await Promise.all([...runtimes.keys()].map(writeRuntime)).catch(() => {})
      })
    }
  }, 'ds-bot: im')

  const imView = () => ({ connections: Object.values(connections()).map(viewOf), platforms: IM_PLATFORMS.filter(platform => adaptersFor().includes(platform.id)).map(platform => platform.id) })
  const imStatusView = () => Object.fromEntries([...new Set([...statuses.keys(), ...outbox.statusIds()])].map((id) => {
    const status = outbox.statusOf(id, statuses.get(id))
    return [id, { state: status.state, ...(status.error !== undefined ? { error: status.error } : {}), at: status.at }]
  }))

  const hasReplyOrigin = (id, entry?) => threadOrigin(entry) !== undefined || (id !== undefined && origin.deliveryOf(id) !== undefined)
  Object.assign(rt, { imView, imStatusView, imViaView: origin.viaView, imEndpoint, imPush, replyOrigin: origin, hasReplyOrigin })
}
