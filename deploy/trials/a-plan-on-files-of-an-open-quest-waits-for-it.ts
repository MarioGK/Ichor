/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import { Q36_ONLY_IN_Q19 } from "../fixtures/follow.ts"
import { need } from "../trial-root.ts"
import { gitCmd, quests, readFakeThread, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"

await scenario("a plan on files of an open quest waits for it", async c => {
  // 1. Quest A holds src/web/upload.ts on its quest branch; Quest B plans on Q36_ONLY_IN_Q19 -> puts plan aside, waits, sees file after A delivers.
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA2!: () => void
    const gateA2 = new Promise<void>(r => { releaseA2 = r })
    let aTask1Done = false, bLeaderTurns = 0, bOldLeaderThread = "", bSecondLeaderSawUpload = false

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Upload quest A")) {
          return json({
            summary: "Add upload files then finish.",
            hard: 1,
            tasks: [
              { n: 1, title: "Create upload files", brief: "Create upload files", role: "builder", done_means: "ok", files: [...Q36_ONLY_IN_Q19], after: [] },
              { n: 2, title: "Finish A", brief: "Write a-done.txt", role: "builder", done_means: "ok", files: ["a-done.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        bLeaderTurns++
        if (bLeaderTurns === 1) {
          bOldLeaderThread = t.thread
          return json({
            summary: "Wire file reading into upload UI.",
            hard: 1,
            tasks: [
              { n: 1, title: "Edit upload", brief: "Extend upload", role: "builder", done_means: "ok", files: [...Q36_ONLY_IN_Q19], after: [] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        bSecondLeaderSawUpload = existsSync(join(t.worktree, "src/web/upload.ts"))
        return json({
          summary: "Wire file reading into upload UI on newer main.",
          hard: 1,
          tasks: [
            { n: 1, title: "Extend upload on main", brief: "Append to upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
          ],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("Create upload files")) {
          t.write("src/web/upload.ts", "export const upload = 1\n")
          t.write("src/web/picture.tsx", "export const pic = 1\n")
          t.write("deploy/tests/upload.ts", "export const ok = true\n")
          t.ship("Create upload files")
          return json({ done: true, summary: "Created upload files" })
        }
        if (t.title.includes("Finish A")) {
          aTask1Done = true
          await gateA2
          t.write("a-done.txt", "done\n")
          t.ship("Finish A")
          return json({ done: true, summary: "Finished A" })
        }
        t.write("src/web/upload.ts", `${readFileSync(join(t.worktree, "src/web/upload.ts"), "utf8")}export const readSafe = 2\n`)
        t.ship("Extend upload")
        return json({ done: true, summary: "Extended upload" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Upload quest A", goal: "Upload quest A adds upload files" })
    await c.waitUntil("A task 1 joined to ichor/qA and task 2 running", () => aTask1Done && c.tasks(qA.id).find(t => t.n === 1)?.state === "done")

    const qB = c.post(p, { title: "File reading quest B", goal: "Wire file reading into upload" })
    const waiting = await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
    need(waiting.why === `Comes after quest ${qA.n}, which it builds on.`, `Unexpected wait why: ${waiting.why}`)
    need(waiting.after?.includes(qA.n), `Expected qB.after to include ${qA.n}: ${JSON.stringify(waiting.after)}`)
    need(c.tasks(qB.id).length === 0, "No task of B may be saved or started while waiting.")
    need(!waiting.replanned, "Putting plan aside must not set replanned.")
    need(!waiting.events?.some(e => e.what === "lost"), "Putting plan aside must not count as a failed plan.")
    need(!!bOldLeaderThread && (waiting as Kept).threads?.includes(bOldLeaderThread), "Old Leader thread must be kept in threads.")
    const oldLeader = readFakeThread(bOldLeaderThread)
    need(oldLeader?.status === "completed" && !oldLeader.settled, "B's first Leader must stay open until quest cleanup.")

    releaseA2()
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned)
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    need(readFakeThread(bOldLeaderThread)?.settled === true, "B's cleanup must settle its first Leader.")
    need(bLeaderTurns === 2 && bSecondLeaderSawUpload, `Expected 2nd Leader to see src/web/upload.ts (turns=${bLeaderTurns}, saw=${bSecondLeaderSawUpload})`)
    need(c.mainFile(p, "src/web/upload.ts").includes("readSafe = 2"), "B's extension on top of A's upload.ts must be on main.")
    need(!doneB.behind?.length, "behind must clear after delivery.")
  }

  // 2. Quest A gets stuck -> Quest B goes on waiting.
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let bLeaderCount = 0
    const replanThreads = new Set<string>()
    c.agent(byRole({
      leader: t => {
        if (replanThreads.has(t.thread) || t.message.includes("Plan ONLY what is left")) {
          replanThreads.add(t.thread)
          return "unusable replan"
        }
        if (t.title.includes("Stuck upload A")) {
          return json({
            summary: "Add upload then fail.",
            hard: 1,
            tasks: [
              { n: 1, title: "A1 upload", brief: "Create upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
              { n: 2, title: "A2 fails", brief: "Fail", role: "builder", done_means: "ok", files: ["a2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        bLeaderCount++
        return json({
          summary: "Plan on upload.",
          hard: 1,
          tasks: [{ n: 1, title: "B1", brief: "Edit upload", role: "builder", done_means: "ok", files: [...Q36_ONLY_IN_Q19], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("A1 upload")) {
          t.write("src/web/upload.ts", "export const u = 1\n")
          t.ship("A1 upload")
          return json({ done: true, summary: "Wrote upload" })
        }
        return json({ done: false, summary: "cannot finish A2" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const qA = c.post(p, { title: "Stuck upload A", goal: "Stuck upload A" })
    await c.waitFor(qA.id, x => x.state === "stuck")

    const qB = c.post(p, { title: "Waits on stuck A", goal: "Needs upload" })
    const waiting = await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n) && !!x.behindStuck?.includes(qA.n))
    need(waiting.why === `Comes after quest ${qA.n}, which it builds on.`, `Unexpected stuck-wait why: ${waiting.why}`)
    let extraSaves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === qB.id) extraSaves++ })
    for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
    off()
    need(extraSaves === 0 && bLeaderCount === 1, `B must keep waiting while A is stuck (saves=${extraSaves}, leaders=${bLeaderCount})`)
  }

  // 3. File exists ONLY on a task branch of A (not yet joined to origin/ichor/qA).
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let pushed: Turn | undefined, bLeaderSawUpload = false
    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Task branch A")) {
          return json({
            summary: "Two tasks.",
            hard: 1,
            tasks: [
              { n: 1, title: "TB1", brief: "Write upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
              { n: 2, title: "TB2", brief: "Write extra", role: "builder", done_means: "ok", files: ["tb2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        bLeaderSawUpload = existsSync(join(t.worktree, "src/web/upload.ts"))
        return json({
          summary: "Use upload.",
          hard: 1,
          tasks: [{ n: 1, title: "Use upload", brief: "Edit upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("TB1")) {
          t.write("src/web/upload.ts", "export const fromTaskBranch = 1\n")
          t.ship("TB1 upload on task branch only")
          pushed = t
          return { status: "running", text: "" }
        }
        if (t.title.includes("TB2")) {
          t.write("tb2.txt", "ok\n")
          t.ship("TB2")
          return json({ done: true, summary: "TB2 done" })
        }
        t.write("src/web/upload.ts", `${readFileSync(join(t.worktree, "src/web/upload.ts"), "utf8")}export const b = 2\n`)
        t.ship("B edit upload")
        return json({ done: true, summary: "B done" })
      },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const qA = c.post(p, { title: "Task branch A", goal: "Task branch A" })
    await c.waitUntil("A T1 pushed its branch and still works", () => pushed && c.tasks(qA.id)[0]?.run)
    // Confirm src/web/upload.ts is NOT on origin/ichor/qA yet.
    let onQuestBranch = false
    try { gitCmd(["--git-dir", p.url, "show", `ichor/q${qA.n}:src/web/upload.ts`]); onQuestBranch = true } catch {}
    need(!onQuestBranch, "src/web/upload.ts must exist only on A's task branch before B plans.")

    const qB = c.post(p, { title: "Task branch B", goal: "Task branch B" })
    await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
    need(c.tasks(qB.id).length === 0, "B must wait for A when file is only on A's task branch.")
    finishFakeThread(pushed!.thread, json({ done: true, summary: "TB1 done" }))
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned)
    await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    need(bLeaderSawUpload, "B's new Leader must see upload.ts after A delivers.")
  }

  // 4. Leader answers {"waits":[A]} itself (with an ignored closed number too).
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA!: () => void
    const gateA = new Promise<void>(r => { releaseA = r })
    let aStarted = false, bLeaderCalls = 0
    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Self-waits base A")) {
          return json({
            summary: "Base A.",
            hard: 1,
            tasks: [{ n: 1, title: "A1", brief: "Write a.txt", role: "builder", done_means: "ok", files: ["a.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        bLeaderCalls++
        if (bLeaderCalls === 1) return json({ waits: [9999, qA.n] })
        return json({
          summary: "After A.",
          hard: 1,
          tasks: [{ n: 1, title: "B1", brief: "Write b.txt", role: "builder", done_means: "ok", files: ["b.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("A1")) {
          aStarted = true
          await gateA
          t.write("a.txt", "a\n")
          t.ship("A1")
          return json({ done: true, summary: "A1" })
        }
        t.write("b.txt", "b\n")
        t.ship("B1")
        return json({ done: true, summary: "B1" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const qA = c.post(p, { title: "Self-waits base A", goal: "Self-waits base A" })
    await c.waitUntil("A started", () => aStarted)
    const qB = c.post(p, { title: "Self-waits child B", goal: "Self-waits child B" })
    const waiting = await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
    need(JSON.stringify(waiting.after) === JSON.stringify([qA.n]), `Closed quest 9999 must be ignored in waits: ${JSON.stringify(waiting.after)}`)
    need(c.tasks(qB.id).length === 0, "No task saved when Leader answered waits.")
    releaseA()
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned)
    await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    need(bLeaderCalls === 2, `Expected 2 Leader calls for B, got ${bLeaderCalls}`)
  }
})
