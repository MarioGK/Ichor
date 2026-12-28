/** Reads Ichor's own container CPU and memory once every 2 seconds while pages watch servers, and sends it to owners and members. */
import type { Me } from "./auth.ts"
import { isMember } from "./member.ts"
import { ownName, readOwnUse, type OwnSample, type OwnUse } from "./own-use.ts"
import { broadcastOwn, onServerWatchersChange, serverWatcherCount } from "./shared.ts"

export { ownName }

const EVERY_MS = Math.max(200, Number(process.env.ICHOR_OWN_EVERY_MS) || 2_000)

type Page = { me: Me; send(text: string): void }
const pages = new Set<Page>()
let timer: ReturnType<typeof setInterval> | undefined
let sample: OwnSample | undefined
let last: OwnUse | undefined

const maySee = (me: Me) => me.owner || isMember(me)

/** Latest container usage reading, if any watcher or listener is active. */
export const latestOwn = (): OwnUse | undefined => last

function tell(p: Page, text: string) {
  if (!maySee(p.me)) return
  try {
    p.send(text)
  } catch (e) {
    console.error("A page missed own use", e)
  }
}

function hasAnyPage(): boolean {
  for (const p of pages) if (maySee(p.me)) return true
  return false
}

function hasSubscribers(): boolean {
  return hasAnyPage() || serverWatcherCount() > 0
}

function readNext(): OwnUse | undefined {
  // First tick after nobody listened has no earlier sample, so busy is left out until the next tick.
  const next = readOwnUse({ prev: sample })
  if (!next) return undefined
  sample = next.sample
  last = next.use
  return next.use
}

function tick() {
  try {
    const anyPage = hasAnyPage()
    const watchers = serverWatcherCount()
    if (!anyPage && !watchers) return stopIfIdle()
    const use = readNext()
    if (!use) return
    if (anyPage) {
      const text = JSON.stringify({ own: use })
      for (const p of pages) tell(p, text)
    }
    if (watchers > 0) broadcastOwn(use)
  } catch (e) {
    console.error("Own use could not be read:", e instanceof Error ? e.message : e)
  }
}

function ensureTimer(immediateBroadcast: boolean) {
  if (timer) return
  if (immediateBroadcast) tick()
  else if (!last) {
    try { readNext() } catch (e) { console.error("Own use could not be read:", e instanceof Error ? e.message : e) }
  }
  timer = setInterval(tick, EVERY_MS)
  if (typeof timer === "object") (timer as { unref?(): void }).unref?.()
}

function stopIfIdle() {
  if (hasSubscribers() || !timer) return
  clearInterval(timer)
  timer = undefined
  sample = undefined
  last = undefined
}

onServerWatchersChange(count => {
  if (count > 0) ensureTimer(false)
  else stopIfIdle()
})

/** A page listens directly for Ichor's own CPU and memory. Starts one shared timer only while somebody listens. */
export function hearOwn(me: Me, send: (text: string) => void) {
  const p: Page = { me, send }
  pages.add(p)
  if (!timer) {
    ensureTimer(true)
  } else if (last) {
    tell(p, JSON.stringify({ own: last }))
  }
  return () => {
    pages.delete(p)
    stopIfIdle()
  }
}
