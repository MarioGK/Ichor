/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { quests, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"

await scenario("a clash with main waits until the running repair is done, and is then solved once before the Angel", async c => {
  // A repair runs on src/quests.ts while main brings a conflict in src/quests.ts: no join is made until the repair is done.
  {
    const p = c.project({ push: "alone" }, { "src/quests.ts": "base\n" })
    let repairTurn: Turn | undefined
    let repairDone = false, mergeStarted = false, mergeStartedBeforeRepairDone = false
    let judgeCalls = 0
    const order: string[] = []

    c.agent(byRole({
      leader: t => {
        const isOther = t.message.includes("Conflicting main quest")
        return json({
          summary: isOther ? "Other quest edits src/quests.ts." : "Main quest edits src/quests.ts.",
          hard: 1,
          tasks: [{ n: 1, title: isOther ? "Other edit" : "Initial edit", brief: "Edit src/quests.ts", role: "builder", done_means: "ok", files: ["src/quests.ts"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Other edit")) {
          t.write("src/quests.ts", "from-other-main\n")
          t.ship("other edits src/quests.ts")
          return json({ done: true, summary: "Other updated src/quests.ts", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        t.write("src/quests.ts", "from-initial\n")
        t.ship("initial edit")
        return json({ done: true, summary: "Initial edit", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      repair: t => {
        if (t.title.includes("Bring it together")) {
          mergeStarted = true
          if (!repairDone) mergeStartedBeforeRepairDone = true
          order.push("MERGE")
          t.git("fetch", "-q", "origin")
          try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
          t.write("src/quests.ts", "from-other-main\nfrom-repair\n")
          t.ship("merge keeping repair and main")
          return json({ done: true, summary: "Merged both sides", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        repairTurn = t
        order.push("REPAIR_START")
        return { status: "running", text: "" }
      },
      judge: t => {
        if (t.message.includes("Conflicting main quest")) {
          return json({ passed: true, evidence: ["other ok"], problems: [] })
        }
        judgeCalls++
        if (judgeCalls === 1) {
          return json({ passed: false, evidence: ["round 1"], problems: ["src/quests.ts needs repair"], files: ["src/quests.ts"] })
        }
        return json({ passed: true, evidence: ["round 2 ok"], problems: [] })
      },
    }))

    const qMain = c.post(p, { title: "Main quest repair", goal: "Main quest repair edits src/quests.ts" })
    await c.waitUntil("Repair task is running on src/quests.ts", () =>
      c.tasks(qMain.id).find(t => t.role === "repair" && t.state === "running" && !!t.run))

    // Now another quest lands a conflicting change in src/quests.ts on main while the repair is running.
    const qOther = c.post(p, { title: "Conflicting main quest", goal: "Conflicting main quest edits src/quests.ts" })
    await c.waitFor(qOther.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

    for (let i = 0; i < 5; i++) { quests.tick(); await Bun.sleep(25) }
    need(!mergeStarted && !c.tasks(qMain.id).some(t => t.title.includes("Bring it together")), "No join may be made while the repair is still running.")

    repairTurn!.write("src/quests.ts", "from-repair\n")
    repairTurn!.ship("repair src/quests.ts")
    repairDone = true
    order.push("REPAIR_DONE")
    finishFakeThread(repairTurn!.thread, json({ done: true, summary: "Repaired src/quests.ts", checks: [{ what: "ok", passed: true, saw: "ok" }] }))

    const doneMain = await c.waitFor(qMain.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(!mergeStartedBeforeRepairDone, "Merge task started before repair finished.")
    need(order.join(",") === "REPAIR_START,REPAIR_DONE,MERGE", `Unexpected order: ${order.join(",")}`)
    need(judgeCalls === 2 && c.tasks(qMain.id).filter(t => t.title.includes("Bring it together")).length === 1, `One join and two looks of the Angel, got judge=${judgeCalls} tasks=${c.tasks(qMain.id).map(t => t.title).join(", ")}.`)
    need(doneMain.state === "delivered" && c.mainFile(p, "src/quests.ts") === "from-other-main\nfrom-repair\n", `Unexpected final src/quests.ts: ${c.mainFile(p, "src/quests.ts")}`)
  }
})
