/**
 * End-to-end trial scenarios for clearing ended Ichor threads, quiet owner threads, safe worktrees,
 * and taking back settled threads (src/threads.ts, src/cleanup.ts, src/t3.ts).
 */
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { touchFakeThread } from "../trial-kit.ts"

export default async function (kit: any) {
  const {
    scenario,
    need,
    gitCmd,
    readFakeThread,
    refuseSettle,
    seedProject,
    seedThread,
    t3Home,
    root,
    store,
    schedules,
    threads,
  } = kit

  const HOUR = 3_600_000
  const DAY = 86_400_000

  function setupWorkspace(
    c: any,
    overrides: Record<string, unknown> = {},
    seedFiles: Record<string, string> = { "README.md": "# Trial\n", ".gitignore": "node_modules/\n.env\n.env.example\n" },
  ) {
    const p = c.project({ push: "alone", ...overrides }, seedFiles)
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])
    const t3Proj = seedProject({ id: `t3-${p.id}`, dir: projDir, title: p.name })
    return { p, projDir, t3Proj }
  }

  function addWorktree(projDir: string, branch: string, wtPath: string, ageMs?: number) {
    mkdirSync(dirname(wtPath), { recursive: true })
    gitCmd(["worktree", "add", "-q", "-b", branch, wtPath, "origin/main"], projDir)
    if (ageMs !== undefined) {
      const t = new Date(Date.now() - ageMs)
      utimesSync(wtPath, t, t)
    }
    return wtPath
  }

  async function runThreadsNow() {
    schedules.ensureDefaults()
    const r = schedules.runNow("threads")
    for (const end = Date.now() + 30_000; Date.now() < end;) {
      const cur = store.get("routine", r.id)
      if (cur && cur.state !== "running") return cur
      await Bun.sleep(40)
    }
    throw new Error("Timed out waiting for threads routine to finish.")
  }

  // 1. Running threads
  await scenario("threads: running thread and active store run stay unsettled with worktree intact", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const oldAt = Date.now() - 2 * HOUR

    const wtRunning = addWorktree(projDir, "ichor/care-run1", `${t3Home}/worktrees/care-run1`, 2 * HOUR)
    const wtActiveRun = addWorktree(projDir, "ichor/care-act1", `${t3Home}/worktrees/care-act1`, 2 * HOUR)

    const tRun = seedThread({
      threadId: "thr-running-1",
      projectId: t3Proj.id,
      projectDir: projDir,
      title: "[CARE] Running tidy",
      status: "running",
      branch: "ichor/care-run1",
      worktree: wtRunning,
      createdAt: oldAt,
      updatedAt: oldAt,
    })
    const tActive = seedThread({
      threadId: "thr-active-store-1",
      projectId: t3Proj.id,
      projectDir: projDir,
      title: "[CARE] Active in store",
      status: "completed",
      branch: "ichor/care-act1",
      worktree: wtActiveRun,
      createdAt: oldAt,
      updatedAt: oldAt,
    })
    store.save("routine", {
      id: "r-running-care",
      project: p.id,
      kind: "tidy",
      state: "running",
      at: oldAt,
      run: { server: "alpha", thread: tActive.threadId, link: "", model: "a/b", branch: "ichor/care-act1", started: oldAt },
    })

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done, got ${JSON.stringify(res)}`)
    need(readFakeThread(tRun.threadId)?.settled === false, "Running thread must stay unsettled.")
    need(readFakeThread(tActive.threadId)?.settled === false, "Thread pointed to by active store run must stay unsettled.")
    need(existsSync(wtRunning), "Worktree of running thread must stay.")
    need(existsSync(wtActiveRun), "Worktree of active store run must stay.")
    need(!res.threads?.length, `Nothing should be settled, got ${JSON.stringify(res.threads)}`)
  })

  // 2. Waiting for an answer (waitingForInput, pendingRequestCount, blockedOnThreadWait, pendingBackgroundTasks, pinned)
  await scenario("threads: waiting for an answer, blocked, background tasks and pinned stay unsettled", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const oldAt = Date.now() - 2 * HOUR

    const q = store.save("quest", {
      id: "q-wait", n: 12, project: p.id, title: "Waiting", goal: "g",
      state: "delivered", round: 1, at: oldAt, ended: oldAt, cleaned: true,
      threads: ["thr-wait-input", "thr-wait-req", "thr-blocked", "thr-bg", "thr-pinned"],
    })
    need(q.n === 12, "Saved quest")

    const tInput = seedThread({
      threadId: "thr-wait-input", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q12][T1][BUILDER] Waiting input", status: "completed", branch: "ichor/q12-1",
      waitingForInput: true, createdAt: oldAt, updatedAt: oldAt,
    })
    // pendingRequestCount > 0 catches question on thread show even if waitingForInput wasn't set on list
    const tReq = seedThread({
      threadId: "thr-wait-req", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q12][T2][BUILDER] Pending request", status: "idle", branch: "ichor/q12-2",
      waitingForInput: false, pendingRequestCount: 1, createdAt: oldAt, updatedAt: oldAt,
    })
    const tBlocked = seedThread({
      threadId: "thr-blocked", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q12][T3][BUILDER] Blocked", status: "completed", branch: "ichor/q12-3",
      blockedOnThreadWait: true, createdAt: oldAt, updatedAt: oldAt,
    })
    const tBg = seedThread({
      threadId: "thr-bg", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q12][T4][BUILDER] Background", status: "completed", branch: "ichor/q12-4",
      pendingBackgroundTasks: [{ id: "bg-1" }, { id: "bg-2" }], createdAt: oldAt, updatedAt: oldAt,
    })
    const tPinned = seedThread({
      threadId: "thr-pinned", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q12][T5][BUILDER] Pinned", status: "completed", branch: "ichor/q12-5",
      pinned: true, createdAt: oldAt, updatedAt: oldAt,
    })

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done, got ${JSON.stringify(res)}`)
    for (const t of [tInput, tReq, tBlocked, tBg, tPinned]) {
      need(readFakeThread(t.threadId)?.settled === false, `Thread ${t.threadId} must stay unsettled.`)
    }
    need(!res.threads?.length, `Expected 0 settled threads, got ${JSON.stringify(res.threads)}`)
    need(!res.changes?.length, `Expected no Left/unknown lines, got ${JSON.stringify(res.changes)}`)
  })

  // 3. Ended quest, check, Judge, care, old God, lost start, child thread, uncleaned quest, open quest
  await scenario("threads: ended quest, check, Judge, care, old God and lost start are settled and safe folders go", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const oldAt = Date.now() - 2 * HOUR

    // Present God (must stay)
    const wtCurGod = addWorktree(projDir, "ichor/god-cur1", `${t3Home}/worktrees/god-cur1`, 3 * HOUR)
    const tCurGod = seedThread({
      threadId: "thr-god-cur", projectId: t3Proj.id, projectDir: projDir,
      title: `[GOD] ${p.name}`, status: "completed", branch: "ichor/god-cur1", worktree: wtCurGod,
      createdAt: oldAt, updatedAt: oldAt,
    })
    store.save("project", {
      ...p,
      god: { server: "alpha", thread: tCurGod.threadId, link: tCurGod.link, model: "a/b", branch: "ichor/god-cur1", started: oldAt, ended: oldAt },
    })

    // Ended cleaned quest 20 (builder + check + Judge + child thread + safe worktree in cleanup.left)
    const wtQ20 = addWorktree(projDir, "ichor/q20-1-late", `${t3Home}/worktrees/q20-1-late`, 2 * HOUR)
    const tQ20Builder = seedThread({
      threadId: "thr-q20-builder", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q20][T1][BUILDER] Build feature", status: "completed", branch: "ichor/q20-1-late", worktree: wtQ20,
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tQ20Check = seedThread({
      threadId: "thr-q20-check", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q20][T1][CHECK] Verify feature", status: "idle", branch: "ichor/q20-1-check-1",
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tQ20Judge = seedThread({
      threadId: "thr-q20-judge", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q20][ANGEL R1] Final check", status: "failed", branch: "ichor/q20-judge-1",
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tQ20Child = seedThread({
      threadId: "thr-q20-child", projectId: t3Proj.id, projectDir: projDir,
      title: "Subagent research", status: "completed", parentThreadId: tQ20Builder.threadId,
      createdAt: oldAt, updatedAt: oldAt,
    })
    const q20 = store.save("quest", {
      id: "q-20", n: 20, project: p.id, title: "Ended quest", goal: "g",
      state: "delivered", round: 1, at: oldAt, ended: oldAt, closed: true, cleaned: true,
      judge: { server: "alpha", thread: tQ20Judge.threadId, link: "", model: "a/b", branch: "ichor/q20-judge-1", started: oldAt, ended: oldAt },
      threads: [tQ20Builder.threadId, tQ20Check.threadId, tQ20Judge.threadId],
      cleanup: {
        tries: 1,
        at: oldAt,
        left: [
          { kind: "thread", server: "alpha", thread: tQ20Builder.threadId, why: "busy" },
          { kind: "worktree", server: "alpha", path: wtQ20, why: "its thread is not settled", final: false },
        ],
      },
    })
    store.save("task", {
      id: "t-20-1", quest: q20.id, n: 1, title: "Build", brief: "b", after: [], state: "done", tries: 1,
      run: { server: "alpha", thread: tQ20Builder.threadId, link: "", model: "a/b", branch: "ichor/q20-1-late", started: oldAt, ended: oldAt },
      check: { server: "alpha", thread: tQ20Check.threadId, link: "", model: "a/b", branch: "ichor/q20-1-check-1", started: oldAt, ended: oldAt },
    })

    // Ended UNCLEANED quest 21 (cleanQuest still works on it -> must be left alone!)
    const wtQ21 = addWorktree(projDir, "ichor/q21-1-wait", `${t3Home}/worktrees/q21-1-wait`, 2 * HOUR)
    const tQ21 = seedThread({
      threadId: "thr-q21-wait", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q21][T1][BUILDER] Still cleaning", status: "completed", branch: "ichor/q21-1-wait", worktree: wtQ21,
      createdAt: oldAt, updatedAt: oldAt,
    })
    store.save("quest", {
      id: "q-21", n: 21, project: p.id, title: "Uncleaned quest", goal: "g",
      state: "delivered", round: 1, at: oldAt, ended: oldAt, closed: true, cleaned: false,
      threads: [tQ21.threadId],
    })

    // Open quest 22: current leader stays & worktree stays, replaced old leader settles!
    const wtQ22 = addWorktree(projDir, "ichor/q22-plan-1", `${t3Home}/worktrees/q22-plan-1`, 2 * HOUR)
    const tQ22Cur = seedThread({
      threadId: "thr-q22-cur", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q22][LEADER] Current", status: "completed", branch: "ichor/q22-plan-2",
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tQ22Old = seedThread({
      threadId: "thr-q22-old", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q22][LEADER] Replaced", status: "completed", branch: "ichor/q22-plan-1", worktree: wtQ22,
      createdAt: oldAt, updatedAt: oldAt,
    })
    store.save("quest", {
      id: "q-22", n: 22, project: p.id, title: "Open quest", goal: "g",
      state: "asking", round: 1, at: oldAt,
      leader: { server: "alpha", thread: tQ22Cur.threadId, link: "", model: "a/b", branch: "ichor/q22-plan-2", started: oldAt, ended: oldAt },
      threads: [tQ22Old.threadId, tQ22Cur.threadId],
    })

    // Ended care thread + >1h safe worktree
    const wtCare = addWorktree(projDir, "ichor/care-old1", `${t3Home}/worktrees/care-old1`, 2 * HOUR)
    const tCare = seedThread({
      threadId: "thr-care-old", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Tidy up`, status: "completed", branch: "ichor/care-old1", worktree: wtCare,
      createdAt: oldAt, updatedAt: oldAt,
    })
    store.save("routine", {
      id: "r-care-old", project: p.id, kind: "tidy", state: "done", at: oldAt, ended: oldAt,
      run: { server: "alpha", thread: tCare.threadId, link: "", model: "a/b", branch: "ichor/care-old1", started: oldAt, ended: oldAt },
    })

    // Old God thread + >1h safe worktree
    const wtOldGod = addWorktree(projDir, "ichor/god-old1", `${t3Home}/worktrees/god-old1`, 2 * HOUR)
    const tOldGod = seedThread({
      threadId: "thr-god-old", projectId: t3Proj.id, projectDir: projDir,
      title: `[GOD] ${p.name} #old001`, status: "stopped", branch: "ichor/god-old1", worktree: wtOldGod,
      createdAt: oldAt, updatedAt: oldAt,
    })

    // Lost start (not in store at all, [Q99] + ichor/ branch)
    const tLost = seedThread({
      threadId: "thr-lost-99", projectId: t3Proj.id, projectDir: projDir,
      title: "[Q99][T1][BUILDER] Lost start", status: "completed", branch: "ichor/q99-1-lost",
      createdAt: oldAt, updatedAt: oldAt,
    })

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done, got ${JSON.stringify(res)}`)

    for (const id of [tQ20Builder.threadId, tQ20Check.threadId, tQ20Judge.threadId, tQ20Child.threadId, tQ22Old.threadId, tCare.threadId, tOldGod.threadId, tLost.threadId]) {
      need(readFakeThread(id)?.settled === true, `Expected ${id} to be settled.`)
    }
    need(readFakeThread(tCurGod.threadId)?.settled === false, "Present God must stay unsettled.")
    need(readFakeThread(tQ21.threadId)?.settled === false, "Uncleaned quest thread must stay unsettled.")
    need(readFakeThread(tQ22Cur.threadId)?.settled === false, "Open quest named thread must stay unsettled.")

    need(!existsSync(wtQ20), "Safe worktree of ended quest 20 must be removed.")
    need(!existsSync(wtCare), "Safe old care worktree must be removed.")
    need(!existsSync(wtOldGod), "Safe old God worktree must be removed.")
    need(existsSync(wtCurGod), "Present God worktree must stay.")
    need(existsSync(wtQ21), "Uncleaned quest worktree must stay.")
    need(existsSync(wtQ22), "Open quest worktree must stay untouched.")

    const q20After = store.get("quest", q20.id)!
    need(q20After.cleanup?.left.length === 0, `Expected quest 20 cleanup.left to be cleared, got ${JSON.stringify(q20After.cleanup?.left)}`)
    need((res.changes ?? []).some((c: string) => /removed \d+ folders?.*do not come back/i.test(c)), `Expected removed folders note, got ${JSON.stringify(res.changes)}`)
  })

  // 4. The God's present thread, with and without project.god
  await scenario("threads: God's present thread is protected with project.god, halls, and without project.god", async (c: any) => {
    const oldAt = Date.now() - 3 * HOUR
    const newerAt = Date.now() - 2 * HOUR

    // Workspace A: has project.god and halls (both ended!) -> both protected; older God thread settled
    const { p: pA, projDir: dirA, t3Proj: t3A } = setupWorkspace(c, { name: "AlphaProj" })
    const wtAGod = addWorktree(dirA, "ichor/god-a-cur", `${t3Home}/worktrees/god-a-cur`, 3 * HOUR)
    const wtAHall = addWorktree(dirA, "ichor/god-a-hall", `${t3Home}/worktrees/god-a-hall`, 3 * HOUR)
    const wtAOld = addWorktree(dirA, "ichor/god-a-old", `${t3Home}/worktrees/god-a-old`, 3 * HOUR)
    const tAGod = seedThread({
      threadId: "thr-a-god", projectId: t3A.id, projectDir: dirA,
      title: "[GOD] AlphaProj", status: "completed", branch: "ichor/god-a-cur", worktree: wtAGod,
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tAHall = seedThread({
      threadId: "thr-a-hall", projectId: t3A.id, projectDir: dirA,
      title: "[GOD] AlphaProj · Room r1", status: "completed", branch: "ichor/god-a-hall", worktree: wtAHall,
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tAOld = seedThread({
      threadId: "thr-a-old", projectId: t3A.id, projectDir: dirA,
      title: "[GOD] AlphaProj #prev01", status: "completed", branch: "ichor/god-a-old", worktree: wtAOld,
      createdAt: oldAt, updatedAt: oldAt,
    })
    store.save("project", {
      ...pA,
      god: { server: "alpha", thread: tAGod.threadId, link: "", model: "a/b", branch: "ichor/god-a-cur", started: oldAt, ended: oldAt },
      memberGod: { server: "alpha", thread: tAHall.threadId, link: "", model: "a/b", branch: "ichor/god-a-hall", started: oldAt, ended: oldAt },
    })

    // Workspace B: project.god is MISSING -> newest unsettled [GOD] BetaProj stays, older one is settled
    const { projDir: dirB, t3Proj: t3B } = setupWorkspace(c, { name: "BetaProj", god: undefined })
    const wtBNew = addWorktree(dirB, "ichor/god-b-new", `${t3Home}/worktrees/god-b-new`, 3 * HOUR)
    const wtBOld = addWorktree(dirB, "ichor/god-b-old", `${t3Home}/worktrees/god-b-old`, 3 * HOUR)
    const tBNew = seedThread({
      threadId: "thr-b-new", projectId: t3B.id, projectDir: dirB,
      title: "[GOD] BetaProj", status: "completed", branch: "ichor/god-b-new", worktree: wtBNew,
      createdAt: oldAt, updatedAt: newerAt,
    })
    const tBOld = seedThread({
      threadId: "thr-b-old", projectId: t3B.id, projectDir: dirB,
      title: "[GOD] BetaProj", status: "completed", branch: "ichor/god-b-old", worktree: wtBOld,
      createdAt: oldAt, updatedAt: oldAt,
    })

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done, got ${JSON.stringify(res)}`)
    need(readFakeThread(tAGod.threadId)?.settled === false && existsSync(wtAGod), "project.god must stay unsettled with its worktree.")
    need(readFakeThread(tAHall.threadId)?.settled === false && existsSync(wtAHall), "halls entry must stay unsettled with its worktree.")
    need(readFakeThread(tAOld.threadId)?.settled === true && !existsSync(wtAOld), "Older God thread on A must settle and its folder go.")
    need(readFakeThread(tBNew.threadId)?.settled === false && existsSync(wtBNew), "Newest unsettled [GOD] without project.god must stay.")
    need(readFakeThread(tBOld.threadId)?.settled === true && !existsSync(wtBOld), "Older [GOD] without project.god must settle and its folder go.")
  })

  // 5. A start under way (< 30 minutes old thread; < 1 hour old care/god worktree)
  await scenario("threads: a start under way and young care worktrees stay untouched", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const recentAt = Date.now() - 10 * 60_000
    const oldAt = Date.now() - 2 * HOUR

    // Recently created (< 30m)
    const tRecentCreated = seedThread({
      threadId: "thr-recent-created", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Tidy up`, status: "completed", branch: "ichor/care-new1",
      createdAt: recentAt, updatedAt: recentAt,
    })
    // Created long ago, updated < 30m ago
    const tRecentUpdated = seedThread({
      threadId: "thr-recent-updated", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Improve`, status: "completed", branch: "ichor/care-new2",
      createdAt: oldAt, updatedAt: recentAt,
    })
    // Settled care thread whose worktree is only 20 minutes old (< 1 hour)
    const wtYoung = addWorktree(projDir, "ichor/care-young", `${t3Home}/worktrees/care-young`, 20 * 60_000)
    seedThread({
      threadId: "thr-settled-young-wt", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Young wt`, status: "completed", branch: "ichor/care-young", worktree: wtYoung,
      settled: true, createdAt: oldAt, updatedAt: oldAt,
    })

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done, got ${JSON.stringify(res)}`)
    need(readFakeThread(tRecentCreated.threadId)?.settled === false, "Thread created < 30m ago must stay unsettled.")
    need(readFakeThread(tRecentUpdated.threadId)?.settled === false, "Thread updated < 30m ago must stay unsettled.")
    need(existsSync(wtYoung), "Care worktree younger than 1 hour must stay.")
  })

  // 6. Not Ichor's (counted, untouched, then settled after switching on, its worktree with uncommitted work untouched, no owner titles logged)
  await scenario("threads: owner threads are counted first, settled only when switched on, titles never logged and worktree untouched", async (c: any) => {
    // Set up a separate non-Ichor owner git repo + worktree with uncommitted work
    const ownerBare = kit.makeBareRepo({ "notes.txt": "private\n" })
    const ownerDir = `${root}/owner-repo`
    gitCmd(["clone", "-q", ownerBare, ownerDir])
    const ownerProj = seedProject({ id: "t3-owner-proj", dir: ownerDir, title: "Owner Personal Repo" })
    const ownerWt = `${t3Home}/worktrees/owner-dirty-wt`
    gitCmd(["worktree", "add", "-q", "-b", "feat/secret-plan", ownerWt, "origin/main"], ownerDir)
    writeFileSync(join(ownerWt, "draft.txt"), "uncommitted private work\n")

    const old10d = Date.now() - 10 * DAY
    const recent2d = Date.now() - 2 * DAY
    const secretTitle1 = "TOP_SECRET_SALARY_REVIEW_2026"
    const secretTitle2 = "[Q1] SECRET_TAX_NOTES_ON_MAIN"

    const tOwnQuiet1 = seedThread({
      threadId: "thr-own-q1", projectId: ownerProj.id, projectDir: ownerDir,
      title: secretTitle1, status: "completed", branch: "feat/secret-plan", worktree: ownerWt,
      createdAt: old10d, updatedAt: old10d,
    })
    // Looks like [Q1] in title, but branch is "main" (not ichor/) -> belongs to owner!
    const tOwnLookalike = seedThread({
      threadId: "thr-own-q2", projectId: ownerProj.id, projectDir: ownerDir,
      title: secretTitle2, status: "idle", branch: "main",
      createdAt: old10d, updatedAt: old10d,
    })
    const tOwnRecent = seedThread({
      threadId: "thr-own-recent", projectId: ownerProj.id, projectDir: ownerDir,
      title: "SECRET_RECENT_THREAD", status: "completed", createdAt: old10d, updatedAt: recent2d,
    })
    const tOwnSnoozed = seedThread({
      threadId: "thr-own-snoozed", projectId: ownerProj.id, projectDir: ownerDir,
      title: "SECRET_SNOOZED_THREAD", status: "completed", snoozed: true, createdAt: old10d, updatedAt: old10d,
    })
    const tOwnPinned = seedThread({
      threadId: "thr-own-pinned", projectId: ownerProj.id, projectDir: ownerDir,
      title: "SECRET_PINNED_THREAD", status: "completed", pinned: true, createdAt: old10d, updatedAt: old10d,
    })
    const tOwnRunning = seedThread({
      threadId: "thr-own-running", projectId: ownerProj.id, projectDir: ownerDir,
      title: "SECRET_RUNNING_THREAD", status: "running", createdAt: old10d, updatedAt: old10d,
    })

    // Capture console output to verify NO owner thread title is ever logged
    const logs: string[] = []
    const origLog = console.log, origWarn = console.warn, origErr = console.error
    const capture = (...args: unknown[]) => { logs.push(args.map(String).join(" ")) }
    console.log = capture; console.warn = capture; console.error = capture

    try {
      // Pass 1: Server.quiet is off by default -> counted only, nothing settled
      const res1 = await runThreadsNow()
      need(res1.state === "done", `Expected done on pass 1, got ${JSON.stringify(res1)}`)
      const sched1 = store.get("schedule", "threads")!
      need(sched1.own?.alpha?.quiet === 2 && sched1.own.alpha.days === 7 && !sched1.own.alpha.why,
        `Expected 2 quiet owner threads counted (7d), got ${JSON.stringify(sched1.own)}`)
      for (const t of [tOwnQuiet1, tOwnLookalike, tOwnRecent, tOwnSnoozed, tOwnPinned, tOwnRunning]) {
        need(readFakeThread(t.threadId)?.settled === false, `Pass 1 must leave owner thread ${t.threadId} unsettled.`)
      }

      // Pass 2: Switch Server.quiet on for alpha with 7 days -> only the 2 quiet ones settle, worktree untouched
      const alpha = store.get("server", "alpha")!
      store.save("server", { ...alpha, quietThreads: { on: true, days: 7 } })
      const res2 = await runThreadsNow()
      need(res2.state === "done", `Expected done on pass 2, got ${JSON.stringify(res2)}`)
      need(readFakeThread(tOwnQuiet1.threadId)?.settled === true, "Quiet owner thread 1 must settle when switched on.")
      need(readFakeThread(tOwnLookalike.threadId)?.settled === true, "Quiet owner thread 2 must settle when switched on.")
      for (const t of [tOwnRecent, tOwnSnoozed, tOwnPinned, tOwnRunning]) {
        need(readFakeThread(t.threadId)?.settled === false, `Non-quiet owner thread ${t.threadId} must stay unsettled.`)
      }
      need(existsSync(ownerWt) && existsSync(join(ownerWt, "draft.txt")), "Owner worktree and uncommitted work must stay untouched.")

      const ownSettled = (res2.threads ?? []).filter((x: any) => x.own === true)
      need(ownSettled.length === 2, `Expected 2 own:true entries in Routine.threads, got ${JSON.stringify(res2.threads)}`)

      const sched2 = store.get("schedule", "threads")!
      need(sched2.own?.alpha?.quiet === 0 && !sched2.own.alpha.why, `Expected 0 remaining quiet after settling, got ${JSON.stringify(sched2.own)}`)

      // Verify zero owner thread titles leaked into logs, changes, why, or Routine.threads
      const dumped = JSON.stringify({ logs, res1, res2, sched1, sched2 })
      for (const secret of [secretTitle1, secretTitle2, "SECRET_RECENT_THREAD", "SECRET_SNOOZED_THREAD", "SECRET_PINNED_THREAD", "SECRET_RUNNING_THREAD"]) {
        need(!dumped.includes(secret), `Owner thread title leaked: ${secret}`)
      }
    } finally {
      console.log = origLog; console.warn = origWarn; console.error = origErr
    }
  })

  // 7. Taking back and the next run leaving them alone (including reporting failed unsettle and removed folders warning)
  await scenario("threads: taking back unsettles threads, names failures, keeps them on next run and warns about removed folders", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const oldAt = Date.now() - 2 * HOUR
    const old10d = Date.now() - 10 * DAY

    const wtCare = addWorktree(projDir, "ichor/care-tb1", `${t3Home}/worktrees/care-tb1`, 2 * HOUR)
    const tCare = seedThread({
      threadId: "thr-tb-care", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Tidy up`, status: "completed", branch: "ichor/care-tb1", worktree: wtCare,
      createdAt: oldAt, updatedAt: oldAt,
    })
    gitCmd(["branch", "ichor/care-tb2", "origin/main"], projDir)
    const tGoneLater = seedThread({
      threadId: "thr-tb-gone", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Will vanish`, status: "completed", branch: "ichor/care-tb2",
      createdAt: oldAt, updatedAt: oldAt,
    })
    for (const t of [tCare, tGoneLater]) {
      store.save("routine", { id: t.threadId, project: p.id, kind: "tidy", state: "done", at: oldAt, ended: oldAt,
        run: { server: "alpha", thread: t.threadId, link: t.link, branch: t.branch, model: t.model, started: oldAt, ended: oldAt } })
    }
    const tOwn = seedThread({
      threadId: "thr-tb-own", projectId: t3Proj.id, projectDir: projDir,
      title: "PRIVATE_OWNER_TAKEBACK_TITLE", status: "completed",
      createdAt: old10d, updatedAt: old10d,
    })
    const alpha = store.get("server", "alpha")!
    store.save("server", { ...alpha, quietThreads: { on: true, days: 7 } })

    const res1 = await runThreadsNow()
    need(res1.state === "done" && res1.threads?.length === 3, `Expected 3 settled threads, got ${JSON.stringify(res1)}`)
    // T3 updates the thread on settlement. Its folder is eligible on a later quiet pass.
    touchFakeThread(tCare.threadId, new Date(oldAt).toISOString())
    await runThreadsNow()
    need(!existsSync(wtCare), "Safe care worktree should be removed.")

    // Delete one settled thread file so unsettle fails for it and takeBack must report the failure.
    rmSync(`${t3Home}/threads/${tGoneLater.threadId}.json`)

    const undone = await schedules.takeBack(res1.id)
    need(undone.state === "done" && undone.threads?.length === 1 && undone.threads[0]?.thread === tGoneLater.threadId,
      `Only the failed restore must remain available for retry, got ${JSON.stringify(undone)}`)
    need(readFakeThread(tCare.threadId)?.settled === false, "Care thread must be unsettled by takeBack.")
    need(readFakeThread(tOwn.threadId)?.settled === false, "Owner thread must be unsettled by takeBack.")
    need(undone.why?.includes(tGoneLater.threadId) && /no longer available/i.test(undone.why), `takeBack must name failed thread and reason: ${undone.why}`)
    need(/removed folders do not come back/i.test(undone.why ?? ""), `takeBack must say removed folders do not come back: ${undone.why}`)
    need(!undone.why?.includes("PRIVATE_OWNER_TAKEBACK_TITLE"), "Owner title must not appear in takeBack text.")

    const sched = store.get("schedule", "threads")!
    need(sched.keep?.includes(tCare.threadId) && sched.keep?.includes(tOwn.threadId), `Schedule.keep must hold taken-back IDs: ${JSON.stringify(sched.keep)}`)

    // Next run must leave the taken-back threads alone!
    const res2 = await runThreadsNow()
    need(res2.state === "done", `Expected second run done, got ${JSON.stringify(res2)}`)
    need(readFakeThread(tCare.threadId)?.settled === false, "Next run must leave taken-back care thread alone.")
    need(readFakeThread(tOwn.threadId)?.settled === false, "Next run must leave taken-back owner thread alone.")
    need(!res2.threads?.length, `Next run must settle nothing, got ${JSON.stringify(res2.threads)}`)
  })

  // 8. Unsafe worktrees stay (dirty, unpushed, .env, outside, locked, unknown branch on server)
  await scenario("threads: unsafe care and God worktrees stay while safe old ones go, and unknown branch halts server removal", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const oldAt = Date.now() - 3 * HOUR

    const ageDir = (p: string, ms: number) => { const t = new Date(Date.now() - ms); utimesSync(p, t, t) }

    const wtSafe = addWorktree(projDir, "ichor/care-safe", `${t3Home}/worktrees/care-safe`, 2 * HOUR)
    const wtDirty = addWorktree(projDir, "ichor/care-dirty", `${t3Home}/worktrees/care-dirty`)
    writeFileSync(join(wtDirty, "dirty.txt"), "unsaved\n")
    ageDir(wtDirty, 2 * HOUR)

    const wtUnpushed = addWorktree(projDir, "ichor/god-unpushed", `${t3Home}/worktrees/god-unpushed`)
    writeFileSync(join(wtUnpushed, "local.txt"), "local\n")
    gitCmd(["add", "local.txt"], wtUnpushed)
    gitCmd(["commit", "-q", "-m", "Local only"], wtUnpushed)
    ageDir(wtUnpushed, 2 * HOUR)

    const wtEnv = addWorktree(projDir, "ichor/care-env", `${t3Home}/worktrees/care-env`)
    writeFileSync(join(wtEnv, ".env"), "SECRET=1\n")
    ageDir(wtEnv, 2 * HOUR)

    const wtOutside = addWorktree(projDir, "ichor/god-outside", `${root}/outside-god-wt`, 2 * HOUR)

    const wtLocked = addWorktree(projDir, "ichor/care-locked", `${t3Home}/worktrees/care-locked`)
    gitCmd(["worktree", "lock", wtLocked], projDir)
    ageDir(wtLocked, 2 * HOUR)

    // Refused-to-settle thread must also keep its worktree AND be named with its reason
    const wtRefused = addWorktree(projDir, "ichor/care-refused", `${t3Home}/worktrees/care-refused`, 2 * HOUR)
    const tRefused = seedThread({
      threadId: "thr-care-refused", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Refused`, status: "completed", branch: "ichor/care-refused", worktree: wtRefused,
      createdAt: oldAt, updatedAt: oldAt,
    })
    refuseSettle(tRefused.threadId, 1, "still running background work")

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done, got ${JSON.stringify(res)}`)
    need(!existsSync(wtSafe), "Safe old care worktree must be removed.")
    for (const [label, wt] of [
      ["dirty", wtDirty], ["unpushed", wtUnpushed], [".env", wtEnv],
      ["outside", wtOutside], ["locked", wtLocked], ["refused thread", wtRefused],
    ] as const) {
      need(existsSync(wt), `Unsafe ${label} worktree must stay: ${wt}`)
    }
    const changesText = (res.changes ?? []).join("\n")
    need(changesText.includes(tRefused.threadId) && /background work/i.test(changesText), `Refused thread and reason must be named: ${changesText}`)
    need(/uncommitted/i.test(changesText) && /not on origin/i.test(changesText) && /\.env/i.test(changesText), `Unsafe reasons must be in changes: ${changesText}`)

    // Unknown branch on an unsettled [GOD] thread -> must remove NOTHING of care/god worktrees on that server!
    const wtSafe2 = addWorktree(projDir, "ichor/care-safe2", `${t3Home}/worktrees/care-safe2`, 2 * HOUR)
    seedThread({
      threadId: "thr-god-unknown-branch", projectId: t3Proj.id, projectDir: projDir,
      title: `[GOD] ${p.name}`, status: "running", branch: null,
      createdAt: oldAt, updatedAt: oldAt,
    })
    const res2 = await runThreadsNow()
    need(res2.state === "done", `Expected done on unknown-branch pass, got ${JSON.stringify(res2)}`)
    need(existsSync(wtSafe2), "When one unsettled thread has an unknown branch, remove nothing on that server.")
  })

  // 9. The database is missing
  await scenario("threads: missing T3 database stores reason, settles no owner threads, and still clears Ichor threads", async (c: any) => {
    const { p, projDir, t3Proj } = setupWorkspace(c)
    const oldAt = Date.now() - 2 * HOUR

    const tCare = seedThread({
      threadId: "thr-db-missing-care", projectId: t3Proj.id, projectDir: projDir,
      title: `[CARE] ${p.name}: Tidy up`, status: "completed", branch: "ichor/care-dbm",
      createdAt: oldAt, updatedAt: oldAt,
    })
    const tOwn = seedThread({
      threadId: "thr-db-missing-own", projectId: t3Proj.id, projectDir: projDir,
      title: "Owner thread while db missing", status: "completed",
      createdAt: Date.now() - 10 * DAY, updatedAt: Date.now() - 10 * DAY,
    })
    const alpha = store.get("server", "alpha")!
    store.save("server", { ...alpha, quietThreads: { on: true, days: 7 } })

    // Remove the SQLite database file
    const dbPath = `${t3Home}/userdata/statev2.sqlite`
    if (existsSync(dbPath)) rmSync(dbPath)
    need(!existsSync(dbPath), "DB file should be removed before test.")

    const res = await runThreadsNow()
    need(res.state === "done", `Expected done even with missing DB, got ${JSON.stringify(res)}`)
    need(readFakeThread(tCare.threadId)?.settled === true, "Ichor thread must still be cleared when DB is missing.")
    need(readFakeThread(tOwn.threadId)?.settled === false, "Owner thread must NOT be settled when DB is missing.")
    const sched = store.get("schedule", "threads")!
    need(!!sched.own?.alpha?.why && /not found/i.test(sched.own.alpha.why) && sched.own.alpha.quiet === 0,
      `Expected missing DB reason stored in Schedule.own.alpha, got ${JSON.stringify(sched.own)}`)

    // Sanity check: clearThreads exported directly also handles empty state cleanly
    const direct = await threads.clearThreads(res)
    need(Array.isArray(direct.changes), "Direct clearThreads returned invalid shape.")
  })
}
