/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { t3, freshLoad, scenario } from "../trial-kit.ts"

await scenario("a fault found while the builder's server is off resumes with pushed and parked files", async c => {
  const p = c.project({ push: "alone" })
  let builderThread = "", builderServer = "", t1Build = 0, t1Check = 0
  let sawNewThread = false, sawPushed = false, sawParked = false, sawUnfinishedPrompt = false, sawReason = false
  c.agent(byRole({
    leader: json({
      summary: "Write pushed.txt, parked.txt and extra.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Write feature", brief: "Create pushed.txt with v2 and keep parked.txt", role: "builder", done_means: "pushed.txt says pushed-v2 and parked.txt is kept", files: ["pushed.txt", "parked.txt"], after: [] },
        { n: 2, title: "Write extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt exists", files: ["extra.txt"], after: [1] },
      ],
      tests: ["pushed.txt says pushed-v2 and parked.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Write extra")) {
        t.write("extra.txt", "ok\n")
        t.ship("Push extra.txt")
        return json({ done: true, summary: "Pushed extra.txt", checks: [{ what: "cat extra.txt", passed: true, saw: "ok" }] })
      }
      t1Build++
      if (t1Build === 1) {
        builderThread = t.thread
        t.write("pushed.txt", "pushed-v1\n")
        t.ship("Push pushed.txt v1")
        // Leave an uncommitted file in the worktree to be parked when the server goes off.
        t.write("parked.txt", "parked-wip\n")
        return json({ done: true, summary: "Pushed pushed.txt", checks: [{ what: "cat pushed.txt", passed: true, saw: "pushed-v1" }] })
      }
      throw new Error("The builder is not asked again: its server is off.")
    },
    repair: t => {
      sawNewThread = t.thread !== builderThread && t.turn === 1
      sawPushed = existsSync(join(t.worktree, "pushed.txt")) && readFileSync(join(t.worktree, "pushed.txt"), "utf8") === "pushed-v1\n"
      sawParked = existsSync(join(t.worktree, "parked.txt")) && readFileSync(join(t.worktree, "parked.txt"), "utf8") === "parked-wip\n"
      sawUnfinishedPrompt = /unfinished work/i.test(t.message) && t.message.includes("-parked")
      sawReason = t.message.includes("pushed.txt needs v2")
      t.write("pushed.txt", "pushed-v2\n")
      t.ship("Fix pushed.txt to v2 keeping parked.txt")
      return json({ done: true, summary: "Fixed pushed.txt and kept parked.txt", checks: [{ what: "cat pushed.txt", passed: true, saw: "pushed-v2" }] })
    },
    judge: async () => {
      t1Check++
      if (t1Check > 1) return json({ passed: true, evidence: ["pushed.txt says pushed-v2 and parked.txt is present"], problems: [] })
      const builderRun = c.tasks(q.id).find(x => x.n === 1)?.run
      need(builderRun, "Expected builder run on task before the Angel fails it.")
      builderServer = builderRun.server
      const srv = c.store.get("server", builderServer)!
      const parked = await t3.park(srv, builderRun)
      need(parked.ok, `Parking builder worktree failed: ${parked.why}`)
      // Turn off the builder's server while the Angel looks.
      c.store.save("server", { ...srv, on: false })
      return json({ passed: false, evidence: ["pushed.txt says pushed-v1"], problems: ["pushed.txt needs v2"] })
    },
  }))
  const q = c.post(p, { title: "Check fail with server off", goal: "pushed.txt says pushed-v2 and parked.txt exists" })
  try {
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.state === "delivered", "Quest must deliver on surviving server.")
    need(sawNewThread, "Next builder must start in a new thread on a surviving server.")
    need(sawPushed, "Next builder must have the pushed file from the first try.")
    need(sawParked, "Next builder must have the parked file from the first try.")
    need(sawUnfinishedPrompt, "Next builder must be told of the unfinished work from the earlier try.")
    need(sawReason, "Next builder must receive the Angel's reason.")
    need(c.mainFile(p, "pushed.txt") === "pushed-v2\n" && c.mainFile(p, "parked.txt") === "parked-wip\n", "Both pushed and parked files must land on main.")
  } finally {
    if (builderServer) {
      const srv = c.store.get("server", builderServer)
      if (srv) {
        c.store.save("server", { ...srv, on: true })
        c.store.show("server", { ...srv, on: true, load: freshLoad() })
      }
    }
  }
})
