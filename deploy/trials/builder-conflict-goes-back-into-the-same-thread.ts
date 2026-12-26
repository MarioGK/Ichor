/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("builder conflict goes back into the same thread", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let releaseA!: () => void, releaseB!: () => void
  const bStarted = new Promise<void>(r => { releaseA = r })
  const bCanShip = new Promise<void>(r => { releaseB = r })
  let firstThread = "", secondThread = "", secondPrompt = "", bChecks = 0

  c.agent(byRole({
    leader: t => {
      const isA = t.message.includes("Builder conflict A")
      return json({
        summary: isA ? "A updates shared.txt." : "B updates shared.txt.",
        hard: 1,
        tasks: [{ n: 1, title: isA ? "A edit" : "B edit", brief: "Update shared.txt", role: "builder", done_means: "shared.txt updated", files: isA ? ["shared.txt", "a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b1.txt", "b2.txt", "b3.txt"], after: [] }],
        tests: ["shared.txt has both sides"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("A edit")) {
        await bStarted
        t.write("shared.txt", "from-A\n")
        t.ship("A edit shared.txt")
        return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
      }
      if (t.turn === 1) {
        firstThread = t.thread
        releaseA()
        await bCanShip
        t.write("shared.txt", "from-B\n")
        t.ship("B edit shared.txt")
        return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
      }
      secondThread = t.thread
      secondPrompt = t.message
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qB.n}`) } catch {}
      t.write("shared.txt", "from-A\nfrom-B\n")
      t.ship("Merge quest branch keeping both sides")
      return json({ done: true, summary: "Merged both sides", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
    },
    check: t => {
      if (t.title.includes("B edit")) bChecks++
      return passCheck
    },
    judge: json({ passed: true, evidence: ["shared.txt has both sides"], problems: [] }),
  }))

  const qA = c.post(p, { title: "Builder conflict A", goal: "Builder conflict A writes from-A" })
  const qB = c.post(p, { title: "Builder conflict B", goal: "Builder conflict B writes from-B" })
  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitUntil("qB branch merged origin/main", () => {
    try { return gitCmd(["--git-dir", p.url, "show", `ichor/q${qB.n}:shared.txt`]).includes("from-A") } catch { return false }
  })
  releaseB()
  const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(doneB.state === "delivered", "Quest B must deliver.")
  need(firstThread && secondThread === firstThread, `Expected conflict retry in same thread (${firstThread}), got ${secondThread}.`)
  need(secondPrompt.includes(`origin/ichor/q${qB.n}`) && secondPrompt.includes("shared.txt") && secondPrompt.includes("keep both sides"), `Expected merge instructions in same-thread prompt, got:\n${secondPrompt}`)
  need(bChecks === 0, `Single-builder quest needs no helper check (expected 0 checks, saw ${bChecks}).`)
  const [bTask] = c.tasks(qB.id)
  need(bTask && bTask.tries === 1 && !bTask.tried?.length, `Builder merge conflict must not count as a failed try, got tries=${bTask?.tries} tried=${JSON.stringify(bTask?.tried)}.`)
  need(c.mainFile(p, "shared.txt") === "from-A\nfrom-B\n", `Both sides must be on main, got: ${c.mainFile(p, "shared.txt")}`)
})
