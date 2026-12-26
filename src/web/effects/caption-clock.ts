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

export function captionQueue<T>(render: (rows: readonly T[]) => void, clock = browserClock) {
  type Row = { value: T; left: number }
  let rows: Row[] = [], visible = 0, limit = 0, since = 0
  let cancel: (() => void) | undefined

  function update(change?: () => void) {
    cancel?.()
    cancel = undefined
    const elapsed = clock.now() - since
    for (let i = 0; i < visible; i++) rows[i]!.left -= elapsed
    rows = rows.filter(row => row.left > 0)
    change?.()
    visible = Math.min(limit, rows.length)
    const shown = rows.slice(0, visible)
    render(shown.map(row => row.value))
    since = clock.now()
    if (visible) cancel = clock.after(Math.min(...shown.map(row => row.left)), () => update())
  }

  return {
    push(value: T, ms: number) { update(() => rows.push({ value, left: ms })) },
    capacity(n: number) { if (n !== limit) update(() => { limit = n }) },
    retain(keep: (value: T) => boolean) {
      if (rows.some(row => !keep(row.value))) update(() => { rows = rows.filter(row => keep(row.value)) })
    },
    clear() { update(() => { rows = [] }) },
  }
}
