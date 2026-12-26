/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { trying, scenario } from "../trial-kit.ts"
import { livePage } from "../trial-help.ts"

await scenario("live page: a small fault stays live and becomes one repair, slowness is nothing, and an old fault is not blamed", async c => {
  const L = livePage(c, true, { what: "board", saw: "The quest board did not show quests or its empty state." })
  const bad = c.post(L.p, { title: "A bad one", goal: "bad.txt is there" })
  await c.waitFor(bad.id, x => x.state === "delivered")
  need(c.mainFile(L.p, "bad.txt") === "broken\n", "A small fault must stay live.")
  await c.waitUntil("one repair", () => c.store.all("quest").some(q => q.project === L.p.id && q.title === "Repair what broke on the live page"))
  const next = c.post(L.p, { title: "The other one", goal: "other.txt is there" })
  await c.waitFor(next.id, x => x.state === "delivered")
  need(c.store.all("quest").filter(q => q.project === L.p.id && q.title === "Repair what broke on the live page").length === 1, "An old fault must not be blamed on the next quest.")
  trying.page = async () => ({ at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "ok" }, { what: "signin", ok: false, saw: "The signed-in page did not open in time." }] })
  const slow = c.post(L.p, { title: "A good one", goal: "good.txt is there" })
  await c.waitFor(slow.id, x => x.state === "delivered")
  need(c.store.all("quest").filter(q => q.project === L.p.id).length === 4 && c.mainFile(L.p, "good.txt") === "fine\n", "A slow page is no fault.")
})
