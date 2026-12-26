/** Reads Ichor's own container CPU and memory once every 2 seconds while pages listen, and sends it to owners and members. */
import type { Me } from "./auth.ts"
import { isMember } from "./member.ts"
import { ownName, readOwnUse, type OwnSample, type OwnUse } from "./own-use.ts"

export { ownName }

const EVERY_MS = Math.max(200, Number(process.env.ICHOR_OWN_EVERY_MS) || 2_000)

type Page = { me: Me; send(text: string): void }
const pages = new Set<Page>()
let timer: ReturnType<typeof setInterval> | undefined
let sample: OwnSample | undefined
let last: OwnUse | undefined

const maySee = (me: Me) => me.owner || isMember(me)

function tell(p: Page, text: string) {
  if (!maySee(p.me)) return
  try {
    p.send(text)
  } catch (e) {
    console.error("A page missed own use", e)
  }
}

function tick() {
  try {
    let any = false
    for (const p of pages) if (maySee(p.me)) { any = true; break }
    if (!any) return
    // First tick after nobody listened has no earlier sample, so busy is left out until the next tick.
    const next = readOwnUse({ prev: sample })
    if (!next) return
    sample = next.sample
    last = next.use
    const text = JSON.stringify({ own: next.use })
    for (const p of pages) tell(p, text)
  } catch (e) {
    console.error("Own use could not be read:", e instanceof Error ? e.message : e)
  }
}

/** A page listens for Ichor's own CPU and memory. Starts one shared timer only while somebody listens. */
export function hearOwn(me: Me, send: (text: string) => void) {
  const p: Page = { me, send }
  pages.add(p)
  if (!timer) {
    tick()
    timer = setInterval(tick, EVERY_MS)
    if (typeof timer === "object") (timer as { unref?(): void }).unref?.()
  } else if (last) {
    tell(p, JSON.stringify({ own: last }))
  }
  return () => {
    pages.delete(p)
    if (!pages.size && timer) {
      clearInterval(timer)
      timer = undefined
      sample = undefined
      last = undefined
    }
  }
}
