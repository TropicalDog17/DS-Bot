const EVENTS = ['hello', 'revision', 'live', 'room.line', 'thread.line', 'turn.state', 'card.open', 'card.moved', 'card.closed', 'board.changed', 'learning.changed', 'step', 'reply']

const CLOSED = 2
const FIRST_RETRY_MS = 1000
const MAX_RETRY_MS = 30_000

// EventSource retries a dropped connection itself, but gives up for good after a response that
// is not a 200 event stream (a proxy's 502 while DS Bot restarts), so the feed reopens itself then.
// https://html.spec.whatwg.org/multipage/server-sent-events.html#fail-the-connection
export function surfaceFeed(open = () => new EventSource('api/bot/feed', { withCredentials: true }), schedule = setTimeout, cancel = clearTimeout) {
  type Listener = (event: string, data: any) => void
  const listeners = new Set<Listener>()
  const subscribe = (listener: Listener) => { listeners.add(listener); return () => listeners.delete(listener) }
  const start = () => {
    let stopped = false
    let retry
    let wait = FIRST_RETRY_MS
    let stream
    const connect = () => {
      stream = open()
      for (const event of EVENTS) stream.addEventListener(event, message => {
        if (event === 'hello') wait = FIRST_RETRY_MS
        let data
        try { data = JSON.parse(message.data) } catch { return }
        for (const listener of listeners) listener(event, data)
      })
      stream.addEventListener('error', () => {
        if (stopped || stream.readyState !== CLOSED) return
        stream.close()
        retry = schedule(connect, wait)
        wait = Math.min(wait * 2, MAX_RETRY_MS)
      })
    }
    connect()
    return () => {
      stopped = true
      cancel(retry)
      stream.close()
    }
  }
  return { subscribe, start }
}

export function watchSurface(subscribe, matches, read) {
  let stopped = false
  let pending = false
  let again = false
  const refresh = async () => {
    if (stopped) return
    if (pending) { again = true; return }
    pending = true
    try { await read(() => !stopped) } finally {
      pending = false
      if (again) { again = false; void refresh() }
    }
  }
  const off = subscribe?.((event, data) => { if (matches(event, data)) void refresh() })
  void refresh()
  return () => { stopped = true; off?.() }
}

export const roomEvent = (event, data, roomId) => event === 'hello' || (
  (event === 'room.line' || event === 'thread.line' || event === 'turn.state')
  && (data.roomId === roomId || data.sessionId === roomId)
)
