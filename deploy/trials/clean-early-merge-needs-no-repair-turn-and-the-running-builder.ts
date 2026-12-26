/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { gitCmd, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"
import { sharedInfrastructure } from "../trial-help.ts"

await scenario("clean early merge needs no repair turn and the running builder gets no message", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "top\n2\n3\n4\n5\nbottom\n" })
  sharedInfrastructure(c, p)
  let releaseA!: () => void, releaseB1!: () => void
  const b1Running = new Promise<void>(r => { releaseA = r })
  const b1CanFinish = new Promise<void>(r => { releaseB1 = r })
  let b1Turns = 0, b2SawFromA = false

  c.agent(byRole({
    leader: t => {
      const isA = t.message.includes("Clean early A")
      return json({
        summary: isA ? "A updates top of shared.txt." : "B updates b1.txt then bottom of shared.txt.",
        hard: 1,
        tasks: isA
          ? [{ n: 1, title: "A top edit", brief: "Change top in shared.txt", role: "builder", done_means: "shared.txt starts with from-A", files: ["shared.txt", "a1.txt", "a2.txt", "a3.txt"], after: [] }]
          : [
              { n: 1, title: "B first task", brief: "Write b1.txt", role: "builder", done_means: "b1.txt exists", files: ["b1.txt", "b2.txt", "b3.txt"], after: [] },
              { n: 2, title: "B second task", brief: "Change bottom in shared.txt", role: "builder", done_means: "shared.txt ends with from-B", files: ["shared.txt"], after: [1] },
            ],
        tests: ["Both sides in shared.txt"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("A top edit")) {
        await b1Running
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t.write("shared.txt", cur.replace("top\n", "from-A\n"))
        t.ship("A top edit")
        return json({ done: true, summary: "Updated top of shared.txt", checks: [{ what: "head -1 shared.txt", passed: true, saw: "from-A" }] })
      }
      if (t.title.includes("B first task")) {
        b1Turns++
        releaseA()
        await b1CanFinish
        t.write("b1.txt", "b1\n")
        t.ship("Add b1.txt")
        return json({ done: true, summary: "Created b1.txt", checks: [{ what: "cat b1.txt", passed: true, saw: "b1" }] })
      }
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      b2SawFromA = cur.includes("from-A\n")
      t.write("shared.txt", cur.replace("bottom\n", "from-B\n"))
      t.ship("B bottom edit")
      return json({ done: true, summary: "Updated bottom of shared.txt", checks: [{ what: "tail -1 shared.txt", passed: true, saw: "from-B" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["shared.txt verified"], problems: [] }),
  }))

  const qA = c.post(p, { title: "Clean early A", goal: "Clean early A edits top of shared.txt" })
  const qB = c.post(p, { title: "Clean early B", goal: "Clean early B adds b1.txt and edits bottom of shared.txt" })
  c.act(qA, "anyway")
  c.act(qB, "anyway")
  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  // Wait until early merge brought A's commit into qB's branch while B1 is still running.
  await c.waitUntil("qB branch merged origin/main cleanly", () => {
    try { return gitCmd(["--git-dir", p.url, "show", `ichor/q${qB.n}:shared.txt`]).includes("from-A") } catch { return false }
  })
  releaseB1()
  const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(doneB.state === "delivered", "Quest B must deliver.")
  need(b1Turns === 1, `Running builder must get no extra message/turn, saw ${b1Turns}.`)
  need(c.turns.filter(t => t.title.includes("[REPAIR]")).length === 0, "Clean early merge must need no repair turn.")
  need(b2SawFromA, "Task 2 must start from quest branch already containing A's commit.")
  const shared = c.mainFile(p, "shared.txt")
  need(shared.includes("from-A\n") && shared.includes("from-B\n"), `Both sides must be on main, got: ${shared}`)
})
