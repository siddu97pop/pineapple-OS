import { useEffect, useRef, useState, useCallback } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { supabase } from '../lib/supabase'
import { BASE_URL, MAC_BASE_URL, MAC_DIRECT_WS_URL, MAC_WS_URL, VPS_BASE_URL, VPS_WS_URL, WS_URL } from '../lib/api'
import { TouchKeys } from './TouchKeys'
import { createTerminalSession, type TerminalSession, type TerminalStatus } from '../lib/terminalSession'

const FONT_FAMILY = 'JetBrains Mono, Fira Code, monospace'
const MAX_PENDING_OUTPUT_CHARS = 1_000_000

// xterm renders to canvas and parses colours itself, so it cannot use CSS
// variables directly. Resolve the active theme's tokens at construction time
// into legacy rgb()/rgba() strings that xterm's colour parser understands.
function triplet(name: string, fallback: string): string {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    if (v) return v.replace(/\s+/g, ',') // "124 108 255" -> "124,108,255"
  } catch {}
  return fallback
}

function buildXtermTheme() {
  const base = triplet('--c-base', '10,15,30')
  const accent = triplet('--c-accent', '14,165,233')
  const border = triplet('--c-border', '30,58,95')
  const bright = triplet('--c-accent-bright', '56,189,248')
  return {
    background: `rgb(${base})`,
    foreground: '#e2e8f0',
    cursor: `rgb(${accent})`,
    cursorAccent: `rgb(${base})`,
    selectionBackground: `rgba(${accent},0.25)`,
    black: `rgb(${base})`,
    brightBlack: `rgb(${border})`,
    red: '#f87171',
    brightRed: '#ef4444',
    green: '#4ade80',
    brightGreen: '#22c55e',
    yellow: '#fbbf24',
    brightYellow: '#f59e0b',
    blue: `rgb(${accent})`,
    brightBlue: `rgb(${bright})`,
    magenta: '#a78bfa',
    brightMagenta: '#8b5cf6',
    cyan: '#22d3ee',
    brightCyan: '#06b6d4',
    white: '#e2e8f0',
    brightWhite: '#f8fafc',
  }
}

interface TerminalProps {
  className?: string
  isActive?: boolean
  // Which machine's backend this terminal connects to.
  host?: 'vps' | 'mac'
  // Phone layout: smaller text and an on-screen key bar.
  touch?: boolean
}

