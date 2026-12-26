/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("tasks sharing a file run one after the other while an unrelated task runs beside them", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "start\n", "other.txt": "0\n" })
  let releaseBoth!: () => void
  const bothRunning = new Promise<void>(r => { releaseBoth = r })
  let inFlight = 0, maxInFlight = 0, t2StartedAfterT1Done = false, t2SawT1Change = false
  let leaderPrompt = "", builderPrompt = ""
  let questId = ""

  c.agent(byRole({
    leader: t => {
      leaderPrompt = t.message
      return json({
        summary: "Update shared.txt in two steps and other.txt beside them.",
        hard: 1,
        tasks: [
          { n: 1, title: "Shared part one", plain: "Add the first note to the shared page.", brief: "Append part-1 to shared.txt", role: "builder", done_means: "shared.txt has part-1", files: ["shared.txt"], after: [] },
          { n: 2, title: "Shared part two", plain: "Add the second note to the shared page.", brief: "Append part-2 to shared.txt", role: "builder", done_means: "shared.txt has part-1 and part-2", files: ["shared.txt"], after: [] },
          { n: 3, title: "Other file", plain: "Update the separate file.", brief: "Write done to other.txt", role: "builder", done_means: "other.txt says done", files: ["other.txt"], after: [] },
        ],
        tests: ["shared.txt has both parts and other.txt says done"],
        ask: false,
      })
    },
    builder: async t => {
      if (!builderPrompt) builderPrompt = t.message
      if (t.title.includes("Shared part one")) {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (inFlight >= 2) releaseBoth()
        await bothRunning
        t.write("shared.txt", `${readFileSync(join(t.worktree, "shared.txt"), "utf8")}part-1\n`)
        t.ship("Shared part one")
        inFlight--
        return json({ done: true, result: "The first note is now on the shared page.", summary: "Appended part-1", checks: [{ what: "cat shared.txt", passed: true, saw: "part-1" }] })
      }
      if (t.title.includes("Other file")) {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (inFlight >= 2) releaseBoth()
        await bothRunning
        t.write("other.txt", "done\n")
        t.ship("Update other.txt")
        inFlight--
        return json({ done: true, result: "The separate file now says done.", summary: "Updated other.txt", checks: [{ what: "cat other.txt", passed: true, saw: "done" }] })
      }
      const t1Doc = c.tasks(questId).find(x => x.n === 1)
      t2StartedAfterT1Done = t1Doc?.state === "done"
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t2SawT1Change = cur.includes("part-1\n")
      t.write("shared.txt", `${cur}part-2\n`)
      t.ship("Shared part two")
      return json({ done: true, result: "The second note is now on the shared page.", summary: "Appended part-2", checks: [{ what: "cat shared.txt", passed: true, saw: "part-1 part-2" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["shared.txt has part-1 and part-2, other.txt says done"], problems: [] }),
  }))

  const q = c.post(p, { title: "Same file ordering", goal: "shared.txt has both parts and other.txt says done" })
  questId = q.id
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(leaderPrompt.includes("one after the other") && leaderPrompt.includes('"plain"'), `Leader prompt must explain shared-file ordering and plain:\n${leaderPrompt}`)
  need(builderPrompt.includes('"result"'), `Party prompt must ask for result:\n${builderPrompt}`)
  need(maxInFlight >= 2, `Task 3 (unrelated file) must run beside Task 1 (maxInFlight=${maxInFlight}).`)
  need(t2StartedAfterT1Done, "Task 2 (same file) must begin only after Task 1 is done.")
  need(t2SawT1Change, "Task 2 must start with Task 1's change in shared.txt.")
  const tasks = c.tasks(q.id)
  const [t1, t2, t3Task] = tasks
  need(t1?.files?.includes("shared.txt") && t2?.files?.includes("shared.txt") && t3Task?.files?.includes("other.txt"), `Task files must be saved, got ${JSON.stringify(tasks.map(t => t.files))}`)
  need(t1?.plain === "Add the first note to the shared page." && t1?.result === "The first note is now on the shared page.", `Task 1 plain/result mismatch: ${JSON.stringify(t1)}`)
  need(t2?.after.includes(1) && t2.held?.length === 1 && t2.held[0]!.n === 1 && t2.held[0]!.file === "shared.txt",
    `Task 2 must be held behind Task 1 for shared.txt, got after=${JSON.stringify(t2?.after)} held=${JSON.stringify(t2?.held)}`)
  need(!t1?.held?.length && !t3Task?.held?.length && t3Task?.after.length === 0, `Tasks 1 and 3 must not be held, got ${JSON.stringify(tasks.map(t => ({ n: t.n, after: t.after, held: t.held })))}`)
  need(!(done.events ?? []).some(e => e.what === "again" && e.cause === "merge"), `Must have no merge again event, got ${JSON.stringify(done.events?.filter(e => e.what === "again"))}`)
  need(c.mainFile(p, "shared.txt") === "start\npart-1\npart-2\n" && c.mainFile(p, "other.txt") === "done\n", "All edits must be on main.")
})
