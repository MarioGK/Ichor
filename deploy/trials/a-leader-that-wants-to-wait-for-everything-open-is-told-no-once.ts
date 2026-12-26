/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("a Leader that wants to wait for everything open is told no once, and plans", async c => {
  const p = c.project({ push: "alone" }), others: number[] = []
  let asked = 0, told = ""
  c.agent(byRole({
    leader: t => {
      if (!t.title.includes("Afraid")) return { status: "running", text: "" }
      if (!asked++) return json({ waits: others })
      told = t.message
      return json({ summary: "It goes at once.", hard: 1, tasks: [{ n: 1, title: "Brave", brief: "Write brave.txt", role: "builder", done_means: "ok", files: ["brave.txt"], after: [] }], tests: ["ok"], ask: false })
    },
    builder: t => { t.write("brave.txt", "ok\n"); t.ship("Brave"); return json({ done: true, summary: "Brave" }) },
    check: passCheck,
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  for (const n of [1, 2, 3, 4]) others.push(c.post(p, { title: `Open ${n}`, goal: `Open ${n}` }).n)
  await c.waitUntil("four are open", () => others.every(n => !!c.store.all("quest").find(x => x.n === n)?.leader))
  const q = c.post(p, { title: "Afraid", goal: "Afraid of a join" })
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(!done.after?.length && asked === 2, `It must not wait: ${JSON.stringify(done.after)} asked ${asked}`)
  need(others.some(n => told.includes(String(n))), `It must hear that nobody waits:\n${told}`)
})
