const EVENTS = ['hello', 'revision', 'live', 'room.line', 'thread.line', 'turn.state', 'card.open', 'card.moved', 'card.closed', 'board.changed', 'learning.changed', 'step', 'reply']

export function surfaceFeed(open = () => new EventSource('api/bot/feed', { withCredentials: true })) {
  type Listener = (event: string, data: any) => void
  const listeners = new Set<Listener>()
  const subscribe = (listener: Listener) => { listeners.add(listener); return () => listeners.delete(listener) }
  const start = () => {
    const stream = open()
    for (const event of EVENTS) stream.addEventListener(event, message => {
      let data
      try { data = JSON.parse(message.data) } catch { return }
      for (const listener of listeners) listener(event, data)
    })
    return () => stream.close()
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
