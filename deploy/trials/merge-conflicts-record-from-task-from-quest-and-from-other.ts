/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, assertPartsAddUp, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("merge conflicts record from task, from quest, and from other", async c => {
  // Part 1: Two tasks of one quest without named files -> mergeAndFinish conflict records from="task".
  const p1 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let q1Id = "", t2Turn = 0
  c.agent(byRole({
    leader: json({
      summary: "Two unnamed-file tasks edit shared.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Unnamed one", brief: "Edit shared.txt", role: "builder", done_means: "shared.txt has one", files: [], after: [] },
        { n: 2, title: "Unnamed two", brief: "Edit shared.txt", role: "builder", done_means: "shared.txt has one and two", files: [], after: [] },
      ],
      tests: ["shared.txt has one and two"],
      ask: false,
    }),
    builder: async t => {
      if (t.title.includes("Unnamed one")) {
        t.write("shared.txt", "one\n")
        t.ship("Task one")
        return json({ done: true, summary: "Wrote one", checks: [{ what: "cat shared.txt", passed: true, saw: "one" }] })
      }
      t2Turn++
      if (t2Turn === 1) {
        for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(30)) {
          if (q1Id && c.tasks(q1Id).find(x => x.n === 1)?.state === "done") break
        }
        t.write("shared.txt", "two-only\n")
        t.ship("Task two conflict")
        return json({ done: true, summary: "Wrote two", checks: [{ what: "cat shared.txt", passed: true, saw: "two-only" }] })
      }
      t.git("fetch", "-q", "origin")
      const qDoc = c.store.get("quest", q1Id)!
      try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qDoc.n}`) } catch {}
      t.write("shared.txt", "one\ntwo\n")
      t.ship("Merged both tasks")
      return json({ done: true, summary: "Merged both", checks: [{ what: "cat shared.txt", passed: true, saw: "one two" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["shared.txt has one and two"], problems: [] }),
  }))
  const q1 = c.post(p1, { title: "Task conflict from", goal: "shared.txt has one and two" })
  q1Id = q1.id
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const taskConflictEv = (done1.events ?? []).find(e => e.what === "again" && e.n === 2 && e.cause === "merge")
  need(taskConflictEv?.from === "task", `Expected task merge conflict to have from="task", got ${JSON.stringify(taskConflictEv)}`)
  const past1 = assertPartsAddUp(done1, c.tasks(q1.id))
  need(past1.again.some(a => a.cause === "merge" && a.from === "task"), `past().again must carry from="task", got ${JSON.stringify(past1.again)}`)

  // Part 2: Conflict with another quest delivered while this one is open -> from="quest" (in mergeAndFinish AND in earlyMerge/back).
  const p2 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let releaseA!: () => void, releaseB!: () => void
  const bStarted = new Promise<void>(r => { releaseA = r })
  const bCanShip = new Promise<void>(r => { releaseB = r })
  let qBNum = 0

  c.agent(byRole({
    leader: t => {
      const isA = t.message.includes("FromQuest A")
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
        t.ship("A edit")
        return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
      }
      if (t.turn === 1) {
        releaseA()
        await bCanShip
        t.write("shared.txt", "from-B\n")
        t.ship("B edit")
        return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
      }
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qBNum}`) } catch {}
      t.write("shared.txt", "from-A\nfrom-B\n")
      t.ship("Merge A and B")
      return json({ done: true, summary: "Merged A and B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["shared.txt has both sides"], problems: [] }),
  }))
  const qA = c.post(p2, { title: "FromQuest A", goal: "FromQuest A writes from-A" })
  const qB = c.post(p2, { title: "FromQuest B", goal: "FromQuest B writes from-B" })
  qBNum = qB.n
  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitUntil("qB branch merged A from main", () => {
    try { return gitCmd(["--git-dir", p2.url, "show", `ichor/q${qB.n}:shared.txt`]).includes("from-A") } catch { return false }
  })
  releaseB()
  const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const questConflictEv = (doneB.events ?? []).find(e => e.what === "again" && e.cause === "merge")
  need(questConflictEv?.from === "quest", `Expected conflict with another quest to have from="quest", got ${JSON.stringify(questConflictEv)}`)
  const pastB = assertPartsAddUp(doneB, c.tasks(qB.id))
  need(pastB.again.some(a => a.cause === "merge" && a.from === "quest"), `past().again must carry from="quest", got ${JSON.stringify(pastB.again)}`)

  // Part 3: External commit on main (no other quest) -> conflict back event records from="other".
  const p3 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let pushedExt = false
  c.agent(byRole({
    leader: json({
      summary: "Edit shared.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write shared", brief: "Edit shared.txt", role: "builder", done_means: "shared.txt edited", files: ["shared.txt"], after: [] }],
      tests: ["shared.txt edited"],
      ask: false,
    }),
    builder: t => {
      t.write("shared.txt", "ours\n")
      t.ship("Write ours")
      if (!pushedExt) {
        pushedExt = true
        const dir = `${root}/repos/ext-other-${Date.now()}`
        gitCmd(["clone", "-q", p3.url, dir])
        writeFileSync(join(dir, "shared.txt"), "external\n")
        gitCmd(["commit", "-qam", "External human commit"], dir)
        gitCmd(["push", "-q", "origin", "main"], dir)
        rmSync(dir, { recursive: true, force: true })
      }
      return json({ done: true, summary: "Wrote ours", checks: [{ what: "cat shared.txt", passed: true, saw: "ours" }] })
    },
    check: passCheck,
    repair: t => {
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
      t.write("shared.txt", "external\nours\n")
      t.ship("Keep both")
      return json({ done: true, summary: "Merged external", checks: [{ what: "cat shared.txt", passed: true, saw: "external ours" }] })
    },
    judge: json({ passed: true, evidence: ["shared.txt has both"], problems: [] }),
  }))
  const qExt = c.post(p3, { title: "External conflict", goal: "shared.txt has both" })
  const doneExt = await c.waitFor(qExt.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const extBackEv = (doneExt.events ?? []).find(e => e.what === "back" && e.cause === "merge")
  need(extBackEv?.from === "other", `Expected external main conflict to have from="other", got ${JSON.stringify(extBackEv)}`)
})
