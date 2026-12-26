/** On 26 December 2026 an update of T3 Code made one server refuse the repository, and 17 quests ended by it. */
import { rmSync, writeFileSync } from "node:fs"
import { illTiming } from "../../src/ill.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, t3Home } from "../trial-kit.ts"

await scenario("a server that cannot get the repository ends no quest, and work goes on by itself", async c => {
  const p = c.project({ push: "alone" }), first = illTiming.firstMs
  illTiming.firstMs = 300
  c.agent(byRole({
    leader: json({ summary: "One.", hard: 1, tasks: [{ n: 1, title: "Write it", brief: "Write it.txt", role: "builder", done_means: "ok", files: ["it.txt"], after: [] }], tests: ["ok"], ask: false }),
    builder: t => { t.write("it.txt", "ok\n"); t.ship("Write it"); return json({ done: true, summary: "Wrote it" }) },
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  writeFileSync(`${t3Home}/refuses`, "")
  try {
    const q = c.post(p, { title: "Through the night", goal: "it.txt" })
    const ill = () => c.store.all("server").find(s => s.ill?.[p.id])?.ill?.[p.id]
    await c.waitUntil("the server is closed for this workspace", () => (ill()?.n ?? 0) >= 4)
    const waits = c.store.get("quest", q.id)!
    need(waits.state === "planning" && !waits.tries && /tried again by itself|another server/.test(waits.why ?? ""), `It must wait and lose nothing: ${waits.state} ${waits.tries} ${waits.why}`)
    need(ill()!.why.includes("something new"), `The owner must read why: ${ill()!.why}`)
    rmSync(`${t3Home}/refuses`)
    await c.waitFor(q.id, x => x.state === "delivered")
    // Delivery needs one healthy server. The others retry on their own clocks.
    await c.waitUntil("all refusing servers recovered", () => !ill())
    need(!ill(), "The server works again.")
  } finally { rmSync(`${t3Home}/refuses`, { force: true }); illTiming.firstMs = first }
})
