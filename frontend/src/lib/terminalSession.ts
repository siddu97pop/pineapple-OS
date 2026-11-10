// Transport for one terminal tab.
//
// The shell belongs to a server-side session, not to a connection. A session is
// created once over HTTP, then output is attached over whichever transport the
// network allows: the HTTP stream starts immediately, and a WebSocket takes
// over if one can be opened. When a transport drops, the same session is
// reattached with the last sequence number seen, so the shell (and whatever is
// running in it) survives and missed output is replayed.

export type TerminalStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

export interface TerminalSessionOptions {
  apiBase: string
  wsBase: string
  // Optional faster WebSocket endpoint (Tailscale), tried before wsBase.
  directWsBase?: string
  getToken: () => Promise<string | null>
  getSize: () => { cols: number; rows: number } | null
  onOutput: (data: string) => void
  // reconnectIn is the countdown in seconds while 'disconnected'.
  onStatus: (status: TerminalStatus, reconnectIn: number) => void
}

export interface TerminalSession {
  connect: () => void
  sendInput: (data: string) => void
  resize: () => void
  // Retry immediately instead of waiting out a backoff or countdown.
  retryNow: () => void
  // Call when the network or the page comes back.
  wake: () => void
  dispose: () => void
}

type WsResult = 'open' | 'timeout' | 'closed'

const WS_CONNECT_TIMEOUT_MS = 4000
// Short, because off the tailnet the direct URL never answers.
const DIRECT_WS_CONNECT_TIMEOUT_MS = 1500
// A WebSocket that closes before opening (seen through the Cloudflare tunnel)
// is retried this many times before settling on the HTTP stream.
const WS_EARLY_CLOSE_ATTEMPTS = 3
const WS_SESSION_GONE = 4404
const REATTACH_DELAYS_MS = [0, 1000, 2000, 4000]
const REATTACH_MAX_DELAY_MS = 5000
// A transport that lasted this long counts as healthy, resetting the backoff.
const STABLE_AFTER_MS = 10_000
// Both transports carry a server ping every 20 s. Silence for this long means
// the connection died without a close event (sleep, Wi-Fi change).
const SILENCE_TIMEOUT_MS = 45_000
const NEW_SESSION_COUNTDOWN_S = 3
const WS_OPEN = 1

