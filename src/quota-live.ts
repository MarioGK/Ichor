/** Reads the quota once for everybody, and sends each change to every open page. Nobody causes a reading by opening a page. */
import type { Me } from "./auth.ts"
import { isMember } from "./member.ts"
import { onSpent } from "./models.ts"
import { memberQuota } from "./quota-member.ts"
import { live, quotaNow, readQuota } from "./quota.ts"
import { running } from "./servers.ts"

/** Each reading asks every account at its provider, and those do not like to be asked often. */
const EVERY_MS = Number(process.env.QUOTA_EVERY_MS) || 2 * 60_000
/** Nobody looks and nobody works. */
const IDLE_MS = EVERY_MS * 10
/** A model reports its limit: read soon after, but not for each agent that meets the same limit. */
const SOON_MS = Math.min(3_000, EVERY_MS), APART_MS = Math.min(30_000, EVERY_MS)

type Page = { me: Me; send(text: string): void; last?: string }
const pages = new Set<Page>()
/** The owner gets the accounts as the dialog shows them, a member only how much is left. Neither gets a key: the view has none. */
const forPage = (me: Me) => JSON.stringify(me.owner ? { quota: quotaNow() } : { left: memberQuota(quotaNow()) })
function tell(p: Page) {
  if (!p.me.owner && !isMember(p.me)) return
  const text = forPage(p.me)
  if (text !== p.last) { p.last = text; p.send(text) }
}
const all = () => { for (const p of pages) try { tell(p) } catch (e) { console.error("A page missed the quota", e) } }

/** A page listens from now on. What there is, it asks for when it opens the dialog. */
export function hearQuota(me: Me, send: (text: string) => void) {
  const p: Page = { me, send }
  pages.add(p)
  return () => { pages.delete(p) }
}

let soon = false, wake = () => {}
export async function quotas(): Promise<never> {
  live.on = true
  live.changed = all
  onSpent(() => { soon = true; wake() })
  let last = 0
  for (;;) {
    const now = Date.now(), v = quotaNow()
    last = Math.max(last, v.tried ?? 0, v.at ?? 0)
    const wait = soon ? Math.max(last + APART_MS - now, 0) : last + (pages.size || running().length ? EVERY_MS : IDLE_MS) - now
    if (v.connected && wait <= 0) {
      if (soon) await Bun.sleep(SOON_MS)
      soon = false
      last = Date.now()
      await readQuota().catch(e => console.error("The quota could not be read:", e instanceof Error ? e.message : e))
    } else await Promise.race([Bun.sleep(Math.min(Math.max(wait, 200), 5_000)), new Promise<void>(done => { wake = done })])
  }
}
