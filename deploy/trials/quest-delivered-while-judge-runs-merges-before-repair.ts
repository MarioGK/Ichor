/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { defaultModels, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"

await scenario("quest delivered while Judge runs merges before repair", async c => {
  // Part 1: clean merge — A delivers while B's Judge stays running; Judge fails B; repair begins with A's change and no merge task.
  const p1 = c.project({ push: "alone" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n" })
  let judgeB1 = 0, repairSawA1 = false
  c.agent(byRole({
    leader: t => {
      const isA = t.message.includes("Clean A during Judge")
      return json({
        summary: isA ? "A updates l8 of shared.txt and adds a.txt." : "B updates l1 of shared.txt and adds b.txt.",
        hard: 1,
        tasks: [{
          n: 1,
          title: isA ? "Write A" : "Write B",
          brief: isA ? "Update l8 and add a.txt" : "Update l1 and add b.txt",
          role: "builder",
          done_means: isA ? "a.txt exists" : "b.txt exists",
          files: isA ? ["a.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b.txt"],
          after: [],
        }],
        tests: [isA ? "a.txt exists" : "b.txt has v2"],
        ask: false,
      })
    },
    builder: t => {
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      if (t.title.includes("Write A")) {
        t.write("shared.txt", cur.replace("l8\n", "from-A\n"))
        t.write("a.txt", "from-A\n")
        t.ship("A change")
        return json({ done: true, summary: "Added A", checks: [{ what: "cat a.txt", passed: true, saw: "from-A" }] })
      }
      t.write("shared.txt", cur.replace("l1\n", "from-B\n"))
      t.write("b.txt", "v1\n")
      t.ship("B change")
      return json({ done: true, summary: "Added B", checks: [{ what: "cat b.txt", passed: true, saw: "v1" }] })
    },
    check: passCheck,
    repair: t => {
      const shared = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      repairSawA1 = existsSync(join(t.worktree, "a.txt")) && shared.includes("from-A\n") && shared.includes("from-B\n")
      t.write("b.txt", "v2\n")
      t.ship("Fix b.txt")
      return json({ done: true, summary: "Fixed b.txt", checks: [{ what: "cat b.txt", passed: true, saw: "v2" }] })
    },
    judge: t => {
      if (t.title.includes("Clean A during Judge")) return json({ passed: true, evidence: ["a.txt present"], problems: [] })
      judgeB1++
      if (judgeB1 === 1) return { text: "", status: "running" }
      return json({ passed: true, evidence: ["b.txt has v2 and shared.txt has both"], problems: [] })
    },
  }))

  const qB1 = c.post(p1, { title: "Clean B during Judge", goal: "b.txt has v2" })
  const judgingB1 = await c.waitFor(qB1.id, x => x.state === "judging" && !!x.judge && !x.judge.ended, 45_000)
  const qA1 = c.post(p1, { title: "Clean A during Judge", goal: "a.txt exists" })
  await c.waitFor(qA1.id, x => x.state === "delivered", 45_000)
  need(!!(c.store.get("quest", qB1.id) as Kept | undefined)?.moved, "qB1.moved must be set while Judge runs after qA1 delivers.")
  finishFakeThread(judgingB1.judge!.thread, json({ passed: false, evidence: ["b.txt is v1"], problems: ["b.txt must say v2"] }))
  const doneB1 = await c.waitFor(qB1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(!repairSawA1, "The repair does not wait for main: what others brought is joined once, at the end.")
  need(c.tasks(qB1.id).filter(t => t.role === "repair").length === 1 && !doneB1.merges,
    `Clean merge must not create a merge task, got tasks=${JSON.stringify(c.tasks(qB1.id).map(t => t.title))} merges=${doneB1.merges}.`)
  const mainShared1 = c.mainFile(p1, "shared.txt")
  need(mainShared1.includes("from-A\n") && mainShared1.includes("from-B\n") && c.mainFile(p1, "a.txt") === "from-A\n" && c.mainFile(p1, "b.txt") === "v2\n",
    "Clean merge: main must have both A and B.")

  // Part 2: conflict — A edits the same line while B's Judge runs; merge task must run BEFORE the repair task.
  const p2 = c.project({ push: "alone", models: { ...defaultModels, judge: defaultModels.party } }, { "shared.txt": "base\n" })
  let judgeB2 = 0, repairSawA2 = false, mergePrompt2 = ""
  const order2: string[] = []
  c.agent(byRole({
    leader: t => {
      const isA = t.message.includes("Conflict A during Judge")
      return json({
        summary: isA ? "A writes from-A to shared.txt." : "B writes from-B to shared.txt and b.txt.",
        hard: 1,
        tasks: [{
          n: 1,
          title: isA ? "Write A2" : "Write B2",
          brief: isA ? "Write from-A to shared.txt" : "Write from-B to shared.txt and b.txt",
          role: "builder",
          done_means: isA ? "shared.txt has from-A" : "shared.txt has from-B and b.txt exists",
          files: isA ? ["a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b.txt"],
          after: [],
        }],
        tests: [isA ? "shared.txt has from-A" : "shared.txt has both sides and b.txt has v2"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Write A2")) {
        t.write("shared.txt", "from-A\n")
        t.ship("A2 edits shared.txt")
        return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
      }
      t.write("shared.txt", "from-B\n")
      t.write("b.txt", "v1\n")
      t.ship("B2 edits shared.txt")
      return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
    },
    check: passCheck,
    repair: t => {
      if (t.title.includes("Bring it together")) {
        need(t.model === p2.models.leader, "The merge writer must use the Leader’s model.")
        order2.push("MERGE")
        mergePrompt2 = t.message
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
        t.write("shared.txt", "from-A\nfrom-B\n")
        t.ship("Merge origin/main keeping both sides")
        return json({ done: true, summary: "Merged both sides", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
      }
      order2.push("REPAIR")
      const shared = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      repairSawA2 = shared.includes("from-A\n") && shared.includes("from-B\n")
      t.write("b.txt", "v2\n")
      t.ship("Fix b.txt after merge")
      return json({ done: true, summary: "Fixed b.txt", checks: [{ what: "cat b.txt", passed: true, saw: "v2" }] })
    },
    judge: t => {
      if (t.title.includes("Conflict A during Judge")) return json({ passed: true, evidence: ["shared.txt has from-A"], problems: [] })
      judgeB2++
      if (judgeB2 === 1) return { text: "", status: "running" }
      return json({ passed: true, evidence: ["shared.txt has both sides and b.txt has v2"], problems: [] })
    },
  }))

  const qB2 = c.post(p2, { title: "Conflict B during Judge", goal: "b.txt has v2 and shared.txt keeps both sides" })
  const judgingB2 = await c.waitFor(qB2.id, x => x.state === "judging" && !!x.judge && !x.judge.ended, 45_000)
  const qA2 = c.post(p2, { title: "Conflict A during Judge", goal: "shared.txt has from-A" })
  await c.waitFor(qA2.id, x => x.state === "delivered", 45_000)
  need(!!(c.store.get("quest", qB2.id) as Kept | undefined)?.moved, "qB2.moved must be set while Judge runs after qA2 delivers.")
  finishFakeThread(judgingB2.judge!.thread, json({ passed: false, evidence: ["b.txt is v1"], problems: ["b.txt must say v2"] }))
  const doneB2 = await c.waitFor(qB2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(order2.join(",") === "REPAIR,MERGE", `Conflict: the join comes once, after the repair and before the Angel (REPAIR,MERGE), saw ${order2.join(",")}.`)
  need(!repairSawA2 && judgeB2 === 2, `Conflict: the repair does not wait for the join, and the Angel looks only after both (judge=${judgeB2}).`)
  need(mergePrompt2.includes("b.txt must say v2"), `The join must know what was repaired before it, so that it does not come back:\n${mergePrompt2}`)
  const tasksB2 = c.tasks(qB2.id)
  const mergeB2 = tasksB2.find(t => t.title.includes("Bring it together"))
  const repairB2 = tasksB2.find(t => t.title.includes("Repair what the Angel found"))
  need(mergeB2 && repairB2 && mergeB2.n > repairB2.n && !repairB2.after.length, `The join must be the last task, got ${JSON.stringify(tasksB2.map(t => [t.n, t.title, t.after]))}.`)
  need(doneB2.merges === 1 && c.mainFile(p2, "shared.txt") === "from-A\nfrom-B\n" && c.mainFile(p2, "b.txt") === "v2\n",
    "Conflict: main must have merged shared.txt and repaired b.txt.")

  // Part 3: round 3 Judge failure goes stuck without losing `moved`, so Try again merges early before re-judging.
  const p3 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let judgeB3 = 0, repairCount3 = 0, mergedAfterAgain = false, mergePrompt3 = ""
  c.agent(byRole({
    leader: t => {
      const isA = t.message.includes("Stuck A during Judge")
      return json({
        summary: isA ? "A edits shared.txt." : "B edits shared.txt.",
        hard: 1,
        tasks: [{
          n: 1,
          title: isA ? "Write A3" : "Write B3",
          brief: "Edit shared.txt",
          role: "builder",
          done_means: "shared.txt edited",
          files: isA ? ["a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b.txt"],
          after: [],
        }],
        tests: ["shared.txt updated"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Write A3")) {
        t.write("shared.txt", "from-A\n")
        t.ship("A3 edits shared.txt")
        return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
      }
      t.write("shared.txt", "from-B\n")
      t.write("b.txt", "v1\n")
      t.ship("B3 edits shared.txt")
      return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
    },
    check: passCheck,
    repair: t => {
      if (t.title.includes("Bring it together")) {
        mergedAfterAgain = true
        mergePrompt3 = t.message
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
        t.write("shared.txt", "from-A\nfrom-B\n")
        t.ship("Merge origin/main after Try again")
        return json({ done: true, summary: "Merged after Try again", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
      }
      repairCount3++
      t.write("b.txt", `v${repairCount3 + 1}\n`)
      t.ship(`Repair attempt ${repairCount3}`)
      return json({ done: true, summary: `Updated b.txt v${repairCount3 + 1}`, checks: [{ what: "cat b.txt", passed: true, saw: `v${repairCount3 + 1}` }] })
    },
    judge: t => {
      if (t.title.includes("Stuck A during Judge")) return json({ passed: true, evidence: ["shared.txt has from-A"], problems: [] })
      judgeB3++
      if (judgeB3 <= 2) return json({ passed: false, evidence: ["still failing"], problems: [`round ${judgeB3} issue`] })
      if (judgeB3 === 3) return { text: "", status: "running" }
      return json({ passed: true, evidence: ["merged and ready"], problems: [] })
    },
  }))

  const qB3 = c.post(p3, { title: "Stuck B during Judge", goal: "shared.txt keeps both sides" })
  const judgingB3 = await c.waitFor(qB3.id, x => x.state === "judging" && x.round === 3 && !!x.judge && !x.judge.ended, 45_000)
  const qA3 = c.post(p3, { title: "Stuck A during Judge", goal: "shared.txt has from-A" })
  await c.waitFor(qA3.id, x => x.state === "delivered", 45_000)
  finishFakeThread(judgingB3.judge!.thread, json({ passed: false, evidence: ["round 3 fail"], problems: ["round 3 issue"] }))
  const stuckB3 = await c.waitFor(qB3.id, x => x.state === "stuck", 45_000)
  need(!!(stuckB3 as Kept).moved, "stuck() on round limit must keep quest.moved for Try again.")
  c.act(stuckB3, "again")
  const doneB3 = await c.waitFor(qB3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(mergedAfterAgain, "Try again must run earlyMerge before re-judging when moved was preserved.")
  need(mergePrompt3.includes("Repaired earlier, must not come back:")
    && mergePrompt3.includes("- round 1 issue")
    && mergePrompt3.includes("- round 2 issue")
    && mergePrompt3.includes("- round 3 issue"),
    `The join after Try again comes after the repair of round 3 and must list all three as repaired:\n${mergePrompt3}`)
  need(doneB3.state === "delivered" && c.mainFile(p3, "shared.txt") === "from-A\nfrom-B\n", "Stuck quest must deliver merged shared.txt after Try again.")
})
