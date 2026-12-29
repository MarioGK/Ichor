import { all, automationPaused, get, manualOnly } from "../store.ts"
import { recoverQuestThreads } from "../thread-pending.ts"

const delays = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000]

/** A missing reply is not a reason to submit again. Ask only about saved
 * intents, even when a later listing already omits the settled thread. */
export function settlementRecovery(reopened: (thread: string) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false, running = false, attempt = 0, pendingAdded = false
  const enabled = () => !stopped && !automationPaused && !manualOnly && !!get("schedule", "threads")?.on
  const needed = (worker?: string) => enabled() && all("routine").some(r => r.lifecyclePending?.some(item => {
    if (worker && item.server !== worker) return false
    const s = get("server", item.server)
    return s?.on && !s.rented && !s.agent?.revoked && s.load?.online !== false
  }))
  function cancel() {
    clearTimeout(timer)
    timer = undefined
  }
  function schedule() {
    if (running || timer || !needed()) return
    const delay = delays[attempt] ?? 300_000
    if (attempt < delays.length) attempt++
    timer = setTimeout(verify, delay)
    timer.unref()
  }
  async function verify() {
    timer = undefined
    if (running || !needed()) return
    running = true
    try {
      await recoverQuestThreads(thread => { if (enabled()) reopened(thread) }, enabled)
    } catch (error) {
      console.error("Quest thread confirmation", error)
    } finally {
      running = false
      if (pendingAdded) {
        pendingAdded = false
        attempt = 0
      }
      schedule()
    }
  }
  return {
    // A new intent normally disappears before the first timeout. Coalesce
    // a whole burst and keep the backoff when only part of it is confirmed.
    changed(added: boolean) {
      if (running) {
        if (added) pendingAdded = true
        return
      }
      if (timer && attempt <= 1 && added) return
      if (!added && !needed()) { cancel(); attempt = 0; return }
      if (added && attempt > 1) { cancel(); attempt = 0 }
      schedule()
    },
    resume(worker?: string) {
      if (worker && !needed(worker)) return
      cancel()
      attempt = 0
      if (!running && needed()) void verify()
    },
    stop() { stopped = true; cancel() },
  }
}
