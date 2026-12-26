/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Kept } from "../../src/quests.ts"
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { clockMod, origHour, finishFakeThread, scenario } from "../trial-kit.ts"

await scenario("the hour: a quest whose parts are all written goes on, and one that was sent back all the same comes back", async c => {
  const p = c.project({ push: "alone" })
  let repair: Turn | undefined, leaders_ = 0, judged = 0
  c.agent(byRole({
    leader: t => { leaders_++; return leaders_ > 1 ? { status: "running", text: "" } : json({ summary: "One.", hard: 1, tasks: [{ n: 1, title: "Write it", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] }], tests: ["ok"], ask: false }) },
    builder: t => { t.write("a.txt", "v1\n"); t.ship("Write a.txt"); return json({ done: true, summary: "Wrote it" }) },
    repair: t => {
      if (t.message.startsWith("Stop now")) return "Stopped."
      if (!repair) { repair = t; return { status: "running", text: "" } }
      t.write("a.txt", "v2\n"); t.ship("Repair a.txt"); return json({ done: true, summary: "Repaired" })
    },
    judge: () => ++judged === 1 ? json({ passed: false, evidence: ["v1"], problems: ["a.txt must say v2"] }) : json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  const q = c.post(p, { title: "All written", goal: "a.txt says v2" })
  await c.waitUntil("it is being repaired", () => repair && c.tasks(q.id).some(t => t.role === "repair" && t.run))
  clockMod.HOUR.cut = 1; clockMod.HOUR.all = 60_000
  await Bun.sleep(1_500)
  clockMod.HOUR.cut = origHour.cut; clockMod.HOUR.all = origHour.all
  need(c.store.get("quest", q.id)!.state === "working" && !c.store.get("quest", q.id)!.clock?.again, "It goes on, because every part is written.")
  // As the first version of the hour left them.
  const now = c.store.get("quest", q.id) as Kept
  for (const t of c.tasks(q.id)) if (t.state !== "done") c.store.save("task", { ...t, state: "stuck", why: "Not done in time.", run: t.run && { ...t.run, ended: Date.now() } })
  c.store.save("quest", { ...now, state: "planning", leader: undefined, replanned: "Not done in time: 60 minutes. It was still being repaired.", clock: { from: Date.now(), again: 1 } } as Kept)
  // The hour also stopped what was at work. A thread that stays running can never be put away.
  finishFakeThread(repair!.thread, "Stopped.")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "a.txt") === "v2\n" && leaders_ <= 2 && judged === 2 && done.round === 2, `It goes on where it was (${leaders_} plans, ${judged} looks, round ${done.round}).`)
})