export function Terminal({ className = '', isActive = true, host = 'mac', touch = false }: TerminalProps) {
  const apiBase = host === 'vps' && VPS_BASE_URL ? VPS_BASE_URL
    : host === 'mac' && MAC_BASE_URL ? MAC_BASE_URL : BASE_URL
  const wsBase = host === 'vps' && VPS_WS_URL ? VPS_WS_URL
    : host === 'mac' && MAC_WS_URL ? MAC_WS_URL : WS_URL
  const directWsBase = host === 'mac' ? MAC_DIRECT_WS_URL : undefined
  const containerRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<XTerm | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const sessionRef = useRef<TerminalSession | null>(null)
  const rafRef = useRef<number>()
  const isActiveRef = useRef(isActive)
  const pendingOutputRef = useRef<string[]>([])
  const pendingOutputCharsRef = useRef(0)
  const isUnmountedRef = useRef(false)

  const [status, setStatus] = useState<TerminalStatus>('connecting')
  const [reconnectIn, setReconnectIn] = useState(0)
  // Sticky Ctrl from the key bar: applies to the next typed character.
  const [ctrlArmed, setCtrlArmed] = useState(false)
  const ctrlArmedRef = useRef(false)

  const armCtrl = useCallback((armed: boolean) => {
    ctrlArmedRef.current = armed
    setCtrlArmed(armed)
  }, [])

  const writeOutput = useCallback((data: string) => {
    if (!isActiveRef.current) {
      pendingOutputRef.current.push(data)
      pendingOutputCharsRef.current += data.length
      while (pendingOutputCharsRef.current > MAX_PENDING_OUTPUT_CHARS && pendingOutputRef.current.length > 0) {
        const removed = pendingOutputRef.current.shift() || ''
        pendingOutputCharsRef.current -= removed.length
      }
      return
    }
    xtermRef.current?.write(data)
  }, [])

  const safeFit = useCallback(() => {
    const container = containerRef.current
    const term = xtermRef.current
    const fitAddon = fitAddonRef.current
    if (!container || !term || !fitAddon) return
    const { width, height } = container.getBoundingClientRect()
    if (width < 2 || height < 2) return
    try {
      fitAddon.fit()
      sessionRef.current?.resize()
    } catch {}
  }, [])

  // Re-fit when this tab becomes visible after being hidden.
  useEffect(() => {
    if (isActive) {
      const id = window.requestAnimationFrame(() => safeFit())
      return () => cancelAnimationFrame(id)
    }
  }, [isActive, safeFit])

  useEffect(() => {
    isActiveRef.current = isActive
    if (isActive && pendingOutputRef.current.length > 0) {
      const pending = pendingOutputRef.current.join('')
      pendingOutputRef.current = []
      pendingOutputCharsRef.current = 0
      xtermRef.current?.write(pending)
    }
  }, [isActive])

  useEffect(() => {
    if (!containerRef.current) return
    isUnmountedRef.current = false

    const term = new XTerm({
      theme: buildXtermTheme(),
      fontFamily: FONT_FAMILY,
      fontSize: touch ? 12 : 14,
      lineHeight: 1.5,
      cursorBlink: true,
      scrollback: 5000,
      // When an app has mouse tracking on (Claude Code's fullscreen mode),
      // Option-drag on macOS / Shift-drag elsewhere still makes a normal
      // browser selection.
      macOptionClickForcesSelection: true,
    })
    const fitAddon = new FitAddon()
    const webLinksAddon = new WebLinksAddon()
    term.loadAddon(fitAddon)
    term.loadAddon(webLinksAddon)
    term.open(containerRef.current)

    try {
      const webglAddon = new WebglAddon()
      webglAddon.onContextLoss(() => webglAddon.dispose())
      term.loadAddon(webglAddon)
    } catch {}

    xtermRef.current = term
    fitAddonRef.current = fitAddon

    const session = createTerminalSession({
      apiBase,
      wsBase,
      directWsBase,
      getToken: async () => (await supabase.auth.getSession()).data.session?.access_token ?? null,
      getSize: () => ({ cols: term.cols, rows: term.rows }),
      onOutput: writeOutput,
      onStatus: (next, seconds) => {
        if (isUnmountedRef.current) return
        setStatus(next)
        setReconnectIn(seconds)
      },
    })
    sessionRef.current = session

    rafRef.current = window.requestAnimationFrame(() => {
      safeFit()
    })

    // The web font loads with display=swap, so xterm can measure its cells
    // against the fallback font. Remeasure once it arrives, or the grid
    // overflows the container and the bottom rows (Claude's status line) are
    // clipped until the window is resized. xterm ignores a same-value option
    // set, hence the toggle.
    void document.fonts?.load(`${term.options.fontSize}px "JetBrains Mono"`).then(() => {
      if (isUnmountedRef.current) return
      term.options.fontFamily = 'monospace'
      term.options.fontFamily = FONT_FAMILY
      safeFit()
    }).catch(() => {})

    // Claude Code's fullscreen mode does its own mouse selection and copies it
    // with OSC 52, which xterm.js ignores by default. Write-only: a remote
    // program may set the browser clipboard but never read it.
    term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(';') + 1)
      if (!b64 || b64 === '?') return true
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
        void navigator.clipboard?.writeText(new TextDecoder().decode(bytes)).catch(() => {})
      } catch {}
      return true
    })

    const dataDisposable = term.onData((data) => {
      if (ctrlArmedRef.current && data.length === 1) {
        const code = data.toUpperCase().charCodeAt(0)
        if (code >= 64 && code <= 95) data = String.fromCharCode(code & 31)
        armCtrl(false)
      }
      session.sendInput(data)
    })

    session.connect()

    // Reattach straight away when the laptop wakes or the network returns,
    // rather than waiting for a timeout to notice.
    const handleWake = () => {
      if (document.visibilityState === 'visible') session.wake()
    }
    window.addEventListener('online', handleWake)
    document.addEventListener('visibilitychange', handleWake)

    // Closing or reloading the page ends the shell now, instead of leaving it
    // on the server until the idle timeout. A page going into the back/forward
    // cache keeps its session.
    const handlePageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) session.dispose()
    }
    window.addEventListener('pagehide', handlePageHide)

    const resizeObserver = new ResizeObserver(() => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = window.requestAnimationFrame(() => {
        safeFit()
      })
    })
    resizeObserver.observe(containerRef.current)

    let resizeDebounce: number
    const handleResize = () => {
      clearTimeout(resizeDebounce)
      resizeDebounce = window.setTimeout(() => {
        safeFit()
      }, 100)
    }
    window.addEventListener('resize', handleResize)

    return () => {
      isUnmountedRef.current = true
      resizeObserver.disconnect()
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('online', handleWake)
      document.removeEventListener('visibilitychange', handleWake)
      window.removeEventListener('pagehide', handlePageHide)
      clearTimeout(resizeDebounce)
      dataDisposable.dispose()
      sessionRef.current = null
      session.dispose()
      // xterm addons (notably @xterm/addon-webgl) can throw during teardown
      // if their internal disposal callbacks run against an already-detached
      // container — catch so one tab's dispose can't take down the whole app.
      try {
        term.dispose()
      } catch (err) {
        console.error('[Terminal] dispose error:', err)
      }
    }
  }, [])

  return (
    <div className={`relative card overflow-hidden flex flex-col ${className}`}>
      {/* Padding lives on a wrapper: FitAddon sizes the grid from the xterm
          parent's border-box height, so padding on the parent itself made
          the bottom row overflow and get clipped. */}
      <div className="relative flex-1 min-h-0">
        <div className="absolute inset-0 p-2">
          <div ref={containerRef} className="h-full w-full" />
        </div>
      </div>

      {touch && (
        <TouchKeys
          ctrlArmed={ctrlArmed}
          onCtrl={() => armCtrl(!ctrlArmedRef.current)}
          onKey={(sequence) => {
            armCtrl(false)
            sessionRef.current?.sendInput(sequence)
          }}
          applicationCursor={() => xtermRef.current?.modes.applicationCursorKeysMode ?? false}
        />
      )}

      {status === 'connecting' && (
        <div className="absolute inset-0 flex items-center justify-center bg-navy-950/80 z-10">
          <div className="flex flex-col items-center gap-3">
            <div className="w-8 h-8 rounded-full border-2 border-electric border-t-transparent animate-spin" />
            <span className="text-sm text-slate-400 font-mono">Connecting to {host === 'vps' ? 'VPS' : 'Mac'}...</span>
          </div>
        </div>
      )}

      {/* A dropped connection keeps the shell alive on the server, so the
          terminal stays visible and usable while it reattaches. */}
      {status === 'reconnecting' && (
        <div
          role="status"
          className="absolute top-2 right-3 z-10 flex items-center gap-2 rounded border border-amber-400/40 bg-navy-950/90 px-2 py-1"
        >
          <div className="w-3 h-3 rounded-full border-2 border-amber-400 border-t-transparent animate-spin" />
          <span className="text-xs text-amber-400 font-mono">Reconnecting — session kept</span>
          <button onClick={() => sessionRef.current?.retryNow()} className="btn-ghost text-xs border border-navy-600">
            Retry now
          </button>
        </div>
      )}

      {status === 'disconnected' && (
        <div className="absolute inset-0 flex items-center justify-center bg-navy-950/80 z-10">
          <div className="flex flex-col items-center gap-3">
            <span className="text-2xl">⚠</span>
            <span className="text-sm text-amber-400 font-mono">
              Shell ended — new session in {reconnectIn}s
            </span>
            <button
              onClick={() => sessionRef.current?.retryNow()}
              className="btn-ghost text-xs border border-navy-600"
            >
              Retry now
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
