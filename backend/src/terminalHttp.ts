import { IPty } from 'node-pty'
import { v4 as uuidv4 } from 'uuid'
import path from 'path'
import crypto from 'crypto'
import type { Response } from 'express'
import { WebSocket } from 'ws'
import { buildPtyEnv } from './ptyEnv'
import { ptyScopeConfig, spawnPty } from './ptySpawn'

const MAX_PTY_SESSIONS = parseInt(process.env.MAX_PTY_SESSIONS || '5')
const OBSIDIAN_PATH = process.env.CLAUDE_MD_PATH
  ? path.dirname(process.env.CLAUDE_MD_PATH)
  : '/data/obsidian'
const MAX_BUFFERED_CHUNKS = 2000
// Kill sessions with no attached client or input activity for this long (ms).
// This is also how long a shell survives a dropped connection or a sleeping
// laptop, waiting for the browser to reattach.
const SESSION_IDLE_TIMEOUT_MS = parseInt(process.env.SESSION_IDLE_TIMEOUT_MS || String(30 * 60 * 1000))
// At the session limit, a session nobody has been attached to for this long
// is evicted to make room for a new one.
const EVICT_DETACHED_AFTER_MS = 30_000
// PTY output arrives in many small reads; batch them so one screen redraw is
// one frame on the wire instead of dozens.
const OUTPUT_COALESCE_MS = 4
// App-level ping so the browser can tell a silently dead socket from an idle
// one. The protocol-level ping/pong does the same for the server.
const WS_PING_INTERVAL_MS = 20_000
// Close code telling the browser its session no longer exists.
const WS_SESSION_GONE = 4404

interface OutputChunk {
  seq: number
  data: string
}

interface TerminalSession {
  id: string
  capabilityHash: string
  pty: IPty
  chunks: OutputChunk[]
  nextSeq: number
  alive: boolean
  waiters: Set<PollWaiter>
  streams: Set<StreamClient>
  sockets: Set<WebSocket>
  lastActivityAt: number
  lastInputSeq: number
}

interface PollWaiter {
  since: number
  resolve: (result: PollResult) => void
  timer: NodeJS.Timeout
}

interface PollResult {
  alive: boolean
  nextSeq: number
  events: OutputChunk[]
}

interface StreamClient {
  response: Response
  heartbeat: NodeJS.Timeout
}

const sessions = new Map<string, TerminalSession>()

// Periodically reap sessions that have had no poll or input activity.
setInterval(() => {
  const now = Date.now()
  for (const [id, session] of sessions) {
    if (!session.alive) continue
    if (now - session.lastActivityAt > SESSION_IDLE_TIMEOUT_MS) {
      console.log('[HTTP-PTY] idle reap', { sessionId: id, idleMs: now - session.lastActivityAt })
      stopTerminalSession(id)
    }
  }
}, 60_000).unref()

function trimChunks(session: TerminalSession): void {
  if (session.chunks.length > MAX_BUFFERED_CHUNKS) {
    session.chunks.splice(0, session.chunks.length - MAX_BUFFERED_CHUNKS)
  }
}

function hashCapability(capability: string): Buffer {
  return crypto.createHash('sha256').update(capability).digest()
}

function writeSse(response: Response, event: string, data: unknown): void {
  if (response.writableEnded) return
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function removeStream(session: TerminalSession, stream: StreamClient, endResponse: boolean): void {
  if (!session.streams.delete(stream)) return
  clearInterval(stream.heartbeat)
  if (endResponse && !stream.response.writableEnded) stream.response.end()
}

function closeStreams(session: TerminalSession): void {
  for (const stream of Array.from(session.streams)) {
    removeStream(session, stream, true)
  }
}

function broadcastStreamEvent(session: TerminalSession, event: OutputChunk): void {
  for (const stream of Array.from(session.streams)) {
    if (stream.response.writableEnded) {
      removeStream(session, stream, false)
      continue
    }
    writeSse(stream.response, 'output', event)
  }
  if (session.sockets.size > 0) {
    const frame = JSON.stringify(event)
    for (const socket of session.sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame)
    }
  }
}

function closeSockets(session: TerminalSession, exited: boolean): void {
  for (const socket of Array.from(session.sockets)) {
    session.sockets.delete(socket)
    if (socket.readyState !== WebSocket.OPEN) continue
    if (exited) socket.send(JSON.stringify({ exit: true }))
    socket.close(1000)
  }
}

function normalizeSince(since: number): number {
  return Number.isFinite(since) && since > 0 ? since : 0
}

