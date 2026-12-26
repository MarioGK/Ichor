/** A Leader that takes too long is replaced, and the next one is told what it had found. Quest 83 of 25 December 2026 lost all of it. */
import { HOUR } from "../../src/clock.ts"
import type { Trial, Turn } from "../trial.ts"

export default async ({ scenario, json, byRole, ...kit }: Trial) => {
  const need: Trial["need"] = kit.need
  await scenario("a Leader far over its time hands on what it has found", async c => {
    const p = c.project({ push: "alone" }), seen: Turn[] = [], was = HOUR.plan
    c.agent(byRole({
      leader: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        seen.push(t)
        if (seen.length === 1) return { status: "running", text: "The table is only made in the background, so the check has to wait for it." }
        return json({ summary: "One.", hard: 1, tests: ["ok"], ask: false, tasks: [{ n: 1, title: "Write it", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] }] })
      },
      builder: t => { t.write("a.txt", "ok\n"); t.ship("Write a.txt"); return json({ done: true, summary: "Wrote it" }) },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    try {
      const q = c.post(p, { title: "Slow Leader", goal: "a.txt" })
      await c.waitUntil("the first one plans", () => seen.length === 1 && c.store.get("quest", q.id)?.leader)
      HOUR.plan = 1
      await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
      need(/never build, start or test anything/i.test(seen[0]!.message), "A Leader is told to build and test nothing.")
      need(seen.length === 2 && seen[1]!.thread !== seen[0]!.thread, `One other Leader plans (${seen.length}).`)
      need(!seen[0]!.message.includes("An earlier Leader") && seen[1]!.message.includes("An earlier Leader") && seen[1]!.message.includes("only made in the background"), `The next one knows what was found:\n${seen[1]!.message.slice(0, 1_500)}`)
    } finally { HOUR.plan = was }
  })
}
