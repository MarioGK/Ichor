/**
 * Small timing and readiness helpers for checks on a busy server (only Bun and Node built-ins).
 * - within: retries a wall-clock measurement across brief pauses so a single CPU spike does not fail a check.
 * - started: waits for a local server's health URL until ready, process exit, or timeout.
 */

export type WithinOptions = {
  /** "at most" (default, e.g. ms <= limit) or "at least" (e.g. fps >= limit). */
  mode?: "at most" | "at least"
  /** Maximum number of attempts (default 45). */
  tries?: number
  /** Total time budget in ms across attempts and pauses (default 15,000). */
  maxMs?: number
  /** Fixed pause in ms between retries; defaults to a brief ramp of 100..400 ms. */
  waitMs?: number
  /** Unit label for error messages (default "ms" for "at most", "fps" for "at least"). */
  unit?: string
}

const fmt = (n: number): string =>
  !Number.isFinite(n) ? String(n)
    : Number.isInteger(n) ? String(n)
      : Math.abs(n) < 10 ? n.toFixed(3) : n.toFixed(1)

/**
 * Runs `measure` until a sample keeps `limit`, waiting briefly (100..400 ms) between tries.
 * Errors thrown by `measure` itself propagate immediately and are never retried.
 */
export async function within(
  what: string,
  limit: number,
  measure: (attempt: number) => number | Promise<number>,
  opts: WithinOptions = {},
): Promise<number> {
  const mode = opts.mode ?? "at most"
  const maxTries = Math.max(1, opts.tries ?? 45)
  const maxMs = opts.maxMs ?? 15_000
  const unit = opts.unit ?? (mode === "at least" ? "fps" : "ms")
  const start = Date.now()
  let best: number | undefined
  let tried = 0

  for (let i = 0; i < maxTries; i++) {
    tried++
    const val = await measure(i)
    if (Number.isFinite(val) && (best === undefined || (mode === "at least" ? val > best : val < best))) {
      best = val
    }
    const ok = mode === "at least" ? val >= limit : val <= limit
    if (ok) return val
    if (i + 1 >= maxTries) break
    const pause = opts.waitMs ?? Math.min(400, 100 + i * 20)
    if (Date.now() - start + pause >= maxMs) break
    await Bun.sleep(pause)
  }

  throw new Error(
    `${what}: best ${fmt(best ?? Number.NaN)} ${unit} after ${tried} ${tried === 1 ? "try" : "tries"} (limit ${mode} ${fmt(limit)} ${unit})`,
  )
}

export type StartedOptions = {
  /** Maximum time to wait in ms (default 60,000). */
  maxMs?: number
  /** Poll interval in ms between health checks (default 50). */
  pollMs?: number
}

/**
 * Waits until `GET url` answers ok, up to `maxMs` (default 60 s).
 * Throws immediately if `exited` settles first, and throws clearly if time runs out.
 */
export async function started(
  url: string,
  exited: Promise<unknown>,
  opts: StartedOptions = {},
): Promise<void> {
  const maxMs = opts.maxMs ?? 60_000
  const pollMs = opts.pollMs ?? 50
  const deadline = Date.now() + maxMs
  const ac = new AbortController()
  let settled = false
  let failNow: ((err: Error) => void) | undefined

  const abortRace = new Promise<never>((_, reject) => {
    failNow = reject
  })
  abortRace.catch(() => {})

  const stopWith = (err: Error) => {
    if (settled) return
    settled = true
    ac.abort()
    failNow?.(err)
  }

  exited.then(
    code => stopWith(new Error(`Server at ${url} exited before becoming ready (code ${String(code)}).`)),
    err => stopWith(new Error(`Server at ${url} exited before becoming ready (${err instanceof Error ? err.message : String(err)}).`)),
  )

  const timer = setTimeout(() => {
    stopWith(new Error(`Server at ${url} did not become ready within ${maxMs} ms.`))
  }, maxMs)

  const sleepOrAbort = (ms: number) => new Promise<void>(resolve => {
    if (ac.signal.aborted) { resolve(); return }
    const onAbort = () => { clearTimeout(t); resolve() }
    const t = setTimeout(() => {
      ac.signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    ac.signal.addEventListener("abort", onAbort, { once: true })
  })

  const poll = async (): Promise<void> => {
    // Allow an already-settled `exited` promise to win before the first fetch.
    await Promise.resolve()
    while (!settled) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        stopWith(new Error(`Server at ${url} did not become ready within ${maxMs} ms.`))
        return
      }
      const reqAc = new AbortController()
      const onAbort = () => reqAc.abort()
      ac.signal.addEventListener("abort", onAbort, { once: true })
      const reqTimer = setTimeout(() => reqAc.abort(), Math.min(2_000, remaining))
      try {
        const res = await fetch(url, { signal: reqAc.signal })
        await res.body?.cancel().catch(() => {})
        if (res.ok && !settled) {
          settled = true
          return
        }
      } catch {} finally {
        clearTimeout(reqTimer)
        ac.signal.removeEventListener("abort", onAbort)
      }
      if (settled) return
      const wait = Math.min(pollMs, Math.max(0, deadline - Date.now()))
      if (wait <= 0) {
        stopWith(new Error(`Server at ${url} did not become ready within ${maxMs} ms.`))
        return
      }
      await sleepOrAbort(wait)
    }
  }

  try {
    await Promise.race([poll(), abortRace])
  } finally {
    settled = true
    clearTimeout(timer)
    ac.abort()
  }
}

/** Only undefined means "keep waiting". The deadline and process exit also cover a pending probe. */
export function waitForEvent<T>(
  what: string,
  exited: Promise<unknown> | undefined,
  probe: (signal: AbortSignal) => T | undefined | Promise<T | undefined>,
  { maxMs = 30_000, pollMs = 25 }: { maxMs?: number; pollMs?: number } = {},
): Promise<T> {
  const controller = new AbortController()
  const { signal } = controller
  const deadline = performance.now() + maxMs
  let pause: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise<T>((resolve, reject) => {
    const timeout = () => reject(new Error(`${what} Timed out after ${maxMs} ms.`))
    timer = setTimeout(timeout, maxMs)
    const onExit = (error: Error) => {
      if (signal.aborted) return
      reject(error)
      controller.abort()
    }
    exited?.then(
      code => onExit(new Error(`${what} Process exited (code ${String(code)}).`)),
      error => onExit(new Error(`${what} Process exited (${String(error)}).`)),
    )
    async function poll() {
      if (signal.aborted) return
      if (performance.now() >= deadline) return timeout()
      try {
        const value = await probe(signal)
        if (signal.aborted) return
        if (performance.now() >= deadline) return timeout()
        if (value !== undefined) resolve(value)
        else pause = setTimeout(poll, pollMs)
      } catch (error) {
        reject(new Error(`${what} ${String(error)}`, { cause: error }))
      }
    }
    // Let a previously exited process win before consuming a queued event.
    queueMicrotask(poll)
  }).finally(() => {
    clearTimeout(timer)
    clearTimeout(pause)
    controller.abort()
  })
}