function getPollResult(session: TerminalSession, since: number): PollResult {
  const fromSeq = normalizeSince(since)
  const events = session.chunks.filter((chunk) => chunk.seq > fromSeq)
  return {
    alive: session.alive,
    nextSeq: session.nextSeq - 1,
    events,
  }
}

function flushWaiters(session: TerminalSession): void {
  if (session.waiters.size === 0) return
  const snapshot = Array.from(session.waiters)
  for (const waiter of snapshot) {
    const result = getPollResult(session, waiter.since)
    if (result.events.length > 0 || !result.alive) {
      session.waiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(result)
    }
  }
}

export function startTerminalSession(): { sessionId: string; capability: string } {
  if (sessions.size >= MAX_PTY_SESSIONS) {
    const now = Date.now()
    const abandoned = Array.from(sessions.values())
      .filter((s) => s.streams.size === 0 && s.sockets.size === 0 && now - s.lastActivityAt > EVICT_DETACHED_AFTER_MS)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0]
    if (!abandoned) throw new Error('Session limit reached')
    console.log('[HTTP-PTY] evicting detached session', { sessionId: abandoned.id })
    stopTerminalSession(abandoned.id)
  }

  const id = uuidv4()
  const capability = crypto.randomBytes(32).toString('base64url')
  const pty = spawnPty(id, {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: OBSIDIAN_PATH,
    env: buildPtyEnv(),
  })

  const session: TerminalSession = {
    id,
    capabilityHash: hashCapability(capability).toString('hex'),
    pty,
    chunks: [],
    nextSeq: 1,
    alive: true,
    waiters: new Set(),
    streams: new Set(),
    sockets: new Set(),
    lastActivityAt: Date.now(),
    lastInputSeq: 0,
  }

  console.log('[HTTP-PTY] started', {
    sessionId: id,
    cwd: OBSIDIAN_PATH,
    scope: ptyScopeConfig(),
  })

  // node-pty rethrows non-EIO/EAGAIN socket errors as uncaught exceptions
  // unless at least one external 'error' listener is attached — this listener
  // is required to prevent a single session's teardown race from crashing
  // the whole server process.
  ;(pty as unknown as { on(event: string, listener: (err: Error) => void): void }).on('error', (err: Error) => {
    console.error('[HTTP-PTY] error', { sessionId: id, message: err.message })
  })

  let pendingOutput = ''
  let outputTimer: NodeJS.Timeout | undefined
  const flushOutput = () => {
    outputTimer = undefined
    if (!pendingOutput) return
    const event = { seq: session.nextSeq, data: pendingOutput }
    pendingOutput = ''
    session.chunks.push(event)
    session.nextSeq += 1
    trimChunks(session)
    flushWaiters(session)
    broadcastStreamEvent(session, event)
  }

  pty.onData((data) => {
    pendingOutput += data
    if (outputTimer === undefined) outputTimer = setTimeout(flushOutput, OUTPUT_COALESCE_MS)
  })

  pty.onExit(({ exitCode, signal }) => {
    clearTimeout(outputTimer)
    flushOutput()
    session.alive = false
    console.log('[HTTP-PTY] exited', {
      sessionId: id,
      exitCode,
      signal: signal ?? 'none',
    })
    session.chunks.push({
      seq: session.nextSeq,
      data: `\r\n[Terminal exited: code=${exitCode}, signal=${signal ?? 'none'}]\r\n`,
    })
    session.nextSeq += 1
    trimChunks(session)
    flushWaiters(session)
    closeStreams(session)
    closeSockets(session, true)
    // Keep the closed session briefly so the client can read final output.
    setTimeout(() => {
      sessions.delete(id)
    }, 30_000)
  })

  sessions.set(id, session)
  return { sessionId: id, capability }
}

export function authorizeTerminalSession(sessionId: string, capability: string): boolean {
  const session = sessions.get(sessionId)
  if (!session || !session.alive || !capability) return false
  const expected = Buffer.from(session.capabilityHash, 'hex')
  const actual = hashCapability(capability)
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false
  session.lastActivityAt = Date.now()
  return true
}

