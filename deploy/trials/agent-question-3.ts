/** Agents that ask, and what becomes of their question. */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as store from "../../src/store.ts"
import * as quests from "../../src/quests.ts"
import type { KeptTask } from "../../src/quests.ts"
import type { Run } from "../../src/types.ts"
import { agentQuestion } from "../trial-t3.ts"
import { ownerAnswer } from "../owner-fixture.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const rig = t.rig
  const { scenario, json, byRole, passCheck } = t

  await scenario("agent question: restart with words in outbox, short outage after answer, and crash after ASK_TOOL", async c => {
    const askMod = await agentQuestion()
    const { root, syncServerLoads, readFakeThread } = t.rig
    // Part A: restart with unheard words -> nothing lost, arrives with answer after restart.
    {
      const p = c.project({ push: "alone" })
      let bThread = "", received = ""
      c.agent(byRole({
        leader: json({
          summary: "Outbox restart.",
          hard: 1,
          tasks: [{ n: 1, title: "Outbox task", brief: "Write outbox.txt", role: "builder", done_means: "outbox.txt exists", files: ["outbox.txt"], after: [] }],
          tests: ["outbox.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.turn === 1) {
            bThread = t.thread
            return json({ ask: [{ question: "Which encoding?", choices: ["utf8", "ascii"] }], about: "other" })
          }
          received = t.message
          t.write("outbox.txt", "utf8+bom\n")
          t.ship("Write outbox.txt")
          return json({ done: true, summary: "Wrote outbox.txt", checks: [{ what: "cat", passed: true, saw: "utf8+bom" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Restart with outbox", goal: "outbox.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const question = qOpen.questions![0]!
      quests.add(qOpen, "Include BOM header")
      await Bun.sleep(80)
      const qBefore = c.store.get("quest", q.id)!
      const tBefore = c.tasks(q.id)[0] as KeptTask
      need(askMod.unheard(qBefore, tBefore.run).includes("Include BOM header"), "Words must be unheard before restart.")
      need((tBefore.run?.heard ?? 0) === 0, "run.heard must stay 0 before words are sent.")

      const childScript = `${root}/restart-q-outbox.ts`
      writeFileSync(childScript, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as ask from ${JSON.stringify(join(import.meta.dir, "../../src/ask.ts"))}
import { ownerAnswer } from ${JSON.stringify(join(import.meta.dir, "../owner-fixture.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
const q0 = store.get("quest", ${JSON.stringify(q.id)})!
const t0 = store.all("task").find(t => t.quest === ${JSON.stringify(q.id)})
if (!ask.unheard(q0, t0?.run).includes("Include BOM header")) throw new Error("Unheard words lost across restart: " + JSON.stringify(t0?.run))
const res = ownerAnswer(${JSON.stringify(q.id)}, ${JSON.stringify(question.id)}, "utf8", "owner")
if (!res.ok) throw new Error("Answer failed after restart: " + JSON.stringify(res))
for (const end = Date.now() + 120_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (cur?.state === "delivered" && cur.cleaned) {
    const tDone = store.all("task").find(t => t.quest === ${JSON.stringify(q.id)})
    if (ask.unheard(cur, tDone?.run).length) throw new Error("Unheard words must be empty after delivery: " + JSON.stringify(tDone?.run))
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw new Error("Quest did not deliver after outbox restart: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
      const proc = Bun.spawn([process.execPath, childScript], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      c.store.show("quest", { ...qOpen, state: "delivered", ended: Date.now(), closed: true, cleaned: true })
      need(exitCode === 0, `Outbox-restart child failed: ${stderrText || stdoutText}`)
      need(received.includes("utf8") && received.includes("Include BOM header"),
        `Outbox words must survive restart and arrive with the answer:\n${received}`)
      need(readFakeThread(bThread)?.runCount === 2, "Must continue in same thread.")
    }

    // Part B: short outage after an answer -> patient, SAME agent goes on when server returns, NO new agent started.
    {
      const p = c.project({ push: "alone" })
      let firstThread = "", secondThread = "", received = ""
      askMod.askTiming.retryMs = 40
      askMod.askTiming.lostMs = 30_000
      c.agent(byRole({
        leader: json({
          summary: "Short outage test.",
          hard: 1,
          tasks: [{ n: 1, title: "Outage task", brief: "Write outage.txt", role: "builder", done_means: "outage.txt exists", files: ["outage.txt"], after: [] }],
          tests: ["outage.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return json({ ask: [{ question: "Confirm outage test?", choices: ["Yes"] }], about: "other" })
          }
          if (t.thread !== firstThread) secondThread = t.thread
          received = t.message
          t.write("outage.txt", `${t.message}\n`)
          t.ship("Write outage.txt")
          return json({ done: true, summary: "Wrote outage.txt", checks: [{ what: "cat", passed: true, saw: t.message }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Short outage", goal: "outage.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const question = qOpen.questions![0]!

      // Server goes offline right as owner answers!
      rig.offlineServers = true
      syncServerLoads()
      need(ownerAnswer(q.id, question.id, "Yes patiently", "owner").ok, "Answer during outage failed.")
      for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(50) }
      const duringOutage = c.store.get("quest", q.id)!
      need(!duringOutage.questions![0]!.sent, "During short outage, answer must remain unsent (patient).")
      need(!secondThread && c.tasks(q.id)[0]!.run?.thread === firstThread, "Short outage must NOT start a new builder.")

      // Server comes back within LOST_MS -> SAME agent receives the answer and finishes!
      rig.offlineServers = false
      syncServerLoads()
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(!secondThread, `Short outage must keep the same agent, saw secondThread=${secondThread}`)
      need(received === "Yes patiently" && readFakeThread(firstThread)?.runCount === 2,
        `Same thread must receive answer once back online: received=${JSON.stringify(received)} runCount=${readFakeThread(firstThread)?.runCount}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "outage.txt") === "Yes patiently\n", "Delivered in same agent with tries=1.")
    }

    // Part C: crash after ASK_TOOL was sent (same pending ids still pending -> sends ASK_TOOL again; different ids -> unread).
    {
      const p = c.project({ push: "alone" })
      let bThread = "", askToolCount = 0
      c.agent(byRole({
        leader: json({
          summary: "Crash after ASK_TOOL.",
          hard: 1,
          tasks: [{ n: 1, title: "Crash tool task", brief: "Write tool-crash.txt", role: "builder", done_means: "tool-crash.txt exists", files: ["tool-crash.txt"], after: [] }],
          tests: ["tool-crash.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.turn === 1) {
            bThread = t.thread
            return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-crash-1"] }
          }
          if (t.message.includes("Ichor cannot read questions of this tool")) {
            askToolCount++
            if (askToolCount === 1) {
              // Simulate ASK_TOOL arriving just before crash without clearing the pending request yet.
              return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-crash-1"] }
            }
            return json({ ask: [{ question: "After ASK_TOOL crash?", choices: ["Proceed"] }], about: "other" })
          }
          t.write("tool-crash.txt", `${t.message}\n`)
          t.ship("Write tool-crash.txt")
          return json({ done: true, summary: "Wrote tool-crash.txt", checks: [{ what: "cat", passed: true, saw: t.message }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Crash after ASK_TOOL", goal: "tool-crash.txt exists" })
      // Wait until first ASK_TOOL has been sent and toolAsked=["req-crash-1"] is stored.
      await c.waitUntil("first ASK_TOOL sent and stored", () => {
        const t = c.tasks(q.id)[0] as KeptTask | undefined
        return askToolCount === 1 && t?.run?.toolAsked?.includes("req-crash-1") ? t : undefined
      }, 60_000)

      // Restart in a fresh process while the SAME pending id ["req-crash-1"] is still pending!
      const childScript = `${root}/restart-ask-tool.ts`
      writeFileSync(childScript, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as ask from ${JSON.stringify(join(import.meta.dir, "../../src/ask.ts"))}
import { ownerAnswer } from ${JSON.stringify(join(import.meta.dir, "../owner-fixture.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
let answered = false
for (const end = Date.now() + 120_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (!answered && cur?.questions?.some(x => x.state === "open")) {
    const q0 = cur.questions.find(x => x.state === "open")!
    if (q0.kind !== "asked") throw new Error("Same pending ids after restart must resend ASK_TOOL, not mark unread: " + JSON.stringify(q0))
    const res = ownerAnswer(cur.id, q0.id, "Proceed", "owner")
    if (!res.ok) throw new Error("Answer failed: " + JSON.stringify(res))
    answered = true
  }
  if (cur?.state === "delivered" && cur.cleaned) process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Quest did not deliver after ASK_TOOL crash: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
      const proc = Bun.spawn([process.execPath, childScript], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      c.store.show("quest", { ...c.store.get("quest", q.id)!, state: "delivered", ended: Date.now(), closed: true, cleaned: true })
      need(exitCode === 0, `ASK_TOOL crash child failed: ${stderrText || stdoutText}`)
      need(askToolCount === 2, `Expected ASK_TOOL resent once after restart with same ids, got ${askToolCount}`)
      need(readFakeThread(bThread)?.runCount === 2, "Must finish in same thread.")
      need(c.mainFile(p, "tool-crash.txt") === "Proceed\n", "tool-crash.txt must land on main.")
    }
  })

  await scenario("agent question: sendBack Asking records question with findings, and sendBack clears Run.later", async c => {
    const askMod = await agentQuestion()
    const { t3Home } = t.rig
    // Part A: sendBack hits t3.Asking -> question is NOT lost, owner answers, builder gets BOTH answer and check findings in same thread.
    {
      const p = c.project({ push: "alone" })
      let bThread = "", checkCalls = 0, redoMsg = "", bThreads = new Set<string>()
      c.agent(byRole({
        leader: json({
          summary: "SendBack Asking test.",
          hard: 2,
          tasks: [
            { n: 1, title: "Header task", brief: "Write header.txt", role: "builder", done_means: "header.txt has title", files: ["header.txt"], after: [] },
            { n: 2, title: "Other task", brief: "Write other.txt", role: "builder", done_means: "other.txt exists", files: ["other.txt"], after: [] },
          ],
          tests: ["header.txt has title and other.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.title.includes("Other task")) {
            t.write("other.txt", "ok\n")
            t.ship("Write other.txt")
            return json({ done: true, summary: "Wrote other.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
          }
          bThreads.add(t.thread)
          if (t.turn === 1) {
            bThread = t.thread
            t.write("header.txt", "draft\n")
            t.ship("Draft header.txt")
            return json({ done: true, summary: "Drafted header.txt", checks: [{ what: "cat", passed: true, saw: "draft" }] })
          }
          if (t.message.includes("Ichor cannot read questions of this tool")) {
            return json({ ask: [{ question: "Keep uppercase title?", choices: ["Yes", "No"] }], about: "other" })
          }
          redoMsg = t.message
          t.write("header.txt", "TITLE\n")
          t.ship("Fix header.txt")
          return json({ done: true, summary: "Fixed header.txt", checks: [{ what: "cat", passed: true, saw: "TITLE" }] })
        },
        check: passCheck,
        judge: () => {
          if (checkCalls++ === 0) {
            const pFile = `${t3Home}/threads/${bThread}.json`
            const d = JSON.parse(readFileSync(pFile, "utf8"))
            d.status = "running"
            d.pendingRequestCount = 1
            d.pendingQuestionRequestIds = ["sb-q1"]
            writeFileSync(pFile, JSON.stringify(d))
            return json({ passed: false, evidence: ["header.txt is draft"], problems: ["header.txt is missing the title line"] })
          }
          return json({ passed: true, evidence: ["ok"], problems: [] })
        },
      }))

      const q = c.post(p, { title: "SendBack Asking", goal: "header.txt has title" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const q0 = qOpen.questions![0]!
      need(q0.kind === "asked" && q0.parts[0]!.text === "Keep uppercase title?",
        `sendBack Asking must record the question, got ${JSON.stringify(q0)}`)
      need(bThreads.size === 1, `sendBack Asking must not start a new builder, saw ${bThreads.size} threads`)

      need(ownerAnswer(q.id, q0.id, "Yes", "owner").ok, "Answer to sendBack question failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(bThreads.size === 1, `Answer and findings must continue in the same builder thread, saw ${bThreads.size}`)
      need(redoMsg.includes("Yes") && redoMsg.includes("header.txt is missing the title line"),
        `Builder must receive BOTH the answer and the check failure findings:\n${redoMsg}`)
      need(c.mainFile(p, "header.txt") === "TITLE\n", "header.txt must land on main.")
      need(done.questions![0]!.sent === true, "Question must be marked sent.")
    }

    // Part B: sendBack advances Run.heard after sending addedWords (also reading legacy wordsHad once) so words never arrive twice.
    {
      const p = c.project({ push: "alone" })
      let checkCalls = 0, bTurns = 0, wordHits = 0
      c.agent(byRole({
        leader: json({
          summary: "SendBack clear later.",
          hard: 2,
          tasks: [
            { n: 1, title: "Clear later task", brief: "Write once.txt", role: "builder", done_means: "once.txt has v2", files: ["once.txt"], after: [] },
            { n: 2, title: "Side task", brief: "Write side.txt", role: "builder", done_means: "side.txt exists", files: ["side.txt"], after: [] },
          ],
          tests: ["once.txt has v2 and side.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.title.includes("Side task")) {
            t.write("side.txt", "ok\n")
            t.ship("Write side.txt")
            return json({ done: true, summary: "Wrote side.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
          }
          bTurns++
          if (t.message.includes("Keep UTF-8 encoding")) wordHits++
          if (t.turn === 1) {
            t.write("once.txt", "v1\n")
            t.ship("Write v1")
            return json({ done: true, summary: "Wrote v1", checks: [{ what: "cat", passed: true, saw: "v1" }] })
          }
          t.write("once.txt", "v2\n")
          t.ship("Write v2")
          return json({ done: true, summary: "Wrote v2", checks: [{ what: "cat", passed: true, saw: "v2" }] })
        },
        check: passCheck,
        judge: () => {
          if (checkCalls++ === 0) {
            // Seed legacy wordsHad=0 with run.heard unset right before Angel failure triggers sendBack.
            const qCur = c.store.all("quest").find(x => x.title === "SendBack clear later")!
            const tCur = c.tasks(qCur.id).find(x => x.n === 1) as KeptTask
            const { heard: _h, ...legacyRun } = tCur.run!
            c.store.save("quest", { ...qCur, words: ["Keep UTF-8 encoding"] })
            c.store.save("task", { ...tCur, wordsHad: 0, run: legacyRun } as unknown as KeptTask)
            return json({ passed: false, evidence: ["once.txt is v1"], problems: ["once.txt must say v2"] })
          }
          return json({ passed: true, evidence: ["ok"], problems: [] })
        },
      }))

      const q = c.post(p, { title: "SendBack clear later", goal: "once.txt has v2" })
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      const tDone = (c.tasks(done.id).find(t => t.role === "repair") ?? c.tasks(done.id).find(t => t.n === 1)) as KeptTask
      need(askMod.unheard(done, tDone.run).length === 0 && tDone.run?.heard === 1,
        `sendBack must advance run.heard to 1 after sending addedWords: ${JSON.stringify(tDone.run)}`)
      need(wordHits === 1 && bTurns === 2,
        `Added words covered by sendBack must arrive exactly once, got wordHits=${wordHits} bTurns=${bTurns}`)
      need(c.mainFile(p, "once.txt") === "v2\n", "once.txt must land on main.")
    }
  })

  await scenario("agent question: words added while ASK_TOOL, answer, and sendBack are sending arrive once in order", async c => {
    const askMod = await agentQuestion()
    const p = c.project({ push: "alone" })
    const expectedOrder = ["W_ASK_1", "W_ASK_2", "W_ANS_1", "W_ANS_2", "W_SB_1", "W_SB_2"]
    const seenOrder: string[] = []
    const recordHits = (msg: string) => {
      for (const m of msg.matchAll(/\bW_(?:ASK|ANS|SB)_[12]\b/g)) seenOrder.push(m[0]!)
    }
    let checkCalls = 0
    let answeredQ = false
    let qId = ""

    c.agent(byRole({
      leader: json({
        summary: "Mid-send race test.",
        hard: 2,
        tasks: [
          { n: 1, title: "Race builder", brief: "Write midsend.txt", role: "builder", done_means: "midsend.txt has final", files: ["midsend.txt"], after: [] },
          { n: 2, title: "Companion task", brief: "Write companion.txt", role: "builder", done_means: "companion.txt exists", files: ["companion.txt"], after: [] },
        ],
        tests: ["midsend.txt has final and companion.txt exists"],
        ask: false,
      }),
      builder: async t => {
        if (t.title.includes("Companion task")) {
          // Quest words can reach this builder before its first result is read.
          if (t.turn === 1) {
            t.write("companion.txt", "ok\n")
            t.ship("Write companion.txt")
          }
          return json({ done: true, summary: "Wrote companion.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
        }
        recordHits(t.message)
        if (t.turn === 1) {
          return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["slow-req-1"] }
        }
        // Slow ASK_TOOL send: add W_ASK_1 and W_ASK_2 WHILE ASK_TOOL is in flight.
        if (t.message.includes("Ichor cannot read questions of this tool")) {
          need(!/W_ASK_/.test(t.message), `ASK_TOOL must not contain added words:\n${t.message}`)
          const curQ = c.store.get("quest", qId)!
          quests.add(curQ, "W_ASK_1")
          quests.add(c.store.get("quest", qId)!, "W_ASK_2")
          await Bun.sleep(150)
          return json({ ask: [{ question: "Which mode for midsend?", choices: ["alpha", "beta"] }], about: "other" })
        }
        // Slow sendBack send: check before "alpha-choice" because prompts.mend includes "Questions already answered: ... alpha-choice".
        if (t.message.includes("midsend.txt needs final")) {
          const curQ = c.store.get("quest", qId)!
          quests.add(curQ, "W_SB_1")
          quests.add(c.store.get("quest", qId)!, "W_SB_2")
          await Bun.sleep(150)
          t.write("midsend.txt", "after-sb\n")
          t.ship("Write after-sb")
          return json({ done: true, summary: "Wrote after-sb", checks: [{ what: "cat", passed: true, saw: "after-sb" }] })
        }
        // Slow answer send: add W_ANS_1 and W_ANS_2 WHILE the answer (+ W_ASK_1, W_ASK_2) is in flight.
        if (t.message.includes("alpha-choice")) {
          const curQ = c.store.get("quest", qId)!
          quests.add(curQ, "W_ANS_1")
          quests.add(c.store.get("quest", qId)!, "W_ANS_2")
          await Bun.sleep(150)
          t.write("midsend.txt", "after-ans\n")
          t.ship("Write after-ans")
          return json({ done: true, summary: "Wrote after-ans", checks: [{ what: "cat", passed: true, saw: "after-ans" }] })
        }
        // Turn receiving W_ANS_1 and W_ANS_2 (after answer finished, before check).
        if (t.message.includes("W_ANS_1")) {
          t.write("midsend.txt", "draft-v1\n")
          t.ship("Write draft-v1")
          return json({ done: true, summary: "Wrote draft-v1", checks: [{ what: "cat", passed: true, saw: "draft-v1" }] })
        }
        // Turn receiving W_SB_1 and W_SB_2 after sendBack finished.
        if (t.message.includes("W_SB_1")) {
          t.write("midsend.txt", "final\n")
          t.ship("Write final")
          return json({ done: true, summary: "Wrote final", checks: [{ what: "cat", passed: true, saw: "final" }] })
        }
        throw new Error(`Unexpected builder message on turn ${t.turn}:\n${t.message}`)
      },
      check: passCheck,
      judge: () => {
        if (checkCalls++ === 0) {
          return json({ passed: false, evidence: ["midsend.txt is draft-v1"], problems: ["midsend.txt needs final"] })
        }
        return json({ passed: true, evidence: ["ok"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Mid-send word races", goal: "midsend.txt has final" })
    qId = q.id
    const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
    answeredQ = ownerAnswer(q.id, qOpen.questions![0]!.id, "alpha-choice", "owner").ok
    need(answeredQ, "Owner answer must succeed.")

    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
    need(JSON.stringify(seenOrder) === JSON.stringify(expectedOrder),
      `Every word added during ASK_TOOL/answer/sendBack must arrive once in order.\nExpected: ${JSON.stringify(expectedOrder)}\nGot:      ${JSON.stringify(seenOrder)}`)
    need(c.mainFile(p, "midsend.txt") === "final\n", `Expected final content, got: ${JSON.stringify(c.mainFile(p, "midsend.txt"))}`)
    need(c.mainFile(p, "companion.txt") === "ok\n", "Companion work must land unchanged on main.")
    need(c.tasks(done.id).find(t => t.n === 1)?.tries === 1 && c.tasks(done.id).find(t => t.role === "repair")?.tries === 1,
      `Expected tries=1 on task 1 and repair task, got ${JSON.stringify(c.tasks(done.id).map(t => ({ n: t.n, role: t.role, tries: t.tries })))}`)
  })
}
