/** Only mounted, foreground rows spend reading time. Scene scheduling never waits here. */
export type CaptionClock = {
  now(): number
  after(ms: number, wake: () => void): () => void
}

const browserClock: CaptionClock = {
  now: () => performance.now(),
  after(ms, wake) {
    const id = setTimeout(wake, Math.ceil(ms))
    return () => clearTimeout(id)
  },
}

export type CaptionPhase = {
  id: number
  elapsedMs: number
  folded: boolean
  expanded: boolean
  paused: boolean
}

const foldMs = 4000

export function captionQueue<T>(
  render: (rows: readonly T[], header?: CaptionPhase & { value: T }) => void,
  clock = browserClock,
  headerFor?: (value: T) => boolean,
  eligible?: (value: T) => boolean,
) {
  type Row = { id: number; value: T; duration: number; elapsed: number; expanded: boolean }
  let rows: Row[] = [], running: Row[] = []
  let sequence = 0, limit = 0, since = 0
  let cancel: (() => void) | undefined

  function update(change?: () => void) {
    cancel?.()
    cancel = undefined
    const elapsed = clock.now() - since
    for (const row of running) row.elapsed += elapsed
    change?.()
    if (eligible) rows = rows.filter(row => eligible(row.value))

    // Only the single-row chat presenter can keep a finished occurrence.
    // Once its allowance is spent, a new arrival replaces it immediately.
    const first = rows[0]
    const keep = first && headerFor?.(first.value) && (rows.length === 1 || first.expanded)
    rows = rows.filter(row => row.elapsed < row.duration || (row === first && keep))
    const head = rows[0]
    const header = head && headerFor?.(head.value) ? head : undefined
    if (head && !header) head.expanded = false
    running = header ? (limit && !header.expanded ? [header] : []) : rows.slice(0, limit)
    since = clock.now()
    let delay = Infinity
    if (header && running.length) {
      if (header.elapsed < foldMs) delay = foldMs - header.elapsed
      else if (rows.length > 1) delay = header.duration - header.elapsed
    } else if (!header) {
      for (const row of running) delay = Math.min(delay, row.duration - row.elapsed)
    }
    if (Number.isFinite(delay)) cancel = clock.after(delay, () => update())
    render(header ? [] : running.map(row => row.value), header && {
      value: header.value, id: header.id, elapsedMs: header.elapsed,
      folded: header.elapsed >= foldMs, expanded: header.expanded, paused: !limit || header.expanded,
    })
  }

  return {
    push(value: T, ms: number) {
      update(() => rows.push({ value, id: ++sequence, duration: ms, elapsed: 0, expanded: false }))
    },
    capacity(n: number) { if (n !== limit) update(() => { limit = n }) },
    refresh() { update() },
    dismiss(id: number) {
      if (rows[0]?.id === id) update(() => { rows.shift() })
    },
    expand(id: number, expanded: boolean) {
      const head = rows[0]
      if (head?.id === id && headerFor?.(head.value)) update(() => { head.expanded = expanded })
    },
    retain(keep: (value: T) => boolean) {
      if (rows.some(row => !keep(row.value))) update(() => { rows = rows.filter(row => keep(row.value)) })
    },
    clear() { update(() => { rows = [] }) },
  }
}