export function openTerminalStream(sessionId: string, since: number, response: Response): boolean {
  const session = sessions.get(sessionId)
  if (!session) return false

  const stream: StreamClient = {
    response,
    heartbeat: setInterval(() => {
      if (response.writableEnded) {
        removeStream(session, stream, false)
        return
      }
      session.lastActivityAt = Date.now()
      response.write(': ping\n\n')
    }, 20_000),
  }

  session.streams.add(stream)
  response.on('close', () => removeStream(session, stream, false))
  response.on('error', () => removeStream(session, stream, false))
  response.write(': connected\n\n')

  for (const event of session.chunks) {
    if (event.seq > normalizeSince(since)) writeSse(response, 'output', event)
  }
  if (!session.alive) {
    writeSse(response, 'exit', { alive: false })
    removeStream(session, stream, true)
  }
  return true
}

// WebSocket transport for an existing session. The PTY belongs to the session,
// not the socket: when the socket drops the shell keeps running, and the
// browser reattaches (over WebSocket or the HTTP stream) with the last sequence
// number it saw to replay whatever it missed.
export function attachTerminalSocket(sessionId: string, capability: string, since: number, socket: WebSocket): void {
  if (!authorizeTerminalSession(sessionId, capability)) {
    socket.close(WS_SESSION_GONE, 'terminal session not found')
    return
  }
  const session = sessions.get(sessionId)!

  socket.send(JSON.stringify({ ready: true }))
  const fromSeq = normalizeSince(since)
  for (const event of session.chunks) {
    if (event.seq > fromSeq) socket.send(JSON.stringify(event))
  }
  session.sockets.add(socket)

  let awaitingPong = false
  const pingTimer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return
    if (awaitingPong) {
      // No reply to the previous ping: the connection is dead.
      socket.terminate()
      return
    }
    awaitingPong = true
    socket.ping()
    socket.send('{"ping":true}')
  }, WS_PING_INTERVAL_MS)

  socket.on('pong', () => {
    awaitingPong = false
    session.lastActivityAt = Date.now()
  })

  socket.on('message', (raw: Buffer | string) => {
    try {
      const message = JSON.parse(raw.toString())
      if (message.type === 'input' && typeof message.data === 'string') {
        sendTerminalInput(sessionId, message.data, message.seq)
      } else if (message.type === 'resize') {
        resizeTerminal(sessionId, Number(message.cols), Number(message.rows))
      }
    } catch {}
  })

  const detach = () => {
    clearInterval(pingTimer)
    session.sockets.delete(socket)
  }
  socket.on('close', detach)
  socket.on('error', detach)
}

export async function pollTerminalSession(
  sessionId: string,
  since: number,
  waitMs: number,
): Promise<PollResult> {
  const session = sessions.get(sessionId)
  if (!session) {
    return { alive: false, nextSeq: since, events: [] }
  }

  session.lastActivityAt = Date.now()
  const immediate = getPollResult(session, since)
  if (immediate.events.length > 0 || !immediate.alive || waitMs <= 0) {
    return immediate
  }

  const safeWaitMs = Math.min(Math.max(waitMs, 0), 30_000)
  return await new Promise<PollResult>((resolve) => {
    const waiter: PollWaiter = {
      since: normalizeSince(since),
      resolve: (result) => resolve(result),
      timer: setTimeout(() => {
        session.waiters.delete(waiter)
        resolve(getPollResult(session, since))
      }, safeWaitMs),
    }
    session.waiters.add(waiter)

    // Catch data that may have arrived between immediate check and waiter registration.
    const afterRegister = getPollResult(session, since)
    if (afterRegister.events.length > 0 || !afterRegister.alive) {
      session.waiters.delete(waiter)
      clearTimeout(waiter.timer)
      resolve(afterRegister)
    }
  })
}

// seq lets the browser safely resend input whose request failed: a payload
// that did arrive the first time is acknowledged again but not typed twice.
export function sendTerminalInput(sessionId: string, data: string, seq?: unknown): boolean {
  const session = sessions.get(sessionId)
  if (!session || !session.alive) return false
  session.lastActivityAt = Date.now()
  if (typeof seq === 'number') {
    if (seq <= session.lastInputSeq) return true
    session.lastInputSeq = seq
  }
  session.pty.write(data)
  return true
}

export function resizeTerminal(sessionId: string, cols: number, rows: number): boolean {
  const session = sessions.get(sessionId)
  if (!session || !session.alive) return false
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return false
  session.pty.resize(Math.floor(cols), Math.floor(rows))
  return true
}

export function stopTerminalSession(sessionId: string): void {
  const session = sessions.get(sessionId)
  if (!session) return
  console.log('[HTTP-PTY] stopping', { sessionId })
  session.alive = false
  flushWaiters(session)
  closeStreams(session)
  closeSockets(session, false)
  try {
    session.pty.kill('SIGHUP')
  } catch {}
  sessions.delete(sessionId)
}
