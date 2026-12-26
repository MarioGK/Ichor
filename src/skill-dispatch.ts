/** Keep acceptance wakes separate from periodic library, reconnect and retry work. */
export function skillDispatch() {
  const inFlight = new Set<string>()
  const pending = new Set<string>()
  let dispatch: ((id: string) => void) | undefined

  function wake(id: string) {
    if (!dispatch || pending.has(id)) return
    pending.add(id)
    queueMicrotask(() => {
      if (!inFlight.has(id) && pending.delete(id)) dispatch?.(id)
    })
  }

  return {
    wake,
    busy: (id: string) => inFlight.has(id),
    started(id: string) {
      inFlight.add(id)
      pending.delete(id)
    },
    finished(id: string) {
      inFlight.delete(id)
      // A wake that found this server busy stays pending until its current operation finishes.
      if (pending.delete(id)) wake(id)
    },
    async run(one: (id: string) => void, tick: () => void, interval: () => number, signal?: AbortSignal) {
      dispatch = one
      try {
        while (!signal?.aborted) {
          tick()
          await new Promise<void>(resolve => {
            if (signal?.aborted) return resolve()
            const timer = setTimeout(done, interval())
            function done() {
              clearTimeout(timer)
              signal?.removeEventListener("abort", done)
              resolve()
            }
            signal?.addEventListener("abort", done, { once: true })
          })
        }
      } finally {
        pending.clear()
        dispatch = undefined
      }
    },
  }
}
