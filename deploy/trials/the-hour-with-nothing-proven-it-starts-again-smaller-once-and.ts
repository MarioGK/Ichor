/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { quests, clockMod, origHour, scenario } from "../trial-kit.ts"

await scenario("the hour: with nothing proven it replans once without spawning a rest quest, and nothing goes live", async c => {
  need(!quests.autoCut.on, "autoCut must default to false.")
  const p = c.project({ push: "alone" })
  const leaders_: string[] = [], writers: Turn[] = []
  let rejectedRest = false, replans = 0
  const q = c.post(p, { title: "Never done", goal: "a.txt and much more" })
  c.agent(byRole({
    leader: t => {
      leaders_.push(t.message)
      const again = t.message.includes("had its hour")
      if (!again) return json({ summary: "One.", hard: 1, tasks: [{ n: 1, title: "Too big", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] }], tests: ["ok"], ask: false })
      if (++replans === 1) return json({ summary: "Partial.", hard: 1, tasks: [{ n: 2, title: "Smaller", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] }], tests: ["ok"], ask: false, rest: "REST_GOAL: everything else" })
      const cur = c.store.get("quest", q.id)!
      rejectedRest = !cur.rest && cur.events!.some(e => e.what === "lost" && /moved work to "rest"/.test(e.why ?? ""))
      return json({ summary: "Full replan.", hard: 1, tasks: [{ n: 2, title: "Smaller", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] }], tests: ["ok"], ask: false })
    },
    builder: t => { if (t.message.startsWith("Stop now")) return "Stopped."; writers.push(t); return { status: "running", text: "" } },
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  await c.waitUntil("it is being written", () => writers.length === 1 && c.tasks(q.id)[0]?.run)
  const main = c.mainCommit(p)
  // The new hour is a real one again from the moment it begins.
  const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.clock?.again) { clockMod.HOUR.cut = origHour.cut; clockMod.HOUR.all = origHour.all } })
  clockMod.HOUR.cut = 1; clockMod.HOUR.all = 1
  await c.waitUntil("it starts again", () => c.store.get("quest", q.id)?.clock?.again === 1)
  off()
  await c.waitUntil("the replan is being written", () => writers.length === 2 && c.tasks(q.id).some(t => t.state === "running" && t.run))
  need(leaders_.length === 3 && leaders_[1]!.includes("Not done in time"), `The Leader must know why:\n${leaders_[1]}`)
  need(leaders_[1]!.includes("Do not drop any part of the wish") && !leaders_[1]!.includes('"rest":""'), `Replan prompt must not offer rest:\n${leaders_[1]}`)
  need(rejectedRest, "Replan returning rest must be rejected when autoCut is off.")
  need(c.store.all("quest").filter(x => x.project === p.id).length === 1 && !c.store.get("quest", q.id)?.rest, "No unsolicited child quest may be created on timeout/replan.")
  need(c.mainCommit(p) === main, "Nothing unproven may go live because of the hour.")
  clockMod.HOUR.cut = 1; clockMod.HOUR.all = 1
  const stuck = await c.waitFor(q.id, x => x.state === "stuck")
  need(/second time/.test(stuck.why ?? "") && c.mainCommit(p) === main, `Only once, then it says so: ${stuck.why}`)
  need(c.store.all("quest").filter(x => x.project === p.id).length === 1 && c.tasks(q.id).some(t => t.n === 2 && t.state === "stuck"), "Second timeout must create no child quest and preserve the unfinished task as stuck.")
  clockMod.HOUR.cut = origHour.cut; clockMod.HOUR.all = origHour.all
  c.store.save("quest", { ...stuck, clock: { from: Date.now() - 125 * 60_000, again: 1 } })
  quests.act(c.store.get("quest", q.id)!, "again")
  await c.waitUntil("it is written again", () => c.tasks(q.id).some(t => t.state === "running" && t.run && !t.run.ended))
  await Bun.sleep(1_000)
  const on = c.store.get("quest", q.id)!
  need(on.state === "working" && Date.now() - on.clock!.from < 60_000 && c.store.all("quest").filter(x => x.project === p.id).length === 1, `Try again gives it a new hour without spawning a child: ${on.state} ${on.why}`)
})
