// Keys that phone keyboards lack, shown under the terminal on touch layouts.

interface TouchKeysProps {
  ctrlArmed: boolean
  onCtrl: () => void
  onKey: (sequence: string) => void
  // Full-screen apps ask for a different arrow-key encoding.
  applicationCursor: () => boolean
}

const KEYS: { label: string; name: string; seq?: string; arrow?: string; ctrl?: boolean }[] = [
  { label: 'esc', name: 'Escape', seq: '\x1b' },
  { label: 'tab', name: 'Tab', seq: '\t' },
  { label: '⇧tab', name: 'Shift Tab', seq: '\x1b[Z' },
  { label: 'ctrl', name: 'Control', ctrl: true },
  { label: 'pgup', name: 'Page up', seq: '\x1b[5~' },
  { label: 'pgdn', name: 'Page down', seq: '\x1b[6~' },
  { label: '^C', name: 'Control C', seq: '\x03' },
  { label: '←', name: 'Left arrow', arrow: 'D' },
  { label: '↓', name: 'Down arrow', arrow: 'B' },
  { label: '↑', name: 'Up arrow', arrow: 'A' },
  { label: '→', name: 'Right arrow', arrow: 'C' },
  { label: '⏎', name: 'Enter', seq: '\r' },
]

export function TouchKeys({ ctrlArmed, onCtrl, onKey, applicationCursor }: TouchKeysProps) {
  return (
    <div className="grid grid-cols-6 gap-1 p-1 flex-shrink-0 border-t border-navy-600/50">
      {KEYS.map(key => (
        <button
          key={key.name}
          type="button"
          aria-label={key.name}
          aria-pressed={key.ctrl ? ctrlArmed : undefined}
          // Keeps focus on the terminal, so the keyboard stays open.
          onPointerDown={e => e.preventDefault()}
          onClick={() => {
            if (key.ctrl) onCtrl()
            else if (key.arrow) onKey(`\x1b${applicationCursor() ? 'O' : '['}${key.arrow}`)
            else onKey(key.seq!)
          }}
          className="h-11 rounded border border-navy-600 text-xs font-mono select-none active:bg-navy-700"
          style={{
            color: key.ctrl && ctrlArmed ? 'rgb(var(--c-accent))' : 'rgb(var(--c-muted))',
            background: key.ctrl && ctrlArmed ? 'rgb(var(--c-accent) / 0.16)' : undefined,
          }}
        >
          {key.label}
        </button>
      ))}
    </div>
  )
}
