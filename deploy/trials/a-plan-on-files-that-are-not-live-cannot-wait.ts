/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { gitCmd, quests, scenario, passCheck, deployDir } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("a plan on files that are not live cannot wait", async c => {
  // 1. Start anyway sends exactly ONE message to the same Leader and then accepts the next plan as it is.
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA2!: () => void
    const gateA2 = new Promise<void>(r => { releaseA2 = r })
    let aTask1Done = false, bSecondLeaderThread = "", bSecondLeaderTurns = 0, bSecondMessage = ""

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Anyway base A")) {
          return json({
            summary: "A creates upload.",
            hard: 1,
            tasks: [
              { n: 1, title: "A-up", brief: "Write upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
              { n: 2, title: "A-hold", brief: "Hold", role: "builder", done_means: "ok", files: ["a-hold.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        if (!c.store.get("quest", qB.id)?.anyway) {
          return json({
            summary: "Plan on upload.",
            hard: 1,
            tasks: [{ n: 1, title: "B1", brief: "Edit upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        if (t.turn === 1) {
          bSecondLeaderThread = t.thread
          bSecondLeaderTurns = 1
          return json({
            summary: "Still names upload.",
            hard: 1,
            tasks: [{ n: 1, title: "B-anyway", brief: "Edit upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        need(t.thread === bSecondLeaderThread && t.turn === 2, `Expected 1 follow-up in same Leader thread, got ${t.thread} turn ${t.turn}`)
        bSecondLeaderTurns = t.turn
        bSecondMessage = t.message
        // Keep naming src/web/upload.ts (now making it new under B) to prove the next plan is accepted as it is without asking twice!
        return json({
          summary: "Make upload new under B.",
          hard: 1,
          tasks: [{ n: 1, title: "B-new-upload", brief: "Create src/web/upload.ts new", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("A-up")) {
          t.write("src/web/upload.ts", "export const a = 1\n")
          t.ship("A-up")
          return json({ done: true, summary: "A-up" })
        }
        if (t.title.includes("A-hold")) {
          aTask1Done = true
          await gateA2
          t.write("a-hold.txt", "ok\n")
          t.ship("A-hold")
          return json({ done: true, summary: "A-hold" })
        }
        t.write("src/web/upload.ts", "export const bOwn = 1\n")
        t.ship("B new upload")
        return json({ done: true, summary: "B created upload" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Anyway base A", goal: "Anyway base A" })
    await c.waitUntil("A task 1 done", () => aTask1Done && c.tasks(qA.id).find(t => t.n === 1)?.state === "done")
    const qB = c.post(p, { title: "Anyway child B", goal: "Anyway child B" })
    const waiting = await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
    c.act(waiting, "anyway")
    await c.waitFor(qB.id, x => x.state === "working")
    c.act(c.store.get("quest", qA.id)!, "stop")
    releaseA2()
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    need(bSecondLeaderTurns === 2, `Expected exactly 2 turns on Leader after anyway, got ${bSecondLeaderTurns}`)
    need(bSecondMessage.includes("src/web/upload.ts") && bSecondMessage.includes(`quest ${qA.n}`) && bSecondMessage.includes("not live and is not waited for"),
      `Unexpected absent prompt on anyway:\n${bSecondMessage}`)
    need(!doneB.events?.some(e => e.what === "lost"), "Asking once must not count as a failed try.")
    need(c.mainFile(p, "src/web/upload.ts") === "export const bOwn = 1\n", "B's own upload.ts must land on main.")
    await c.waitFor(qA.id, x => x.state === "stopped" && !!x.cleaned)
  }

  // 2. Circle of two quests ends with both delivered (A waits for B; B's plan references A's file -> cycle -> B gets 1 message -> both deliver).
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA!: () => void
    const gateA = new Promise<void>(r => { releaseA = r })
    let aTask1Done = false, bTask1Done = false, bCycleMsg = "", bReplanTurns = 0
    let bReplanThread = ""

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Circle A") && !t.message.includes("Plan ONLY what is left")) {
          return json({
            summary: "A writes only-a then fails task 2.",
            hard: 1,
            tasks: [
              { n: 1, title: "CA1", brief: "Write only-a.ts", role: "builder", done_means: "ok", files: ["only-a.ts"], after: [] },
              { n: 2, title: "CA2", brief: "Fail once", role: "builder", done_means: "ok", files: ["ca2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        if (t.title.includes("Circle B") && t.thread !== bReplanThread && !t.message.includes("Plan ONLY what is left")) {
          return json({
            summary: "B writes only-b then fails task 2.",
            hard: 1,
            tasks: [
              { n: 1, title: "CB1", brief: "Write only-b.ts", role: "builder", done_means: "ok", files: ["only-b.ts"], after: [] },
              { n: 2, title: "CB2", brief: "Fail once", role: "builder", done_means: "ok", files: ["cb2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        if (t.title.includes("Circle A")) {
          // Replan A: first time asks for only-b.ts (not on main -> waits for B); after B delivers, only-b.ts is on main!
          return json({
            summary: "A finishes using only-b.ts.",
            hard: 1,
            tasks: [{ n: 3, title: "CA3", brief: "Write ca3.txt", role: "builder", done_means: "ok", files: ["only-b.ts", "ca3.txt"], after: [1] }],
            tests: ["ok"],
            ask: false,
          })
        }
        // Replan B: turn 1 asks for only-a.ts (which would cycle with A waiting for B!) -> gets 1 message -> turn 2 plans without only-a.ts!
        bReplanTurns = t.turn
        if (t.turn === 1) {
          bReplanThread = t.thread
          return json({
            summary: "B tries only-a.ts.",
            hard: 1,
            tasks: [{ n: 3, title: "CB3-try", brief: "Use only-a.ts", role: "builder", done_means: "ok", files: ["only-a.ts", "cb3.txt"], after: [1] }],
            tests: ["ok"],
            ask: false,
          })
        }
        bCycleMsg = t.message
        return json({
          summary: "B finishes without only-a.ts.",
          hard: 1,
          tasks: [{ n: 3, title: "CB3", brief: "Write cb3.txt", role: "builder", done_means: "ok", files: ["cb3.txt"], after: [1] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("CA1")) { t.write("only-a.ts", "export const a = 1\n"); t.ship("CA1"); aTask1Done = true; return json({ done: true, summary: "CA1" }) }
        if (t.title.includes("CB1")) { t.write("only-b.ts", "export const b = 1\n"); t.ship("CB1"); bTask1Done = true; return json({ done: true, summary: "CB1" }) }
        if (t.title.includes("CA2")) { return json({ done: false, summary: "CA2 fail" }) }
        if (t.title.includes("CB2")) { await gateA; return json({ done: false, summary: "CB2 fail" }) }
        if (t.title.includes("CA3")) { t.write("ca3.txt", "a3\n"); t.ship("CA3"); return json({ done: true, summary: "CA3" }) }
        t.write("cb3.txt", "b3\n"); t.ship("CB3"); return json({ done: true, summary: "CB3" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Circle A", goal: "Circle A" })
    const qB = c.post(p, { title: "Circle B", goal: "Circle B" })
    await c.waitUntil("both tasks 1 done", () => aTask1Done && bTask1Done)
    // Wait for A to replan and park behind B first, then let B fail task 2 and replan into the cycle.
    await c.waitFor(qA.id, x => x.state === "planning" && !!x.behind?.includes(qB.n))
    releaseA()
    await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned)
    need(bReplanTurns === 2 && bCycleMsg.includes("only-a.ts") && bCycleMsg.includes(`quest ${qA.n}`),
      `Expected cycle prompt to B Leader (turns=${bReplanTurns}):\n${bCycleMsg}`)
    need(c.mainFile(p, "only-a.ts").includes("a = 1") && c.mainFile(p, "only-b.ts").includes("b = 1"),
      "Both circle quests must deliver their files.")
  }

  // 3. Really new file AND file named ONLY in brief start at once while A is still open.
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA2!: () => void
    const gateA2 = new Promise<void>(r => { releaseA2 = r })
    let aTask1Done = false
    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Open holder A")) {
          return json({
            summary: "Hold upload.",
            hard: 1,
            tasks: [
              { n: 1, title: "H1", brief: "Write upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
              { n: 2, title: "H2", brief: "Wait", role: "builder", done_means: "ok", files: ["h2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        return json({
          summary: "Create brand-new file; brief mentions upload conditionally.",
          hard: 1,
          tasks: [{
            n: 1,
            title: "New file",
            brief: "Create src/brand-new.ts; take helpers from src/web/upload.ts if that file exists.",
            role: "builder",
            done_means: "src/brand-new.ts exists",
            files: ["src/brand-new.ts"],
            after: [],
          }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("H1")) { t.write("src/web/upload.ts", "export const u = 1\n"); t.ship("H1"); return json({ done: true, summary: "H1" }) }
        if (t.title.includes("H2")) { aTask1Done = true; await gateA2; t.write("h2.txt", "ok\n"); t.ship("H2"); return json({ done: true, summary: "H2" }) }
        t.write("src/brand-new.ts", "export const fresh = 1\n")
        t.ship("Create brand-new.ts")
        return json({ done: true, summary: "Created brand-new.ts" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Open holder A", goal: "Open holder A" })
    await c.waitUntil("H1 joined", () => aTask1Done && c.tasks(qA.id).find(t => t.n === 1)?.state === "done")
    const qB = c.post(p, { title: "Independent B", goal: "Create brand-new.ts" })
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    need(!doneB.after?.length && !doneB.behind?.length, "Brand-new file and brief-only mention must never wait.")
    need(c.store.get("quest", qA.id)?.state === "working", "A must still be open when B delivers.")
    releaseA2()
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned)
  }

  // 4. Quest with finished work that plans again waits and loses no commit (and clean-merges main so new Leader sees both).
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA2!: () => void
    const gateA2 = new Promise<void>(r => { releaseA2 = r })
    let aTask1Done = false, bSawBothAfterWait = false, bReplanCalls = 0
    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Replan base A")) {
          return json({
            summary: "Create upload.",
            hard: 1,
            tasks: [
              { n: 1, title: "RA1", brief: "Write upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
              { n: 2, title: "RA2", brief: "Hold", role: "builder", done_means: "ok", files: ["ra2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        if (!t.message.includes("Plan ONLY what is left")) {
          return json({
            summary: "Keep commit then replan.",
            hard: 1,
            tasks: [
              { n: 1, title: "Keep work", brief: "Write keep.txt", role: "builder", done_means: "ok", files: ["keep.txt"], after: [] },
              { n: 2, title: "Fail twice", brief: "Fail", role: "builder", done_means: "ok", files: ["fail.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        bReplanCalls++
        if (bReplanCalls === 2) {
          bSawBothAfterWait = existsSync(join(t.worktree, "keep.txt")) && existsSync(join(t.worktree, "src/web/upload.ts"))
        }
        return json({
          summary: "Replan using upload.",
          hard: 1,
          tasks: [{ n: 3, title: "Finish B", brief: "Write b-final.txt", role: "builder", done_means: "ok", files: ["src/web/upload.ts", "b-final.txt"], after: [1] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("RA1")) { t.write("src/web/upload.ts", "export const u = 1\n"); t.ship("RA1"); return json({ done: true, summary: "RA1" }) }
        if (t.title.includes("RA2")) { aTask1Done = true; await gateA2; t.write("ra2.txt", "ok\n"); t.ship("RA2"); return json({ done: true, summary: "RA2" }) }
        if (t.title.includes("Keep work")) { t.write("keep.txt", "must-not-be-lost\n"); t.ship("Keep work"); return json({ done: true, summary: "Kept" }) }
        if (t.title.includes("Fail twice")) { return json({ done: false, summary: "fail task 2" }) }
        t.write("b-final.txt", "final\n"); t.ship("Finish B"); return json({ done: true, summary: "Finished B" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Replan base A", goal: "Replan base A" })
    await c.waitUntil("RA1 joined", () => aTask1Done && c.tasks(qA.id).find(t => t.n === 1)?.state === "done")
    const qB = c.post(p, { title: "Replan child B", goal: "Replan child B" })
    await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
    need(gitCmd(["--git-dir", p.url, "show", `ichor/q${qB.n}:keep.txt`]) === "must-not-be-lost\n",
      "Quest B's finished commit must stay intact on its branch while waiting.")
    releaseA2()
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned)
    await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned)
    need(bReplanCalls === 2 && bSawBothAfterWait, `Expected B's 2nd replan Leader to see both keep.txt and upload.ts (calls=${bReplanCalls}, sawBoth=${bSawBothAfterWait})`)
    need(c.mainFile(p, "keep.txt") === "must-not-be-lost\n" && c.mainFile(p, "b-final.txt") === "final\n",
      "Both B's earlier finished commit and new task must land on main.")
  }

  // 5. Restart between putting aside and waiting makes nothing twice.
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let releaseA2!: () => void
    const gateA2 = new Promise<void>(r => { releaseA2 = r })
    let aTask1Done = false, bLeaderStarts = 0

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Restart base A")) {
          return json({
            summary: "A creates upload.",
            hard: 1,
            tasks: [
              { n: 1, title: "RSA1", brief: "Write upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] },
              { n: 2, title: "RSA2", brief: "Hold", role: "builder", done_means: "ok", files: ["rsa2.txt"], after: [1] },
            ],
            tests: ["ok"],
            ask: false,
          })
        }
        bLeaderStarts++
        return json({
          summary: "Needs upload.",
          hard: 1,
          tasks: [{ n: 1, title: "RSB1", brief: "Edit upload", role: "builder", done_means: "ok", files: ["src/web/upload.ts"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("RSA1")) { t.write("src/web/upload.ts", "export const u = 1\n"); t.ship("RSA1"); return json({ done: true, summary: "RSA1" }) }
        aTask1Done = true
        await gateA2
        t.write("rsa2.txt", "ok\n"); t.ship("RSA2"); return json({ done: true, summary: "RSA2" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Restart base A", goal: "Restart base A" })
    await c.waitUntil("RSA1 joined", () => aTask1Done && c.tasks(qA.id).find(t => t.n === 1)?.state === "done")
    const qB = c.post(p, { title: "Restart child B", goal: "Restart child B" })

    // Stop right when the single put-aside write lands (after merged, leader cleared, before holdBehind runs).
    let putAsideSeen = false
    const off = c.store.listen(ch => {
      if (ch.kind === "quest" && "doc" in ch && ch.doc.id === qB.id && ch.doc.after?.includes(qA.n) && !ch.doc.leader && !ch.doc.behind?.length) {
        putAsideSeen = true
      }
    })
    for (const end = Date.now() + 20_000; Date.now() < end && !putAsideSeen;) {
      quests.tick()
      await Bun.sleep(25)
    }
    off()
    need(putAsideSeen, "Did not observe the put-aside state before holdBehind.")

    const snapshot = c.store.get("quest", qB.id) as Kept
    need(snapshot.state === "planning" && !snapshot.leader && snapshot.after?.includes(qA.n) && snapshot.tries === 0 && !snapshot.behind?.length,
      `Unexpected pre-restart state: ${JSON.stringify({ state: snapshot.state, leader: snapshot.leader, after: snapshot.after, tries: snapshot.tries, behind: snapshot.behind })}`)
    const prevStarts = snapshot.starts ?? 0
    const prevThreads = [...(snapshot.threads ?? [])]

    // Spawn a fresh Bun process reading the persisted SQLite store with empty in-memory state.
    const childScript = `${root}/restart-absent-check.ts`
    writeFileSync(childScript, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as quests from ${JSON.stringify(join(deployDir, "../src/quests.ts"))}

const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() })
const before = store.get("quest", ${JSON.stringify(qB.id)})
if (!before || before.state !== "planning" || before.leader || !before.after?.includes(${qA.n})) {
  throw new Error("Unexpected loaded state: " + JSON.stringify(before))
}
for (let i = 0; i < 6; i++) {
  quests.tick()
  await Bun.sleep(30)
}
const after = store.get("quest", ${JSON.stringify(qB.id)})
const tasks = store.all("task").filter(t => t.quest === ${JSON.stringify(qB.id)})
const waits = (after?.events ?? []).filter(e => e.what === "waits" && e.cause === "quest")
if (!after || after.state !== "planning" || after.leader || !after.behind?.includes(${qA.n})) {
  throw new Error("Expected waiting behind qA after restart: " + JSON.stringify(after))
}
if (tasks.length !== 0) throw new Error("No tasks should exist after restart: " + tasks.length)
if (waits.length !== 1) throw new Error("Expected exactly 1 quest wait event, got " + waits.length)
if ((after.starts ?? 0) !== ${prevStarts}) throw new Error("Restart started a duplicate Leader: " + after.starts)
if (JSON.stringify(after.threads ?? []) !== ${JSON.stringify(JSON.stringify(prevThreads))}) {
  throw new Error("Restart changed threads unexpectedly: " + JSON.stringify(after.threads))
}
process.exit(0)
`)
    const child = Bun.spawn([process.execPath, childScript], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
    const [cOut, cErr, cCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    need(cCode === 0, `Restart child exited ${cCode}:\n${cOut}\n${cErr}`)
    need(bLeaderStarts === 1, `Expected 1 Leader start total, got ${bLeaderStarts}`)
    c.act(c.store.get("quest", qA.id)!, "stop")
    c.act(c.store.get("quest", qB.id)!, "stop")
    releaseA2()
    await c.waitFor(qA.id, x => x.state === "stopped" && !!x.cleaned)
  }
})