export function createTerminalSession(opts: TerminalSessionOptions): TerminalSession {
  let disposed = false
  let status: TerminalStatus = 'connecting'
  let sessionId: string | null = null
  let capability = ''
  let sessionStartedAt = 0
  let since = 0
  let ws: WebSocket | null = null
  let streamAbort: AbortController | null = null
  // Bumped whenever the current attach attempt is superseded.
  let generation = 0
  let connecting = false
  let reattachAttempt = 0
  let attachedAt = 0
  let lastRxAt = 0
  let reattachTimer: ReturnType<typeof setTimeout> | undefined
  let newSessionTimer: ReturnType<typeof setTimeout> | undefined
  let countdownTimer: ReturnType<typeof setInterval> | undefined
  let inputBuffer = ''
  let inputInFlight = false
  let inputSeq = 0
  // Input whose request failed, kept (with its sequence number) to be resent.
  let unsentInput: { seq: number; data: string } | null = null
  let inputRetryTimer: ReturnType<typeof setTimeout> | undefined
  let lastSize = ''

  const setStatus = (next: TerminalStatus, reconnectIn = 0) => {
    status = next
    opts.onStatus(next, reconnectIn)
  }

  const clearTimers = () => {
    clearTimeout(reattachTimer)
    clearTimeout(newSessionTimer)
    clearInterval(countdownTimer)
    clearTimeout(inputRetryTimer)
  }

  const terminalFetch = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers || {})
    if (init.body !== undefined) headers.set('Content-Type', 'application/json')
    headers.set('X-Terminal-Capability', capability)
    return fetch(`${opts.apiBase}${path}`, { ...init, headers })
  }

  const detach = () => {
    generation += 1
    clearTimeout(reattachTimer)
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      try { ws.close(1000, 'client') } catch {}
      ws = null
    }
    streamAbort?.abort()
    streamAbort = null
  }

  const handleChunk = (seq: number, data: string) => {
    // Both transports can deliver the same chunk during a handover or replay.
    if (seq <= since) return
    since = seq
    opts.onOutput(data)
  }

  const stopSession = async () => {
    const id = sessionId
    const cap = capability
    detach()
    sessionId = null
    capability = ''
    since = 0
    if (!id) return
    try {
      await fetch(`${opts.apiBase}/api/terminal/stop`, {
        method: 'POST',
        // Lets the request finish when the page is closing.
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Terminal-Capability': cap },
        body: JSON.stringify({ sessionId: id }),
      })
    } catch {}
  }

  const scheduleNewSession = () => {
    if (disposed) return
    clearTimers()
    let remaining = NEW_SESSION_COUNTDOWN_S
    setStatus('disconnected', remaining)
    countdownTimer = setInterval(() => {
      remaining -= 1
      if (remaining <= 0) clearInterval(countdownTimer)
      else setStatus('disconnected', remaining)
    }, 1000)
    newSessionTimer = setTimeout(() => void connect(), NEW_SESSION_COUNTDOWN_S * 1000)
  }

  // The shell exited (or the server stopped the session).
  const sessionEnded = () => {
    void stopSession()
    scheduleNewSession()
  }

  // The server no longer knows this session: it was idle too long or the
  // backend restarted. Nothing to resume, so open a fresh shell.
  const sessionGone = () => {
    const wasFresh = Date.now() - sessionStartedAt < STABLE_AFTER_MS
    detach()
    sessionId = null
    capability = ''
    opts.onOutput('\r\n\x1b[33m[session ended on the server — starting a new shell]\x1b[0m\r\n')
    if (wasFresh) scheduleNewSession()
    else void connect()
  }

  const transportLost = (gen: number) => {
    if (disposed || gen !== generation) return
    if (Date.now() - attachedAt > STABLE_AFTER_MS) reattachAttempt = 0
    detach()
    setStatus('reconnecting')
    const delay = REATTACH_DELAYS_MS[reattachAttempt] ?? REATTACH_MAX_DELAY_MS
    reattachAttempt += 1
    reattachTimer = setTimeout(attach, delay)
  }

  const transportUp = () => {
    attachedAt = Date.now()
    lastRxAt = attachedAt
    setStatus('connected')
    void flushInput()
  }

  // Input is serialised through one buffer so keys can never be reordered,
  // whichever transport is carrying them. Keys typed while a request is in
  // flight (or while the network is down) go out together in the next one. A
  // request that fails is resent with the same sequence number, which the
  // server uses to make sure nothing is typed twice.
  const flushInput = async (): Promise<void> => {
    if (inputInFlight || !sessionId || (!inputBuffer && !unsentInput)) return
    const id = sessionId
    const item = unsentInput ?? { seq: ++inputSeq, data: inputBuffer }
    if (!unsentInput) inputBuffer = ''
    unsentInput = null
    if (ws?.readyState === WS_OPEN) {
      ws.send(JSON.stringify({ type: 'input', ...item }))
      if (inputBuffer) void flushInput()
      return
    }
    inputInFlight = true
    let delivered = false
    try {
      const resp = await terminalFetch('/api/terminal/input', {
        method: 'POST',
        body: JSON.stringify({ sessionId: id, ...item }),
      })
      // A 4xx means the session is gone, so there is nothing to resend to.
      delivered = resp.status < 500
    } catch {}
    inputInFlight = false
    if (disposed || sessionId !== id) return
    if (!delivered) {
      unsentInput = item
      clearTimeout(inputRetryTimer)
      inputRetryTimer = setTimeout(() => void flushInput(), 1000)
      return
    }
    if (inputBuffer) void flushInput()
  }

  const resize = () => {
    const size = opts.getSize()
    if (!size || !sessionId || size.cols < 1 || size.rows < 1) return
    const key = `${size.cols}x${size.rows}`
    if (key === lastSize) return
    lastSize = key
    if (ws?.readyState === WS_OPEN) {
      ws.send(JSON.stringify({ type: 'resize', ...size }))
      return
    }
    terminalFetch('/api/terminal/resize', {
      method: 'POST',
      body: JSON.stringify({ sessionId, ...size }),
    }).catch(() => { lastSize = '' })
  }

  const tryWebSocket = (base: string, timeoutMs: number, id: string, gen: number) => {
    return new Promise<WsResult>((resolve) => {
      let settled = false
      let socket: WebSocket
      try {
        socket = new WebSocket(
          `${base}/terminal?sessionId=${encodeURIComponent(id)}&capability=${encodeURIComponent(capability)}&since=${since}`,
        )
      } catch {
        resolve('timeout')
        return
      }

      const failTimer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
        try { socket.close(1000, 'timeout') } catch {}
        resolve('timeout')
      }, timeoutMs)

      socket.onmessage = (event) => {
        if (typeof event.data !== 'string') return
        if (disposed || gen !== generation) {
          try { socket.close(1000, 'stale') } catch {}
          return
        }
        let message: { ready?: boolean; seq?: number; data?: string; exit?: boolean }
        try { message = JSON.parse(event.data) } catch { return }
        lastRxAt = Date.now()
        if (message.ready && !settled) {
          // The server's hello: this socket now carries the session, so the
          // HTTP stream that was covering for it can go.
          settled = true
          clearTimeout(failTimer)
          ws = socket
          streamAbort?.abort()
          streamAbort = null
          transportUp()
          resolve('open')
        } else if (typeof message.seq === 'number' && typeof message.data === 'string') {
          handleChunk(message.seq, message.data)
        } else if (message.exit) {
          sessionEnded()
        }
      }

      socket.onclose = (event) => {
        if (!settled) {
          settled = true
          clearTimeout(failTimer)
          resolve('closed')
          return
        }
        if (ws !== socket) return
        ws = null
        if (event.code === WS_SESSION_GONE) sessionGone()
        else transportLost(gen)
      }

      socket.onerror = () => {} // onclose follows and handles it
    })
  }

  // Resolves true once a WebSocket is carrying the session.
  const upgradeToWebSocket = async (id: string, gen: number): Promise<boolean> => {
    const targets: Array<[string, number, number]> = []
    if (opts.directWsBase) targets.push([opts.directWsBase, DIRECT_WS_CONNECT_TIMEOUT_MS, 1])
    targets.push([opts.wsBase, WS_CONNECT_TIMEOUT_MS, WS_EARLY_CLOSE_ATTEMPTS])

    for (const [base, timeoutMs, attempts] of targets) {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const result = await tryWebSocket(base, timeoutMs, id, gen)
        if (disposed || gen !== generation) return false
        if (result === 'open') return true
        if (result === 'timeout' || attempt === attempts) break
        await new Promise((r) => setTimeout(r, 500 * attempt))
        if (disposed || gen !== generation) return false
      }
    }
    return false
  }

  const runOutputStream = async (id: string, gen: number, upgraded: Promise<boolean>) => {
    const controller = new AbortController()
    streamAbort = controller
    try {
      const resp = await terminalFetch(
        `/api/terminal/stream?sessionId=${encodeURIComponent(id)}&since=${since}`,
        { method: 'GET', signal: controller.signal },
      )
      if (disposed || gen !== generation) {
        controller.abort()
        return
      }
      if (resp.status === 400 || resp.status === 401 || resp.status === 404) {
        sessionGone()
        return
      }
      if (!resp.ok || !resp.body) throw new Error(`stream failed: ${resp.status}`)
      if (!ws) transportUp()

      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let ended = false

      const consumeBlock = (block: string) => {
        let eventName = 'message'
        const dataLines: string[] = []
        for (const rawLine of block.split(/\r?\n/)) {
          if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim()
          else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart())
        }
        if (eventName === 'output' && dataLines.length > 0) {
          const event = JSON.parse(dataLines.join('\n')) as { seq: number; data: string }
          handleChunk(event.seq, event.data)
        } else if (eventName === 'exit') {
          ended = true
        }
      }

      while (!ended) {
        const { value, done } = await reader.read()
        if (done) break
        lastRxAt = Date.now()
        buffer += decoder.decode(value, { stream: true })
        const blocks = buffer.split(/\r?\n\r?\n/)
        buffer = blocks.pop() || ''
        for (const block of blocks) {
          if (block.trim() && !block.trimStart().startsWith(':')) consumeBlock(block)
          if (ended) break
        }
      }
      if (controller.signal.aborted || disposed || gen !== generation) return
      if (ended) {
        sessionEnded()
        return
      }
      throw new Error('terminal stream ended unexpectedly')
    } catch {
      if (controller.signal.aborted || disposed || gen !== generation) return
      // The stream failing doesn't matter if a WebSocket is taking over.
      if (await upgraded) return
      transportLost(gen)
    }
  }

  function attach(): void {
    if (disposed || !sessionId) return
    detach()
    const gen = generation
    const upgraded = upgradeToWebSocket(sessionId, gen)
    void runOutputStream(sessionId, gen, upgraded)
  }

  async function connect(): Promise<void> {
    if (disposed || connecting) return
    connecting = true
    clearTimers()
    try {
      setStatus('connecting')
      void stopSession()
      const token = await opts.getToken()
      if (!token || disposed) return
      const resp = await fetch(`${opts.apiBase}/api/terminal/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      })
      if (!resp.ok) throw new Error(`start failed: ${resp.status}`)
      const body = await resp.json() as { sessionId: string; capability?: string }
      sessionId = body.sessionId
      capability = body.capability || ''
      if (disposed) {
        void stopSession()
        return
      }
      sessionStartedAt = Date.now()
      since = 0
      reattachAttempt = 0
      lastSize = ''
      inputBuffer = ''
      unsentInput = null
      inputSeq = 0
      resize()
      attach()
    } catch {
      if (!disposed) scheduleNewSession()
    } finally {
      connecting = false
    }
  }

  const watchdog = setInterval(() => {
    if (status === 'connected' && Date.now() - lastRxAt > SILENCE_TIMEOUT_MS) transportLost(generation)
  }, 5000)

  return {
    connect: () => void connect(),
    sendInput: (data) => {
      inputBuffer += data
      void flushInput()
    },
    resize,
    retryNow: () => {
      clearTimers()
      if (sessionId) attach()
      else void connect()
    },
    wake: () => {
      if (status === 'reconnecting') {
        reattachAttempt = 0
        attach()
      } else if (status === 'connected' && Date.now() - lastRxAt > SILENCE_TIMEOUT_MS) {
        transportLost(generation)
      }
    },
    dispose: () => {
      disposed = true
      clearTimers()
      clearInterval(watchdog)
      void stopSession()
    },
  }
}
