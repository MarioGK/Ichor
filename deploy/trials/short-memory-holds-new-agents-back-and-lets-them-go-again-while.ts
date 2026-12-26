/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { quests, syncServerLoads, finishFakeThread, scenario, world } from "../trial-kit.ts"

await scenario("short memory holds new agents back and lets them go again, while thirty that write hold nobody", async c => {
  const p = c.project({ push: "alone" })
  // Thirty parts of one plan start at once. All cores are at work, and that holds nobody back.
  world.customLoad = () => ({ at: Date.now(), online: true, cores: 4, load1: 40, freeGb: 24, totalGb: 32, diskGb: 100 })
  syncServerLoads()
  const writing = new Map<string, Turn>()
  const part = (n: number) => ({ n, title: `Part ${n}`, brief: `Write p${n}.txt`, role: "builder", done_means: "ok", proof: [{ run: `test -f p${n}.txt`, before: true }], files: [`p${n}.txt`], after: [] })
  const secondThreads = new Set<string>()
  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Second fifteen")) secondThreads.add(t.thread)
      return json({ summary: "Many parts.", hard: 2, tasks: Array.from({ length: 15 }, (_, i) => part(i + 1 + (secondThreads.has(t.thread) ? 15 : 0))), tests: ["ok"], ask: false })
    },
    builder: t => {
      need(/install packages, compile/.test(t.message), "A writing agent is told not to compile.")
      writing.set(/Part (\d+)/.exec(t.title)![1]!, t)
      return { status: "running", text: "" }
    },
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  const q1 = c.post(p, { title: "First fifteen", goal: "First fifteen files" }), q2 = c.post(p, { title: "Second fifteen", goal: "Second fifteen files" })
  await c.waitUntil("thirty parts are written at the same time", () => writing.size === 30
    && [q1, q2].flatMap(q => c.tasks(q.id)).filter(t => t.state === "running" && t.run && !t.run.ended).length === 30)
  for (const [n, t] of writing) {
    t.write(`p${n}.txt`, "ok\n")
    t.ship(`Part ${n}`)
    finishFakeThread(t.thread, json({ done: true, summary: `Wrote p${n}.txt` }))
  }
  for (const q of [q1, q2]) await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)

  // Memory is really short on every server: the next one waits and says why, and starts by itself when some is free.
  world.customLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 4.2, totalGb: 32, diskGb: 100 })
  syncServerLoads()
  c.agent(byRole({
    leader: json({ summary: "One.", hard: 1, tasks: [part(99)], tests: ["ok"], ask: false }),
    builder: t => { t.write("p99.txt", "ok\n"); t.ship("Part 99"); return json({ done: true, summary: "Wrote it" }) },
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  const q3 = c.post(p, { title: "Short memory", goal: "p99.txt exists" })
  const held = await c.waitFor(q3.id, x => /short of memory/.test(x.why ?? ""))
  need(held.state === "planning" && !held.leader, `Nothing may start with short memory, got ${held.state}.`)
  let saves = 0
  const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q3.id) saves++ })
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
  off()
  need(saves === 0, `Waiting must not write again and again, saw ${saves}.`)
  world.customLoad = undefined
  syncServerLoads()
  await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned)
})
