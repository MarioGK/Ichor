/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { trying, scenario } from "../trial-kit.ts"
import { livePage } from "../trial-help.ts"

await scenario("live page: two in a row stop going live by itself, and a version that does not start is taken back too", async c => {
  const L = livePage(c, true, { what: "page", saw: "The page stayed empty." })
  c.store.save("project", { ...c.store.get("project", L.p.id)!, backs: [7] })
  const at = c.mainCommit(L.p)
  c.probe.running = async () => ({ commit: at })
  trying.failed = () => "The new version did not start, so the one before runs on."
  const bad = c.post(L.p, { title: "A bad one", goal: "bad.txt is there" })
  await c.waitUntil("it is taken back", () => (c.store.get("quest", bad.id)?.events ?? []).some(e => e.what === "back" && e.why?.includes("did not start")))
  await c.waitUntil("nothing goes live by itself", () => c.store.get("project", L.p.id)?.push === "ask")
  need(L.said("Two quests in a row"), "The owner must be told.")
})
