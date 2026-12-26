/** The God answers a question by itself only with words that really stand there. */
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as god from "../../src/god.ts"
import * as settleMod from "../../src/settle.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json, byRole, passCheck, finishFakeThread } = t
  const { root, t3Home, defaultModels, readFakeThread } = t.rig

  await scenario("god settles: restart during the hold and restart after hold expires", async c => {
    settleMod.installSettleHold()
    settleMod.settleTiming.holdMs = 30_000
    settleMod.settleTiming.pollMs = 60_000

    const owner = c.store.save("user", { id: "owner-gs-5", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    let settleStarts = 0

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        if (t.title.startsWith("[GOD][SETTLE]")) {
          settleStarts++
          return { status: "running", text: "" }
        }
        return json({ reply: "Ok.", asks: false, notes: [], quests: [] })
      },
      leader: json({
        summary: "Build cli.txt.", hard: 1,
        tasks: [{ n: 1, title: "Write cli.txt", brief: "Create cli.txt", role: "builder", done_means: "cli.txt exists", files: ["cli.txt"], after: [] }],
        tests: ["cli.txt exists"], ask: false,
      }),
      builder: t => {
        if (t.turn === 1) return json({ ask: [{ question: "Which CLI output format?", choices: ["JSON", "Text"] }], about: "other" })
        t.write("cli.txt", `${t.message}\n`); t.ship("cli")
        return json({ done: true, summary: "Wrote cli.txt" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const n1 = c.store.save("message", { id: "gs5-n1", project: p.id, from: "you", by: owner.id, text: "Build CLI and always use JSON output by default.", at: Date.now(), note: "done" })
    const q1 = c.post(p, { title: "CLI output", goal: "cli.txt exists", words: [n1.text], notes: [n1.id], by: owner.id })
    const held = await c.waitUntil("q1 has persisted hold and settleRun", () => {
      const q = c.store.get("quest", q1.id)
      const qst = q?.questions?.[0] as settleMod.SettleQuestion | undefined
      return qst?.hold && qst.settleRun ? qst : undefined
    }, 60_000)
    const origHold = held.hold!
    const origThread = held.settleRun!.thread
    need(settleStarts === 1, `Expected 1 settle start before restart, saw ${settleStarts}`)

    // Also store a second quest whose hold ALREADY expired before the restarted process comes up.
    const qExp = c.store.save("quest", {
      id: "q-gs5-expired", n: 50, project: p.id, title: "Expired hold", goal: "g", words: [n1.text], notes: [n1.id],
      state: "planning", round: 1, at: Date.now() - 10_000,
      leader: { server: "alpha", thread: "thr-exp-1", link: "", model: defaultModels.leader, started: Date.now() - 8_000 },
      questions: [{
        id: "q-gs5-expired-q1", n: 1, who: "leader", thread: "thr-exp-1", server: "alpha",
        at: Date.now() - 8_000, hold: Date.now() - 2_000,
        parts: [{ text: "Which color?", choices: ["Red", "Blue"] }],
        about: "other", kind: "asked", state: "open",
      }],
    })

    // Let any in-flight parent pollSettle see the still-running settle thread and exit before spawning the restarted child.
    await Bun.sleep(500)

    const settledReplyText = json({
      settled: [{ question: `q${q1.n}-1`, text: "JSON", from: "quest", quote: "always use JSON output by default" }],
    })
    const origThreadFile = `${t3Home}/threads/${origThread}.json`

    const childScript = `${root}/restart-god-settles.ts`
    writeFileSync(childScript, `import { readFileSync, renameSync, writeFileSync } from "node:fs"
import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as settle from ${JSON.stringify(join(import.meta.dir, "../../src/settle.ts"))}
import * as status from ${JSON.stringify(join(import.meta.dir, "../../src/status.ts"))}
settle.settleTiming.pollMs = 40
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
// Verify stored hold timestamp and running settleRun survived restart untouched.
const beforeQ1 = store.get("quest", ${JSON.stringify(q1.id)})!
const beforeQ1Q = beforeQ1.questions?.[0] as settle.SettleQuestion | undefined
if (beforeQ1Q?.hold !== ${origHold}) throw new Error("Stored hold timestamp changed across restart: " + JSON.stringify(beforeQ1Q))
if (beforeQ1Q?.settleRun?.thread !== ${JSON.stringify(origThread)}) throw new Error("Stored settleRun lost across restart: " + JSON.stringify(beforeQ1Q))
// Now complete the in-flight settle thread after restart (while still within the original hold window).
const thrPath = ${JSON.stringify(origThreadFile)}
const thrDoc = JSON.parse(readFileSync(thrPath, "utf8"))
thrDoc.status = "completed"
thrDoc.runCount = (thrDoc.runCount ?? 1) + 1
thrDoc.messages = [...(thrDoc.messages ?? []), { role: "assistant", text: ${JSON.stringify(settledReplyText)} }]
thrDoc.updatedAt = new Date().toISOString()
const thrTmp = thrPath + ".done." + Math.random().toString(36).slice(2)
writeFileSync(thrTmp, JSON.stringify(thrDoc))
renameSync(thrTmp, thrPath)
for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
  syncLoads()
  quests.tick()
  const cur1 = store.get("quest", ${JSON.stringify(q1.id)})
  const curExp = store.get("quest", ${JSON.stringify(qExp.id)})
  const expMsg = store.get("message", "ask-q-gs5-expired-q1")
  if (cur1?.state === "delivered" && curExp?.questions?.[0]?.hold === undefined && expMsg && status.needsYou(curExp)) {
    const q1Q = cur1.questions?.[0]
    if (q1Q?.by !== "god" || q1Q.answer !== "JSON") throw new Error("q1 not settled by god after restart: " + JSON.stringify(q1Q))
    if (!store.get("message", "settled-" + q1Q.id)) throw new Error("Missing settled-... message after restart.")
    if (store.get("message", "ask-" + q1Q.id)) throw new Error("Settled q1 must not have ask-... message.")
    if (store.get("message", "settled-q-gs5-expired-q1")) throw new Error("Expired hold must not be settled.")
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw new Error("Restart child timed out: q1=" + JSON.stringify(store.get("quest", ${JSON.stringify(q1.id)})) + " qExp=" + JSON.stringify(store.get("quest", ${JSON.stringify(qExp.id)})))
`)
    const proc = Bun.spawn([process.execPath, childScript], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
    const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    c.store.show("quest", { ...c.store.get("quest", q1.id)!, state: "delivered", ended: Date.now(), closed: true, cleaned: true })
    c.store.show("quest", { ...c.store.get("quest", qExp.id)!, state: "stopped", ended: Date.now(), closed: true, cleaned: true })
    c.store.show("project", { ...c.store.get("project", p.id)!, archived: Date.now() })
    need(exitCode === 0, `Restart child failed: ${stderrText || stdoutText}`)
    need(settleStarts === 1, `Restart must resume existing settle thread and start 0 new ones, saw ${settleStarts}`)
    need(c.mainFile(p, "cli.txt") === "JSON\n", "q1 must deliver JSON after restart.")
  })

  await scenario("god settles: owner note in between goes first and is never held up", async c => {
    settleMod.installSettleHold()
    settleMod.settleTiming.holdMs = 20_000
    settleMod.settleTiming.pollMs = 40

    const owner = c.store.save("user", { id: "owner-gs-6", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    const godOrder: string[] = []
    let ownerNoteBeforeId = ""

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        if (t.title.startsWith("[GOD][SETTLE]")) {
          const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? ""
          godOrder.push(`settle:${qTag}`)
          if (t.message.includes("Which background")) {
            return json({
              settled: [{ question: qTag, text: "Dark slate", from: "quest", quote: "always use dark slate background" }],
            })
          }
          // Part B: hang this settle turn so we can send an owner note while it is running!
          return { status: "running", text: "" }
        }
        const openPart = t.message.split("Open notes (handle every one):").at(-1) ?? t.message
        const tag = /\[([0-9a-f]{6})\]/i.exec(openPart)?.[1] ?? ""
        if (openPart.includes("Owner note waiting before settle")) {
          godOrder.push("owner:before")
          return json({ reply: "Handled first.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
        }
        if (openPart.includes("Owner note during running settle")) {
          godOrder.push("owner:during")
          return json({ reply: "Handled while settle ran.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
        }
        return json({ reply: "Ok.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
      },
      leader: t => {
        const file = t.title.includes("Theme") ? "theme.txt" : "footer.txt"
        return json({
          summary: `Build ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        const file = t.title.includes("theme.txt") ? "theme.txt" : "footer.txt"
        if (t.turn === 1) {
          if (file === "theme.txt") {
            // Queue an owner note at the exact moment the held question is about to be recorded!
            const m = god.wish(c.store.get("project", p.id)!, { text: "Owner note waiting before settle", by: owner.id })
            ownerNoteBeforeId = m.id
            return json({ ask: [{ question: "Which background color?", choices: ["Dark slate", "Black"] }], about: "other" })
          }
          return json({ ask: [{ question: "Which footer text?", choices: ["Copyright 2026", "None"] }], about: "other" })
        }
        t.write(file, `${t.message}\n`); t.ship(`Ship ${file}`)
        return json({ done: true, summary: `Wrote ${file}` })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // Part A: owner note open when held question arrives -> owner note MUST go BEFORE settle turn!
    const n1 = c.store.save("message", { id: "gs6-n1", project: p.id, from: "you", by: owner.id, text: "Build theme and always use dark slate background.", at: Date.now(), note: "done" })
    const q1 = c.post(p, { title: "Theme", goal: "theme.txt exists", words: [n1.text], notes: [n1.id], by: owner.id })
    await c.waitFor(q1.id, x => x.state === "delivered", 120_000)
    await c.waitUntil("owner note before settle done", () => !!ownerNoteBeforeId && c.store.get("message", ownerNoteBeforeId)?.note === "done", 30_000)
    const ownerIdx = godOrder.indexOf("owner:before")
    const settleIdx = godOrder.indexOf(`settle:q${q1.n}-1`)
    need(ownerIdx >= 0 && settleIdx >= 0 && ownerIdx < settleIdx,
      `Owner note must go BEFORE settle turn, got order: ${JSON.stringify(godOrder)}`)

    // Part B: owner note arrives while a settle turn is ALREADY running and hanging -> owner note finishes immediately!
    const n2 = c.store.save("message", { id: "gs6-n2", project: p.id, from: "you", by: owner.id, text: "Build footer and always show copyright 2026.", at: Date.now(), note: "done" })
    const q2 = c.post(p, { title: "Footer", goal: "footer.txt exists", words: [n2.text], notes: [n2.id], by: owner.id })
    const q2Held = await c.waitUntil("q2 settle turn is running", () => {
      const qst = c.store.get("quest", q2.id)?.questions?.[0] as settleMod.SettleQuestion | undefined
      return qst?.settleRun ? qst : undefined
    }, 60_000)
    const q2SettleThread = q2Held.settleRun!.thread
    const mDuring = god.wish(c.store.get("project", p.id)!, { text: "Owner note during running settle", by: owner.id })
    await c.waitUntil("owner note finishes while settle is still running", () => c.store.get("message", mDuring.id)?.note === "done", 60_000)
    need(readFakeThread(q2SettleThread)?.runCount === 1 && c.store.get("quest", q2.id)?.questions?.[0]?.state === "open",
      "Owner note must finish without waiting for the running settle turn.")

    finishFakeThread(q2SettleThread, json({
      settled: [{ question: `q${q2.n}-1`, text: "Copyright 2026", from: "quest", quote: "always show copyright 2026" }],
    }))
    await c.waitFor(q2.id, x => x.state === "delivered", 120_000)
    need(c.mainFile(p, "footer.txt") === "Copyright 2026\n", "q2 must deliver after settle finishes.")
  })

  await scenario("god settles: owner correction goes to the quest as added words and reaches the agent", async c => {
    settleMod.installSettleHold()
    settleMod.settleTiming.holdMs = 15_000
    settleMod.settleTiming.pollMs = 40

    const owner = c.store.save("user", { id: "owner-gs-7", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    let builderThread = ""
    let turn2Answer = ""
    let turn3Correction = ""
    let godSawSettledLine = false

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        if (t.title.startsWith("[GOD][SETTLE]")) {
          const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? ""
          return json({
            settled: [{ question: qTag, text: "Semicolon", from: "quest", quote: "always use semicolons as delimiter" }],
          })
        }
        if (t.message.includes("I answered The builder of task 1 with \"Semicolon\"")) godSawSettledLine = true
        const openPart = t.message.split("Open notes (handle every one):").at(-1) ?? t.message
        const tag = /\[([0-9a-f]{6})\]/i.exec(openPart)?.[1] ?? ""
        return json({
          reply: "Sent your correction to quest 1.", asks: false,
          notes: [{ id: tag, became: "steer", quest: 1 }],
          steer: [{ quest: 1, do: "add" }],
          quests: [],
        })
      },
      leader: json({
        summary: "Build export.txt.", hard: 1,
        tasks: [{ n: 1, title: "Write export.txt", brief: "Create export.txt", role: "builder", done_means: "export.txt exists", files: ["export.txt"], after: [] }],
        tests: ["export.txt exists"], ask: false,
      }),
      builder: t => {
        if (t.turn === 1) {
          builderThread = t.thread
          return json({ ask: [{ question: "Which delimiter should export use?", choices: ["Comma", "Semicolon"] }], about: "other" })
        }
        if (t.turn === 2) {
          turn2Answer = t.message
          // Keep builder working so the owner's correction reaches the running agent via added words!
          return { status: "running", text: "" }
        }
        turn3Correction = t.message
        t.write("export.txt", "pipe\n"); t.ship("Use pipe delimiter per owner correction")
        return json({ done: true, summary: "Wrote export.txt with pipe delimiter" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const n1 = c.store.save("message", { id: "gs7-n1", project: p.id, from: "you", by: owner.id, text: "Build export and always use semicolons as delimiter.", at: Date.now(), note: "done" })
    const q1 = c.post(p, { title: "Export", goal: "export.txt exists", words: [n1.text], notes: [n1.id], by: owner.id })

    await c.waitUntil("god settled and builder received god answer", () => {
      const qst = c.store.get("quest", q1.id)?.questions?.[0]
      return !!qst && qst.by === "god" && !!c.store.get("message", `settled-${qst.id}`) && turn2Answer === "Semicolon"
    }, 60_000)

    const corrText = "Actually change quest 1 delimiter to pipe | instead of semicolon."
    const corrNote = god.wish(c.store.get("project", p.id)!, { text: corrText, by: owner.id })
    await c.waitFor(q1.id, x => x.state === "delivered", 120_000)

    const finalQ = c.store.get("quest", q1.id)!
    need(godSawSettledLine, "God conversation history must include the one-line settled report so the God understands the correction.")
    need((finalQ.words ?? []).includes(corrText), `Owner correction must be stored in quest.words: ${JSON.stringify(finalQ.words)}`)
    need(turn3Correction.includes(corrText), `Owner correction must reach the agent thread, got: ${JSON.stringify(turn3Correction)}`)
    need(readFakeThread(builderThread)?.runCount === 3, "Builder must receive answer then owner correction in the same thread.")
    need(c.mainFile(p, "export.txt") === "pipe\n", "Corrected work must land on main.")
    need(c.store.get("message", corrNote.id)?.became?.kind === "steer", "Owner correction note must close as steer.")
  })
}
