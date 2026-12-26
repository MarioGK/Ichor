/** Silent-god recovery trials for quest agents and open/answered questions (Q202 Task 2). */
import { rmSync, writeFileSync } from "node:fs"
import * as store from "../../src/store.ts"
import * as quests from "../../src/quests.ts"
import * as askMod from "../../src/ask.ts"
import { ownerAnswer } from "../owner-fixture.ts"
import { t3Home } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import type { Trial } from "../trial.ts"

const threadFile = (id: string) => `${t3Home}/threads/${id}.json`
const sendErrFile = (id: string) => `${t3Home}/threads/${id}.json.send-error`
const PLAIN_RE = /t3\s*code|t3\.codes|t3code:\/\/|\bthread\b/i

export default async (t: Trial) => {
  const { scenario, json, byRole, passCheck } = t

  await scenario("silent god: missing agent while open question is watched restarts without charging a try", async c => {
    const origWatch = askMod.askTiming.watchMs
    askMod.askTiming.watchMs = 10
    try {
      const p = c.project({ push: "alone" })
      let firstThread = "", secondThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Open watch gone.",
          hard: 1,
          tasks: [{ n: 1, title: "Watch task", brief: "Write watch.txt", role: "builder", done_means: "watch.txt exists", files: ["watch.txt"], after: [] }],
          tests: ["watch.txt exists"],
          ask: false,
        }),
        builder: turn => {
          if (!firstThread) {
            firstThread = turn.thread
            return json({ ask: [{ question: "Which flavor?", choices: ["Mint", "Vanilla"] }], about: "other" })
          }
          secondThread = turn.thread
          turn.write("watch.txt", "recovered\n")
          turn.ship("Write watch.txt")
          return json({ done: true, summary: "Recovered", checks: [{ what: "cat", passed: true, saw: "recovered" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Open question gone", goal: "watch.txt exists" })
      const openQ = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const qId = openQ.questions![0]!.id
      rmSync(threadFile(firstThread), { force: true })
      await Bun.sleep(25)

      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
      need(secondThread && secondThread !== firstThread, "Missing agent must be replaced.")
      const closedQ = done.questions!.find(k => k.id === qId)!
      need(closedQ.state === "closed" && closedQ.why === "The agent is gone; trying again.", `Bad closed why: ${JSON.stringify(closedQ)}`)
      need(!PLAIN_RE.test(closedQ.why ?? ""), `Closed why not plain: ${closedQ.why}`)
      need(c.tasks(done.id)[0]!.tries === 1, `Expected tries=1, got ${c.tasks(done.id)[0]!.tries}`)
    } finally {
      askMod.askTiming.watchMs = origWatch
    }
  })

  await scenario("silent god: removed server while open question is watched restarts on healthy server", async c => {
    const origWatch = askMod.askTiming.watchMs
    askMod.askTiming.watchMs = 10
    try {
      const tempSrv = store.save("server", {
        id: "gamma-temp",
        ssh: null,
        on: true,
        load: { at: Date.now(), online: true, cores: 8, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 },
      })
      const p = c.project({ push: "alone" })
      let firstThread = "", firstServer = "", secondThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Server removed watch.",
          hard: 1,
          tasks: [{ n: 1, title: "Srv watch", brief: "Write srv.txt", role: "builder", done_means: "srv.txt exists", files: ["srv.txt"], after: [] }],
          tests: ["srv.txt exists"],
          ask: false,
        }),
        builder: turn => {
          if (!firstThread) {
            firstThread = turn.thread
            return json({ ask: [{ question: "Proceed after move?", choices: ["Yes"] }], about: "other" })
          }
          secondThread = turn.thread
          turn.write("srv.txt", "moved\n")
          turn.ship("Write srv.txt")
          return json({ done: true, summary: "Moved", checks: [{ what: "cat", passed: true, saw: "moved" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Server removed open q", goal: "srv.txt exists" })
      const openQ = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      firstServer = openQ.questions![0]!.server
      const qId = openQ.questions![0]!.id
      const removed = store.get("server", firstServer)!
      store.remove("server", firstServer)
      await Bun.sleep(25)
      try {
        const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
        need(secondThread && secondThread !== firstThread, "Agent on removed server must be replaced.")
        const closedQ = done.questions!.find(k => k.id === qId)!
        need(closedQ.state === "closed" && closedQ.why === `The server ${firstServer} is gone; trying again.`, `Bad server-removed why: ${JSON.stringify(closedQ)}`)
        need(c.tasks(done.id)[0]!.tries === 1, `Expected tries=1, got ${c.tasks(done.id)[0]!.tries}`)
      } finally {
        store.save("server", removed)
        if (store.get("server", tempSrv.id)) store.remove("server", tempSrv.id)
      }
    } finally {
      askMod.askTiming.watchMs = origWatch
    }
  })

  await scenario("silent god: answer delivery handles gone agent, send-time gone, and temporary failure", async c => {
    const origRetry = askMod.askTiming.retryMs
    const origLost = askMod.askTiming.lostMs
    askMod.askTiming.retryMs = 30
    askMod.askTiming.lostMs = 30_000
    try {
      // Part A: agent gone before probe -> replacement receives exact answer and additions once, tries=1
      {
        const p = c.project({ push: "alone" })
        let firstThread = "", secondThread = "", received = "", deliveries = 0
        c.agent(byRole({
          leader: json({
            summary: "Gone before answer.",
            hard: 1,
            tasks: [{ n: 1, title: "Ans gone", brief: "Write ans-gone.txt", role: "builder", done_means: "ans-gone.txt exists", files: ["ans-gone.txt"], after: [] }],
            tests: ["ans-gone.txt exists"],
            ask: false,
          }),
          builder: turn => {
            if (!firstThread) {
              firstThread = turn.thread
              return json({ ask: [{ question: "Which color?", choices: ["Green", "Red"] }], about: "other" })
            }
            deliveries++
            secondThread = turn.thread
            received = turn.message
            turn.write("ans-gone.txt", "ok\n")
            turn.ship("Write ans-gone.txt")
            return json({ done: true, summary: "Done", checks: [{ what: "cat", passed: true, saw: "ok" }] })
          },
          check: passCheck,
          judge: json({ passed: true, evidence: ["ok"], problems: [] }),
        }))

        const q = c.post(p, { title: "Gone on answer", goal: "ans-gone.txt exists" })
        const openQ = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
        const question = openQ.questions![0]!
        quests.add(openQ, "EXTRA_ADD_EXACT")
        rmSync(threadFile(firstThread), { force: true })
        need(ownerAnswer(q.id, question.id, "Green-exact", "owner").ok, "Answer failed.")

        const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
        need(secondThread && secondThread !== firstThread, "Must start replacement builder.")
        need(deliveries === 1, `Expected 1 replacement delivery, got ${deliveries}`)
        need(received.includes("Green-exact") && received.includes("EXTRA_ADD_EXACT"), `Missing answer or addition:\n${received}`)
        need(c.tasks(done.id)[0]!.tries === 1, `Expected tries=1, got ${c.tasks(done.id)[0]!.tries}`)
        need(done.questions![0]!.sent === true, "Question must be marked sent after restart.")
      }

      // Part B: send-time gone after successful probe -> restarts without losing answer
      {
        const p = c.project({ push: "alone" })
        let firstThread = "", secondThread = "", received = ""
        c.agent(byRole({
          leader: json({
            summary: "Send-time gone.",
            hard: 1,
            tasks: [{ n: 1, title: "Send gone", brief: "Write sg.txt", role: "builder", done_means: "sg.txt exists", files: ["sg.txt"], after: [] }],
            tests: ["sg.txt exists"],
            ask: false,
          }),
          builder: turn => {
            if (!firstThread) {
              firstThread = turn.thread
              return json({ ask: [{ question: "Confirm send-time?", choices: ["Yes"] }], about: "other" })
            }
            secondThread = turn.thread
            received = turn.message
            turn.write("sg.txt", "ok\n")
            turn.ship("Write sg.txt")
            return json({ done: true, summary: "Done", checks: [{ what: "cat", passed: true, saw: "ok" }] })
          },
          check: passCheck,
          judge: json({ passed: true, evidence: ["ok"], problems: [] }),
        }))

        const q = c.post(p, { title: "Send-time gone", goal: "sg.txt exists" })
        const openQ = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
        const question = openQ.questions![0]!
        // Probe succeeds; actual `thread send` fails with missing thread and removes thread file.
        writeFileSync(sendErrFile(firstThread), JSON.stringify({ left: 1, msg: "The thread is no longer available.", deleteThread: true }))
        need(ownerAnswer(q.id, question.id, "Yes-after-probe", "owner").ok, "Answer failed.")

        const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
        need(secondThread && secondThread !== firstThread, "Send-time gone must replace builder.")
        need(received.includes("Yes-after-probe"), `Replacement lost answer:\n${received}`)
        need(c.tasks(done.id)[0]!.tries === 1, `Expected tries=1, got ${c.tasks(done.id)[0]!.tries}`)
      }

      // Part C: temporary misleading send failure -> keeps pending answer and delivers to ORIGINAL agent
      {
        const p = c.project({ push: "alone" })
        let firstThread = "", otherThread = "", received = ""
        c.agent(byRole({
          leader: json({
            summary: "Temp send failure.",
            hard: 1,
            tasks: [{ n: 1, title: "Temp ans", brief: "Write temp.txt", role: "builder", done_means: "temp.txt exists", files: ["temp.txt"], after: [] }],
            tests: ["temp.txt exists"],
            ask: false,
          }),
          builder: turn => {
            if (!firstThread) {
              firstThread = turn.thread
              return json({ ask: [{ question: "Keep original?", choices: ["Yes"] }], about: "other" })
            }
            if (turn.thread !== firstThread) otherThread = turn.thread
            received = turn.message
            turn.write("temp.txt", "same\n")
            turn.ship("Write temp.txt")
            return json({ done: true, summary: "Done", checks: [{ what: "cat", passed: true, saw: "same" }] })
          },
          check: passCheck,
          judge: json({ passed: true, evidence: ["ok"], problems: [] }),
        }))

        const q = c.post(p, { title: "Temp send failure", goal: "temp.txt exists" })
        const openQ = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
        const question = openQ.questions![0]!
        writeFileSync(sendErrFile(firstThread), JSON.stringify({ left: 1, msg: "ssh: connection reset by peer (file was not found)" }))
        need(ownerAnswer(q.id, question.id, "Yes-original", "owner").ok, "Answer failed.")

        const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
        need(!otherThread, `Temporary send failure must NOT replace agent, got ${otherThread}`)
        need(received === "Yes-original", `Original agent must receive exact answer, got ${JSON.stringify(received)}`)
        need(c.tasks(done.id)[0]!.tries === 1, `Expected tries=1, got ${c.tasks(done.id)[0]!.tries}`)
      }
    } finally {
      askMod.askTiming.retryMs = origRetry
      askMod.askTiming.lostMs = origLost
    }
  })
}
