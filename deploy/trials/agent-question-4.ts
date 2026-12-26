/** Agents that ask, and what becomes of their question. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as store from "../../src/store.ts"
import * as god from "../../src/god.ts"
import * as quests from "../../src/quests.ts"
import { agentQuestion } from "../trial-t3.ts"
import { ownerAnswer } from "../owner-fixture.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json, byRole, passCheck } = t

  await scenario("agent question: words added when builder finishes, more than 30 words, and two restarts arrive once in order", async c => {
    await agentQuestion()
    const { root, readFakeThread } = t.rig
    // Part A: words added in the exact moment a builder finishes must not be lost.
    {
      const p = c.project({ push: "alone" })
      const received: string[] = []
      let qId = "", bTurns = 0
      c.agent(byRole({
        leader: json({
          summary: "At-finish words test.",
          hard: 1,
          tasks: [{ n: 1, title: "Finish race", brief: "Write fin.txt", role: "builder", done_means: "fin.txt has v2", files: ["fin.txt"], after: [] }],
          tests: ["fin.txt has v2"],
          ask: false,
        }),
        builder: t => {
          bTurns++
          for (const m of t.message.matchAll(/\bFIN_[12]\b/g)) received.push(m[0]!)
          if (t.turn === 1) {
            t.write("fin.txt", "v1\n")
            t.ship("Write v1")
            // Add words at the exact moment turn 1 finishes, before the engine reads turn 1's done answer.
            quests.add(c.store.get("quest", qId)!, "FIN_1")
            quests.add(c.store.get("quest", qId)!, "FIN_2")
            return json({ done: true, summary: "Wrote v1", checks: [{ what: "cat", passed: true, saw: "v1" }] })
          }
          t.write("fin.txt", "v2\n")
          t.ship("Write v2")
          return json({ done: true, summary: "Wrote v2", checks: [{ what: "cat", passed: true, saw: "v2" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Words at builder finish", goal: "fin.txt has v2" })
      qId = q.id
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(bTurns === 2, `Finished turn must not be taken while words are unheard; expected 2 builder turns, saw ${bTurns}`)
      need(JSON.stringify(received) === JSON.stringify(["FIN_1", "FIN_2"]),
        `Words added at finish must arrive once in order, got ${JSON.stringify(received)}`)
      need(c.mainFile(p, "fin.txt") === "v2\n", `Expected v2 on main, got ${JSON.stringify(c.mainFile(p, "fin.txt"))}`)
      need(c.tasks(done.id)[0]?.tries === 1, "No retry counted for unheard words.")
    }

    // Part B: more than 30 words (36 total, wordsCut=6) across two restarts — every word arrives once in order.
    {
      const p = c.project({ push: "alone" })
      const received: string[] = []
      const expected = Array.from({ length: 36 }, (_, i) => `WORD_${String(i + 1).padStart(2, "0")}`)
      let bThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Over-30 words two restarts.",
          hard: 1,
          tasks: [{ n: 1, title: "Many words", brief: "Write many.txt", role: "builder", done_means: "many.txt exists", files: ["many.txt"], after: [] }],
          tests: ["many.txt exists"],
          ask: false,
        }),
        builder: t => {
          for (const m of t.message.matchAll(/\bWORD_\d\d\b/g)) received.push(m[0]!)
          if (t.turn === 1) {
            bThread = t.thread
            return json({ ask: [{ question: "First question before restart 1?", choices: ["Go 1"] }], about: "other" })
          }
          if (t.turn === 2) {
            return json({ ask: [{ question: "Second question before restart 2?", choices: ["Go 2"] }], about: "other" })
          }
          t.write("many.txt", `${received.length}\n`)
          t.ship("Write many.txt")
          return json({ done: true, summary: "Wrote many.txt", checks: [{ what: "cat", passed: true, saw: String(received.length) }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Many words two restarts", goal: "many.txt exists" })
      const qOpen1 = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const q1 = qOpen1.questions![0]!
      // Add words 01..15 while question 1 is open.
      for (let i = 0; i < 15; i++) quests.add(c.store.get("quest", q.id)!, expected[i]!)

      // Restart #1: answer question 1, wait until question 2 opens, then add words 16..36 (total 36, wordsCut=6).
      const child1 = `${root}/restart-many-1.ts`
      writeFileSync(child1, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as ask from ${JSON.stringify(join(import.meta.dir, "../../src/ask.ts"))}
import { ownerAnswer } from ${JSON.stringify(join(import.meta.dir, "../owner-fixture.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
const res = ownerAnswer(${JSON.stringify(q.id)}, ${JSON.stringify(q1.id)}, "Go 1", "owner")
if (!res.ok) throw new Error("Answer 1 failed: " + JSON.stringify(res))
for (const end = Date.now() + 120_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  const q2 = cur?.questions?.find(x => x.n === 2 && x.state === "open")
  if (q2) {
    const words = ${JSON.stringify(expected.slice(15))}
    for (const w of words) quests.add(store.get("quest", ${JSON.stringify(q.id)})!, w)
    const afterAdd = store.get("quest", ${JSON.stringify(q.id)})!
    if ((afterAdd.wordsCut ?? 0) !== 6 || (afterAdd.words?.length ?? 0) !== 30) {
      throw new Error("Expected wordsCut=6 and words.length=30, got cut=" + afterAdd.wordsCut + " len=" + afterAdd.words?.length)
    }
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw new Error("Question 2 did not open in restart 1: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
      const p1 = Bun.spawn([process.execPath, child1], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [c1, out1, err1] = await Promise.all([p1.exited, new Response(p1.stdout).text(), new Response(p1.stderr).text()])
      need(c1 === 0, `Restart #1 failed: ${err1 || out1}`)

      // Restart #2: answer question 2 and deliver.
      const child2 = `${root}/restart-many-2.ts`
      writeFileSync(child2, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as ask from ${JSON.stringify(join(import.meta.dir, "../../src/ask.ts"))}
import { ownerAnswer } from ${JSON.stringify(join(import.meta.dir, "../owner-fixture.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
const cur0 = store.get("quest", ${JSON.stringify(q.id)})!
const q2 = cur0.questions?.find(x => x.n === 2 && x.state === "open")
if (!q2) throw new Error("Missing open question 2 after restart 2")
const res = ownerAnswer(${JSON.stringify(q.id)}, q2.id, "Go 2", "owner")
if (!res.ok) throw new Error("Answer 2 failed: " + JSON.stringify(res))
for (const end = Date.now() + 120_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (cur?.state === "delivered" && cur.cleaned) process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Quest did not deliver in restart 2: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
      const p2 = Bun.spawn([process.execPath, child2], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [c2, out2, err2] = await Promise.all([p2.exited, new Response(p2.stdout).text(), new Response(p2.stderr).text()])
      c.store.show("quest", { ...qOpen1, state: "delivered", ended: Date.now(), closed: true, cleaned: true })
      need(c2 === 0, `Restart #2 failed: ${err2 || out2}`)
      need(JSON.stringify(received) === JSON.stringify(expected),
        `All 36 words across two restarts must arrive exactly once in order.\nExpected len=${expected.length}, got len=${received.length}\nGot: ${JSON.stringify(received)}`)
      need(readFakeThread(bThread)?.runCount === 3, `Expected 3 turns in same thread, got ${readFakeThread(bThread)?.runCount}`)
      need(c.mainFile(p, "many.txt") === "36\n", `Expected 36 in many.txt, got ${JSON.stringify(c.mainFile(p, "many.txt"))}`)
    }
  })

  await scenario("agent question: God tool ask counts no miss, caps at two retries, and shorter Asking survives", async c => {
    const askMod = await agentQuestion()
    const { askOnNextSend } = t.rig
    // Part A: God asks twice with its tool and then answers -> no miss counted.
    {
      const p = c.project({ push: "alone" })
      let godCalls = 0
      c.agent(byRole({
        god: t => {
          if (t.message.includes("Stop now.")) return "Stopped."
          godCalls++
          if (godCalls > 1) need(t.message.includes("asks:true and answers for the Inbox"), "Redirect tool questions into the owner Inbox")
          if (godCalls <= 2) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: [`god-q-${godCalls}`] }
          const tag = /\[([0-9a-f]{6})\]/.exec(t.message)?.[1] ?? ""
          return json({ reply: "Answered on third try.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
        },
      }))
      const note = god.wish(p, { text: "Check status", by: "owner" })
      await c.waitUntil("god recovered after 2 tool asks", () => c.store.get("message", note.id)?.note === "done", 60_000)
      need(godCalls === 3, `Expected 3 God calls (2 tool asks + 1 answer), got ${godCalls}`)
      need(!c.store.get("message", note.id)?.missed, `God tool asks (up to 2) must count no miss: ${JSON.stringify(c.store.get("message", note.id))}`)
    }

    // Part B: God asks 3 times in a row -> stops after 2 carries and fails with a plain message (no infinite loop).
    {
      const p = c.project({ push: "alone" })
      let godCalls = 0
      c.agent(byRole({
        god: t => {
          if (t.message.includes("Stop now.")) return "Stopped."
          godCalls++
          return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: [`loop-q-${godCalls}`] }
        },
      }))
      const note = god.wish(p, { text: "Loop test", by: "owner" })
      await c.waitUntil("god fails after 2 tool-ask retries", () => c.store.get("message", note.id)?.state === "failed", 60_000)
      for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(40) }
      need(godCalls === 3, `God must stop after 2 retries (3 total calls), got ${godCalls}`)
      const failMsg = c.store.get("message", `missed-${note.id}`)
      need(failMsg && failMsg.from === "god" && failMsg.text.includes("Loop test"),
        `Expected plain failure message in chat: ${JSON.stringify(failMsg)}`)
    }

    // Part C: Leader shorter() hits t3.Asking -> both findings and question survive in the same Leader thread.
    {
      c.rawAnswers(true)
      const p = c.project({ push: "alone" })
      let leaderThread = "", leaderFinalPrompt = "", leaderThreads = new Set<string>()
      c.agent(byRole({
        god: "Stopped.",
        leader: t => {
          leaderThreads.add(t.thread)
          if (t.turn === 1) {
            leaderThread = t.thread
            return json({
              summary: "Shorter asking test.",
              hard: 1,
              tasks: [{ n: 1, title: "Write short", brief: "Write short.txt", role: "builder", done_means: "short.txt exists", proof: [{ run: "HOME=/tmp/x true", before: true }], files: ["short.txt"], after: [] }],
              tests: ["short.txt exists"],
              ask: false,
            })
          }
          if (t.message.includes("Ichor cannot read questions of this tool")) {
            return json({ ask: [{ question: "Keep short.txt minimal?", choices: ["Yes", "No"] }], about: "other" })
          }
          leaderFinalPrompt = t.message
          return json({
            summary: "Fixed proof plan.",
            hard: 1,
            tasks: [{ n: 1, title: "Write short", brief: "Write short.txt", role: "builder", done_means: "short.txt exists", proof: [{ run: "test -f short.txt", before: true }], files: ["short.txt"], after: [] }],
            tests: ["short.txt exists"],
            ask: false,
          })
        },
        builder: t => {
          t.write("short.txt", "ok\n")
          t.ship("Write short.txt")
          return json({ done: true, result: "Wrote short.txt", summary: "Wrote short.txt" })
        },
        check: passCheck,
        judge: json({ passed: true, built: "Wrote short.txt", evidence: ["P1 passed"], asked: [{ of: 1, what: "short.txt exists", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
      }))

      const q = c.post(p, { title: "Shorter Asking", goal: "short.txt exists" })
      // Wait for Leader thread to be stored, BEFORE the next tick runs planning() -> shorter().
      const qStarted = await c.waitFor(q.id, x => x.state === "planning" && !!x.leader, 60_000)
      need(qStarted.leader!.thread === leaderThread, "Leader thread must match.")
      // Trigger pending tool ask on the next t3.send (which is shorter() sending the bad-proof rejection!).
      askOnNextSend(leaderThread, "shorter-req-1")

      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.who === "leader" && k.state === "open"), 60_000)
      const lq = qOpen.questions![0]!
      need(lq.kind === "asked" && lq.parts[0]!.text === "Keep short.txt minimal?",
        `shorter() Asking must record the Leader question, got ${JSON.stringify(lq)}`)
      need((qOpen.tries ?? 0) === 0, `shorter() Asking must count no try, got tries=${qOpen.tries}`)
      need(leaderThreads.size === 1, `shorter() Asking must stay in the same Leader thread, saw ${leaderThreads.size}`)

      need(ownerAnswer(q.id, lq.id, "Yes, keep it minimal", "owner").ok, "Answer to Leader question failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(leaderThreads.size === 1, `Leader must finish in the same thread, saw ${leaderThreads.size}`)
      need(leaderFinalPrompt.includes("Yes, keep it minimal") && leaderFinalPrompt.includes("HOME") && /mise/i.test(leaderFinalPrompt),
        `Leader must receive BOTH the owner's answer AND the shorter() proof findings:\n${leaderFinalPrompt}`)
      need(c.mainFile(p, "short.txt") === "ok\n", "short.txt must land on main.")
      need(done.questions![0]!.sent === true, "Leader question must be marked sent.")
    }
  })
}
