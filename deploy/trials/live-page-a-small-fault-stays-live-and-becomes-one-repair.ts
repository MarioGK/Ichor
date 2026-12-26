/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { trying, scenario } from "../trial-kit.ts"
import { livePage } from "../trial-help.ts"

await scenario("live page: a small fault stays live and is reported once, slowness is nothing, and an old fault is not blamed", async c => {
  const L = livePage(c, true, { what: "board", saw: "The quest board did not show quests or its empty state." })
  const bad = c.post(L.p, { title: "A bad one", goal: "bad.txt is there" })
  await c.waitFor(bad.id, x => x.state === "delivered")
  need(c.mainFile(L.p, "bad.txt") === "broken\n", "A small fault must stay live.")
  const notices = () => c.store.all("message").filter(m => m.project === L.p.id && m.text.includes("The quest board did not show"))
  await c.waitUntil("one notice", () => notices().length === 1)
  need(!notices()[0]!.note && notices()[0]!.ownerOnly, "An observation is private and cannot start a quest.")
  const next = c.post(L.p, { title: "The other one", goal: "other.txt is there" })
  await c.waitFor(next.id, x => x.state === "delivered")
  need(notices().length === 1, "An old fault must not be blamed on the next quest.")
  trying.page = async () => ({ at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "ok" }, { what: "signin", ok: false, saw: "The signed-in page did not open in time." }] })
  const slow = c.post(L.p, { title: "A good one", goal: "good.txt is there" })
  await c.waitFor(slow.id, x => x.state === "delivered")
  need(c.store.all("quest").filter(q => q.project === L.p.id).length === 3 && c.mainFile(L.p, "good.txt") === "fine\n", "A slow page is no fault.")
})
