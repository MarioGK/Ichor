/**
 * Trial scenarios for the shared schedule clock (src/schedules.ts, src/care.ts) and the upgraded make-believe T3 harness.
 */
import { Database } from "bun:sqlite"

export default async function (kit: any) {
  const { scenario, byRole, json, need, readFakeThread, seedProject, seedThread, t3Home, store, schedules, t3, leaders } = kit

  await scenario("busy night: care waits, says why and is done later the same day", async (c: any) => {
    const p = c.project({
      push: "alone",
      memory: [
        { id: "m-dup-1", text: "Always run bun run check before pushing.", at: 1_000 },
        { id: "m-dup-2", text: "Run bun run check before every push.", at: 2_000 },
      ],
    })

    // Hold builder in running state until we explicitly finish it, simulating a quest running from 03:00 to 05:00.
    let builderThread = ""
    let tidyPrompt = ""
    c.agent(byRole({
      leader: json({
        summary: "Write night.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write night", brief: "Create night.txt", role: "builder", done_means: "night.txt exists", files: ["night.txt"], after: [] }],
        tests: ["night.txt exists"],
        ask: false,
      }),
      builder: (t: any) => {
        builderThread = t.thread
        t.write("night.txt", "done\n")
        t.ship("Add night.txt")
        return { text: "", status: "running" as const }
      },
      check: json({ passed: true, checks: [{ what: "ok", passed: true, saw: "ok" }], problems: [] }),
      judge: json({ passed: true, evidence: ["night.txt exists"], problems: [] }),
      care: (t: any) => {
        tidyPrompt = t.message
        return json({
          join: [{ ids: [leaders.tag("m-dup-1"), leaders.tag("m-dup-2")], text: "Always run bun run check before pushing." }],
          drop: [],
        })
      },
    }))

    const at0200 = Date.parse("2026-04-10T02:00:00Z")
    const at0300 = Date.parse("2026-04-10T03:00:00Z")
    const at0530 = Date.parse("2026-04-10T05:30:00Z")

    schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } }, at0200)
    schedules.setSchedule({ id: "learn", on: false }, at0200)
    schedules.setSchedule({ id: "threads", on: false }, at0200)

    // Start a quest that stays in "working" through the 03:00-05:00 night window.
    const q = c.post(p, { title: "Nightly deploy", goal: "Write night.txt" })
    await c.waitUntil("builder thread started", () => builderThread && store.get("quest", q.id)?.state === "working")

    // Fake T3 refuses settling a running thread.
    const settleRunning = await t3.settle({ server: "alpha", thread: builderThread })
    need(!settleRunning.ok, `Settling a running thread must be refused, got ${JSON.stringify(settleRunning)}`)

    // At 03:00, workspace is busy -> care waits and says plainly why.
    await schedules.look(at0300)
    const waiting = store.get("schedule", "memory")!
    need(waiting.slot === at0300, `Expected slot ${at0300}, got ${waiting.slot}`)
    need(waiting.places?.[p.id]?.waits?.since === at0300 && waiting.places?.[p.id]?.waits?.why === `Quest ${q.n} is being built`,
      `Expected plain busy wait, got ${JSON.stringify(waiting.places?.[p.id])}`)
    need(store.all("routine").filter((r: any) => r.project === p.id && r.kind === "tidy").length === 0, "Care must not run while quest is building.")

    // Finish the quest so the workspace is quiet at 05:30 (outside the old 03:00-05:00 window!).
    kit.finishFakeThread(builderThread, json({ done: true, summary: "Created night.txt", checks: [{ what: "cat night.txt", passed: true, saw: "done" }] }))
    await c.waitFor(q.id, (x: any) => x.state === "delivered" && !!x.cleaned)

    // At 05:30 the same day, care runs, joins the duplicate notes, clears waits, and can be taken back.
    await schedules.look(at0530)
    need(tidyPrompt.includes("Always run bun run check"), "Real tidy agent did not run at 05:30.")
    const doneSched = store.get("schedule", "memory")!
    need(!doneSched.places?.[p.id]?.waits, `Wait must clear after care runs: ${JSON.stringify(doneSched.places)}`)
    need(doneSched.last === at0530 && doneSched.said?.includes("joined 2 notes"), `Bad schedule after care: ${JSON.stringify(doneSched)}`)
    const afterMem = store.get("project", p.id)!.memory ?? []
    need(afterMem.length === 1, `Expected 1 joined memory note, got ${afterMem.length}`)

    const tidyRoutine = store.all("routine").find((r: any) => r.project === p.id && r.kind === "tidy" && r.state === "done")
    need(!!tidyRoutine, "Expected completed tidy routine.")
    await schedules.takeBack(tidyRoutine.id)
    need((store.get("project", p.id)!.memory ?? []).length === 2, "takeBack must restore the 2 original memory notes.")

    // Also verify upgraded make-believe T3 helpers: seedProject (sqlite), seedThread, list --project by dir & id, settle & unsettle.
    const projDir = `${kit.root}/seeded-proj`
    seedProject({ id: "t3-proj-1", dir: projDir, title: "Seeded" })
    const db = new Database(`${t3Home}/userdata/statev2.sqlite`, { readonly: true })
    const row = db.query<{ project_id: string; title: string; workspace_root: string }, [string]>(
      "SELECT project_id, title, workspace_root FROM projection_projects WHERE project_id = ?",
    ).get("t3-proj-1")
    db.close()
    need(row && row.workspace_root === projDir && row.title === "Seeded", `Missing projection_projects row: ${JSON.stringify(row)}`)

    const seeded = seedThread({
      threadId: "thr-seeded-1",
      projectId: "t3-proj-1",
      title: "Owner thread",
      status: "completed",
      createdAt: "2026-04-01T00:00:00.000Z",
      updatedAt: "2026-04-02T00:00:00.000Z",
      waitingForInput: true,
      blockedOnThreadWait: true,
      pinned: true,
      snoozed: false,
      parentThreadId: "thr-parent",
    })
    const t3Bin = `${t3Home}/runtime/versions/trial/t3`
    const byDir = JSON.parse(new TextDecoder().decode(Bun.spawnSync([t3Bin, "thread", "list", "--project", projDir, "--json"]).stdout))
    const byId = JSON.parse(new TextDecoder().decode(Bun.spawnSync([t3Bin, "thread", "list", "--project", "t3-proj-1", "--json"]).stdout))
    need(byDir.length === 1 && byId.length === 1 && byId[0].threadId === seeded.threadId, "thread list --project must work by dir and projectId.")
    need(
      byId[0].createdAt === "2026-04-01T00:00:00.000Z"
      && byId[0].waitingForInput === true
      && byId[0].blockedOnThreadWait === true
      && byId[0].pinned === true
      && byId[0].snoozed === false
      && byId[0].parentThreadId === "thr-parent"
      && byId[0].projectId === "t3-proj-1",
      `Missing fields on thread list output: ${JSON.stringify(byId[0])}`,
    )
    need((await t3.settle({ server: "alpha", thread: seeded.threadId })).ok && readFakeThread(seeded.threadId)?.settled === true, "Could not settle seeded thread.")
    const unset = Bun.spawnSync([t3Bin, "thread", "unsettle", seeded.threadId])
    need(unset.exitCode === 0 && readFakeThread(seeded.threadId)?.settled === false, "thread unsettle failed.")
  })

  await scenario("busy night: workspace that is never quiet runs after 6 hours or skips at next slot with reason", async (c: any) => {
    // Workspace A: quest stays building past 6 hours, God is free -> runs anyway at 6 hours!
    const pA = c.project({
      name: "AlwaysBuilding",
      memory: [
        { id: "ma-1", text: "Keep commits small.", at: 1_000 },
        { id: "ma-2", text: "Make commits small and focused.", at: 2_000 },
      ],
    })
    // Workspace B: God stays in a turn all day and night -> cannot run even after 6 hours -> skipped when next slot arrives!
    const pB = c.project({
      name: "GodAlwaysBusy",
      memory: [
        { id: "mb-1", text: "Never skip checks.", at: 1_000 },
        { id: "mb-2", text: "Always run checks.", at: 2_000 },
      ],
    })

    c.agent(byRole({
      care: json({
        join: [{ ids: [leaders.tag("ma-1"), leaders.tag("ma-2")], text: "Keep commits small and focused." }],
        drop: [],
      }),
    }))

    const day1_0200 = Date.parse("2026-04-12T02:00:00Z")
    const day1_0300 = Date.parse("2026-04-12T03:00:00Z")
    const day1_0855 = Date.parse("2026-04-12T08:55:00Z")
    const day1_0900 = Date.parse("2026-04-12T09:00:00Z")
    const day2_0300 = Date.parse("2026-04-13T03:00:00Z")

    schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } }, day1_0200)
    schedules.setSchedule({ id: "learn", on: false }, day1_0200)
    schedules.setSchedule({ id: "threads", on: false }, day1_0200)

    store.save("quest", { id: "q-long", n: 7, project: pA.id, title: "Long build", goal: "Build", state: "working", round: 1, at: day1_0200 })
    store.save("project", { ...pB, god: { server: "alpha", thread: "thr-god-busy", link: "", model: "a/b:low", started: day1_0200 } })

    // 03:00: both wait with plain reasons.
    await schedules.look(day1_0300)
    let sched = store.get("schedule", "memory")!
    need(sched.places?.[pA.id]?.waits?.why === "Quest 7 is being built", `Bad pA wait: ${JSON.stringify(sched.places?.[pA.id])}`)
    need(sched.places?.[pB.id]?.waits?.why === "The God is in a turn", `Bad pB wait: ${JSON.stringify(sched.places?.[pB.id])}`)

    // 08:55 (5h 55m): neither has run yet.
    await schedules.look(day1_0855)
    need(store.all("routine").filter((r: any) => r.kind === "tidy").length === 0, "Neither workspace should run before 6 hours.")

    // 09:00 (6h 00m): pA runs anyway despite Quest 7 still building; pB still waits because its God is in a turn.
    await schedules.look(day1_0900)
    sched = store.get("schedule", "memory")!
    need((store.get("project", pA.id)!.memory ?? []).length === 1, "pA must run tidy after 6 hours even while quest is building.")
    need(!sched.places?.[pA.id]?.waits, "pA wait must be cleared after 6h fallback.")
    need(sched.places?.[pB.id]?.waits?.since === day1_0300 && sched.places?.[pB.id]?.waits?.why === "The God is in a turn", "pB must still wait while God is in a turn.")
    need(!sched.places?.[pB.id]?.skipped, "pB must not be marked skipped before next slot arrives.")

    // Day 2 03:00: next slot arrives while pB never got a quiet moment -> pB records skipped with time and reason!
    await schedules.look(day2_0300)
    sched = store.get("schedule", "memory")!
    need(sched.places?.[pB.id]?.skipped?.at === day2_0300 && sched.places?.[pB.id]?.skipped?.why === "The God is in a turn",
      `Expected pB skipped at Day 2 03:00 with reason, got ${JSON.stringify(sched.places?.[pB.id])}`)
    need(sched.places?.[pB.id]?.waits?.since === day2_0300, "pB should start waiting for Day 2 slot.")
  })
}
