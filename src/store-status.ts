/** Greeting and updates share one queue state. The grace period delays only the
 * visible warning. Neither a quick retry nor a new connection implies success. */
export type StoreStatus = { kind: string; ok: boolean; checking?: true; why?: string }
const grace = 3_000
const clock = {
  now: () => performance.now(),
  alarm(ms: number, run: () => void) {
    const timer = setTimeout(run, Math.ceil(ms))
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

export function createStoreStatus(time = clock) {
  let current: StoreStatus = { kind: "memory", ok: true }
  let deadline: number | undefined, cancel: (() => void) | undefined
  let changed: ((ownerOnly: boolean) => void) | undefined

  function observe({ kind, ok, why }: StoreStatus) {
    let checking = false
    if (ok) {
      cancel?.()
      cancel = undefined
      deadline = undefined
      why = undefined
    } else {
      const now = time.now()
      deadline ??= now + grace
      checking = now < deadline
      if (checking && !cancel) {
        const clear = time.alarm(deadline - now, () => {
          if (clear !== cancel) return
          cancel = undefined
          observe(current) // A timer can fire early.
        })
        cancel = clear
      }
    }
    const ownerOnly = current.kind === kind && current.ok === ok && !!current.checking === checking
    if (ownerOnly && current.why === why) return
    current = { kind, ok, ...(checking && { checking: true }), ...(why && { why }) }
    changed?.(ownerOnly)
  }

  return {
    observe,
    read(owner: boolean): StoreStatus {
      const { kind, ok, checking, why } = current
      return { kind, ok, ...(checking && { checking }), ...(owner && why && { why }) }
    },
    listen(fn: (ownerOnly: boolean) => void) { changed = fn },
  }
}

export const storeStatus = createStoreStatus()
export const observeStoreStatus = storeStatus.observe
