/** One early reply may come from a process that is about to hand over.
 * Require the same healthy release on separate polls, including the store. */
export async function waitForRelease(url: string, matches: (version: string) => boolean, timeoutMs: number) {
  const end = performance.now() + timeoutMs
  let previous: string | undefined
  while (performance.now() < end) {
    let healthy: string | undefined
    try {
      const response = await fetch(`${url.replace(/\/$/, "")}/health`, {
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(Math.max(1, Math.min(3000, Math.ceil(end - performance.now())))),
      })
      if (response.ok) {
        const data = await response.json() as { version?: unknown; store?: { kind?: string; ok?: boolean } }
        if (typeof data?.version === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(data.version) &&
            data.store?.kind === "terrascale" && data.store.ok === true) healthy = data.version
      } else await response.body?.cancel()
    } catch { /* The listener can disappear briefly during the handover. */ }
    if (healthy && healthy === previous && performance.now() < end && matches(healthy)) return true
    previous = healthy
    const left = end - performance.now()
    if (left > 0) await Bun.sleep(Math.min(500, Math.ceil(left)))
  }
  return false
}
