/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Load, Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { quests, serversMod, statusMod, syncServerLoads, finishFakeThread, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("seven quests without shared files while no more agents fit: six begin, seventh waits for a free place and starts when one ends", async c => {
  // 2 servers x 5.9 GB free (least = 4 GB, 0.6 GB/agent): 3 agents/server -> memHead = 0.1 > 0 (shopFits), agentsFit = 0.
  // Subtract aged (>=59.5s) running agents from freeGb too so the 6-agent cap stays exact even past WARMING_MS.
  world.customLoadOf = (id: string): Load => {
    const old = serversMod.running(id).filter(r => Date.now() - r.started >= 59_500).length
    return { at: Date.now(), online: true, cores: 6, load1: 0, freeGb: Math.max(4.1, 5.9 - old * 0.6), totalGb: 32, diskGb: 100 }
  }
  syncServerLoads()

  try {
    const seed: Record<string, string> = {}
    for (let i = 1; i <= 7; i++) seed[`src/f${i}.ts`] = "0\n"
    const p = c.project({ push: "alone" }, seed)

    const held = new Map<number, Turn>()
    const started = new Set<number>()
    const finishHeld = (idx: number) => {
      const t = held.get(idx)
      if (!t) return
      held.delete(idx)
      t.write(`src/f${idx}.ts`, `done-${idx}\n`)
      t.ship(`place ${idx}`)
      finishFakeThread(t.thread, json({ done: true, summary: `done ${idx}`, checks: [{ what: "ok", passed: true, saw: "ok" }] }))
    }

    c.agent(byRole({
      leader: t => {
        const m = /Place quest (\d+)/.exec(t.title)
        const idx = Number(m?.[1] ?? 0)
        return json({
          summary: `Place quest ${idx}.`,
          hard: 2,
          tasks: [{ n: 1, title: `PlaceTask ${idx}`, brief: `Write src/f${idx}.ts`, role: "builder", done_means: "ok", files: [`src/f${idx}.ts`], after: [] }],
          tests: ["ok"],
          ask: true,
        })
      },
      builder: t => {
        const m = /PlaceTask (\d+)/.exec(t.title)
        const idx = Number(m?.[1] ?? 0)
        started.add(idx)
        if (idx <= 6) {
          held.set(idx, t)
          return { status: "running", text: "" }
        }
        t.write(`src/f${idx}.ts`, `done-${idx}\n`)
        t.ship(`place ${idx}`)
        return json({ done: true, summary: `done ${idx}`, checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // Plan all 7 with ask:true so all Leaders finish before any builder starts.
    const qs: Quest[] = []
    for (let i = 1; i <= 7; i++) {
      qs.push(c.post(p, { title: `Place quest ${i}`, goal: `Place quest ${i} writes src/f${i}.ts` }))
    }
    for (const q of qs) await c.waitFor(q.id, x => x.state === "asking", 45_000)

    // Press Go on all 7 in order (distinct `at` timestamps from post order).
    for (const q of qs) c.act(c.store.get("quest", q.id)!, "go")

    // Six must begin and start their builders; the seventh must wait with exact WAIT_PLACE.
    await c.waitUntil(
      "six builders active with saved runs",
      () => started.size === 6 && qs.slice(0, 6).every(q => c.tasks(q.id).some(t => t.state === "running" && !!t.run && !t.run.ended)),
      45_000,
    )
    const q7 = await c.waitFor(qs[6]!.id, x => x.state === "working" && x.why === statusMod.WAIT_PLACE, 15_000)
    need(!started.has(7), "Seventh quest must not start while 6 run and no more agents fit.")
    need(q7.why === statusMod.WAIT_PLACE, `Unexpected q7 why: ${q7.why}`)
    const q7Tasks = c.tasks(q7.id)
    const st7 = statusMod.say(q7, q7Tasks)
    need(st7.now === statusMod.WAIT_PLACE && st7.you === "You have nothing to do." && st7.group === "wait", `Unexpected q7 status: ${JSON.stringify(st7)}`)
    need(statusMod.taskSay(q7Tasks[0]!, q7, q7Tasks).waits === statusMod.WAIT_PLACE, `Unexpected q7 task waits: ${JSON.stringify(statusMod.taskSay(q7Tasks[0]!, q7, q7Tasks))}`)
    need(q7.events?.some(e => e.what === "waits" && e.cause === "room"), "q7 must record waits(room) event.")

    // Repeated ticks while waiting for a place must not save q7 again.
    let extraSaves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q7.id) extraSaves++ })
    for (let i = 0; i < 4; i++) { syncServerLoads(); quests.tick(); await Bun.sleep(25) }
    off()
    need(extraSaves === 0 && !started.has(7), `Expected 0 extra saves and q7 still waiting, got saves=${extraSaves} started7=${started.has(7)}.`)

    // End one running quest -> q7 must start by itself without anybody pressing anything.
    finishHeld(1)
    await c.waitFor(qs[0]!.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitUntil("seventh quest starts by itself once a place opens", () => started.has(7), 30_000)

    world.customLoadOf = undefined
    syncServerLoads()
    for (let i = 2; i <= 6; i++) finishHeld(i)
    for (const q of qs) await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    for (let i = 1; i <= 7; i++) need(c.mainFile(p, `src/f${i}.ts`) === `done-${i}\n`, `src/f${i}.ts missing on main.`)
  } finally {
    world.customLoadOf = undefined
    syncServerLoads()
  }
})
