/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { scenario } from "../trial-kit.ts"
import { livePage } from "../trial-help.ts"

await scenario("live page: two that went live together are taken back, and only the broken one is held", async c => {
  const L = livePage(c, true, { what: "page", saw: "The page stayed empty." })
  c.store.save("project", { ...c.store.get("project", L.p.id)!, push: "ask" })
  const bad = c.post(L.p, { title: "A bad one", goal: "bad.txt is there" }), other = c.post(L.p, { title: "The other one", goal: "other.txt is there" })
  await c.waitFor(bad.id, x => x.state === "push?"); await c.waitFor(other.id, x => x.state === "push?")
  c.store.save("project", { ...c.store.get("project", L.p.id)!, push: "alone" })
  c.act(c.store.get("quest", bad.id)!, "push"); c.act(c.store.get("quest", other.id)!, "push")
  await c.waitFor(other.id, x => x.state === "delivered" || x.state === "push?")
  if (c.store.get("quest", other.id)!.state === "push?") c.act(c.store.get("quest", other.id)!, "push")
  await c.waitFor(other.id, x => x.state === "delivered")
  need(c.mainFile(L.p, "other.txt") === "fine\n", "The good one must be live.")
  await c.waitFor(bad.id, x => { if (x.state === "push?") c.act(x, "push"); return x.state === "delivered" })
  need(c.mainFile(L.p, "bad.txt") === "mended\n", "The broken one must go live repaired.")
})
