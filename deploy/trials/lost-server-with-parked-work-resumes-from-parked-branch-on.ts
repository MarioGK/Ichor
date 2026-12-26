/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { finishFakeThread, t3, assertPartsAddUp, freshLoad, scenario, passCheck } from "../trial-kit.ts"

await scenario("lost server with parked work resumes from parked branch on another server", async c => {
  const p = c.project({ push: "alone" })
  let firstServer = "", sawParkedFile = false, sawParkedPrompt = false, secondTries = 0
  c.agent(byRole({
    leader: json({
      summary: "Write wip.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write wip", brief: "Create wip.txt", role: "builder", done_means: "wip.txt has both lines", files: ["wip.txt"], after: [] }],
      tests: ["wip.txt has both lines"],
      ask: false,
    }),
    builder: [
      t => {
        // Leave unfinished uncommitted work in the worktree and keep turn running while server is parked & lost.
        t.write("wip.txt", "part-one\n")
        return { text: "", status: "running" }
      },
      t => {
        sawParkedFile = existsSync(join(t.worktree, "wip.txt")) && readFileSync(join(t.worktree, "wip.txt"), "utf8") === "part-one\n"
        sawParkedPrompt = /unfinished work/i.test(t.message) && t.message.includes("origin/ichor/q") && t.message.includes("-parked")
        const cur = c.tasks(q.id)[0]
        secondTries = cur?.tries ?? 0
        t.write("wip.txt", `${readFileSync(join(t.worktree, "wip.txt"), "utf8")}part-two\n`)
        t.ship("Finish parked wip.txt")
        return json({ done: true, summary: "Finished wip.txt", checks: [{ what: "cat wip.txt", passed: true, saw: "part-one part-two" }] })
      },
    ],
    check: passCheck,
    judge: json({ passed: true, evidence: ["wip.txt has part-one and part-two"], problems: [] }),
  }))
  const q = c.post(p, { title: "Resume parked work", goal: "wip.txt has part-one and part-two" })
  try {
    const runningTask = await c.waitUntil("task 1 running", () => {
      const t = c.tasks(q.id)[0]
      return t?.state === "running" && t.run ? t : undefined
    })
    firstServer = runningTask.run!.server
    const srv = c.store.get("server", firstServer)!
    const parked = await t3.park(srv, runningTask.run)
    need(parked.ok, `Parking failed: ${parked.why}`)
    // Simulate server loss: removing the server makes t3.look fail immediately as lost.
    c.store.remove("server", firstServer)
    // Fake servers share one thread directory. The lost worker cannot keep running there.
    finishFakeThread(runningTask.run!.thread, "")
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.state === "delivered", "Quest must deliver on surviving server.")
    need(sawParkedFile, "Second try must start with uncommitted wip.txt from parked work.")
    need(sawParkedPrompt, "prompts.party must tell the builder about earlier unfinished work and origin/<quest branch>.")
    need(secondTries <= 1, `Lost server must not count as a failed try (tries=${secondTries}).`)
    need(c.mainFile(p, "wip.txt") === "part-one\npart-two\n", "Combined parked and finished work must be on main.")
    need(done.events?.some(e => e.what === "lost" && e.who === "task" && e.n === 1 && e.cause === "server"), "Lost server must emit lost event with cause='server'.")
    const serverBeguns = (done.events ?? []).filter(e => e.what === "begun" && e.n === 1)
    need(serverBeguns.length === 2 && serverBeguns[0]!.server !== serverBeguns[1]!.server, `Expected 2 begun events across servers after lost, got ${JSON.stringify(serverBeguns)}.`)
    const pastServer = assertPartsAddUp(done, c.tasks(q.id))
    need(pastServer.again.some(a => a.cause === "server"), "past().again must contain cause='server'.")
  } finally {
    if (firstServer && !c.store.get("server", firstServer)) {
      c.store.save("server", { id: firstServer, ssh: null, on: true })
      c.store.show("server", { id: firstServer, ssh: null, on: true, load: freshLoad() })
    }
  }
})
