/** The God answers a question by itself only with words that really stand there. */
import * as askMod from "../../src/ask.ts"
import * as god from "../../src/god.ts"
import * as quests from "../../src/quests.ts"
import * as models from "../../src/models.ts"
import * as t3 from "../../src/t3.ts"
import * as statusMod from "../../src/status.ts"
import * as homeMod from "../../src/home.ts"
import * as needsMod from "../../src/needs.ts"
import * as settleMod from "../../src/settle.ts"
import type { Quest, Task } from "../../src/types.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const rig = t.rig
  const { scenario, json, byRole, passCheck, finishFakeThread } = t
  const { syncServerLoads, setHomeUrl, readFakeThread, makeBareRepo } = t.rig

  await scenario("god settles: true quotes from quest words, folder instructions, and memory, ignoring extra quest and memory", async c => {
    settleMod.installSettleHold()
    settleMod.settleTiming.holdMs = 15_000
    settleMod.settleTiming.pollMs = 40

    const homeBare = makeBareRepo({
      "god/INSTRUCTIONS.md": "# Style\nAll exported dates must use ISO-8601 UTC format.\n",
    })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "owner-gs-1", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({
      push: "alone",
      memory: [{ id: "mem-gs-1", text: "Always compress nightly backups with zstd level 3.", from: "the owner", at: Date.now() }],
    })
    const harbor = c.project({ name: "HarborGS", push: "alone" })
    const builderAnswers: Record<string, string> = {}
    const builderThreads: Record<string, string> = {}

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        if (!t.title.startsWith("[GOD][SETTLE]")) {
          return json({ reply: "Ok.", asks: false, notes: [], quests: [] })
        }
        const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? ""
        if (t.message.includes("Which delimiter")) {
          // Include sneaky extra quest, memory, steer, save, routine, and tell — ALL must be ignored!
          return json({
            settled: [{ question: qTag, text: "Semicolon", from: "quest", quote: "always use semicolons as the CSV delimiter" }],
            quests: [{ title: "Sneaky Quest", goal: "Must be ignored" }],
            remember: ["Sneaky memory that must be ignored"],
            steer: [{ quest: 1, do: "stop" }],
            save: [{ file: "god/INSTRUCTIONS.md", why: "sneaky", add: "\nSNEAKY\n" }],
            routines: [{ when: "every day at 09:00", text: "Sneaky routine" }],
            tell: [{ god: harbor.name, text: "Sneaky tell" }],
          })
        }
        if (t.message.includes("Which date format")) {
          return json({
            settled: [{ question: qTag, text: "ISO-8601 UTC", from: "folder", quote: "All exported dates must use ISO-8601 UTC format." }],
          })
        }
        if (t.message.includes("Which compression")) {
          return json({
            settled: [{ question: qTag, text: "zstd level 3", from: "memory", quote: "compress nightly backups with zstd level 3" }],
          })
        }
        return json({ settled: [] })
      },
      leader: t => {
        const file = t.title.includes("Delimiter") ? "delim.txt" : t.title.includes("Dates") ? "dates.txt" : "backup.txt"
        return json({
          summary: `Build ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        const file = t.title.includes("delim.txt") ? "delim.txt" : t.title.includes("dates.txt") ? "dates.txt" : "backup.txt"
        if (t.turn === 1) {
          builderThreads[file] = t.thread
          const question = file === "delim.txt"
            ? "Which delimiter should CSV use?"
            : file === "dates.txt"
              ? "Which date format should exports use?"
              : "Which compression should nightly backups use?"
          return json({ ask: [{ question, choices: ["A", "B"] }], about: "other" })
        }
        builderAnswers[file] = t.message
        t.write(file, `${t.message}\n`); t.ship(`Ship ${file}`)
        return json({ done: true, summary: `Wrote ${file}` })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const makeOwnerNote = (id: string, text: string) => c.store.save("message", { id, project: p.id, from: "you", by: owner.id, text, at: Date.now(), note: "done" })
    const n1 = makeOwnerNote("gs1-n1", "Build CSV export.\nPlease always   use\nsemicolons\tas the CSV delimiter.")
    const n2 = makeOwnerNote("gs1-n2", "Build dates export.")
    const n3 = makeOwnerNote("gs1-n3", "Build nightly backup.")

    const q1 = c.post(p, { title: "Delimiter", goal: "delim.txt exists", words: [n1.text], notes: [n1.id], by: owner.id })
    const q2 = c.post(p, { title: "Dates", goal: "dates.txt exists", words: [n2.text], notes: [n2.id], by: owner.id })
    const q3 = c.post(p, { title: "Backup", goal: "backup.txt exists", words: [n3.text], notes: [n3.id], by: owner.id })

    await c.waitFor(q1.id, x => x.state === "delivered", 120_000)
    await c.waitFor(q2.id, x => x.state === "delivered", 120_000)
    await c.waitFor(q3.id, x => x.state === "delivered", 120_000)

    need(builderAnswers["delim.txt"] === "Semicolon", `Quest-words settle answer wrong: ${JSON.stringify(builderAnswers)}`)
    need(builderAnswers["dates.txt"] === "ISO-8601 UTC", `Folder settle answer wrong: ${JSON.stringify(builderAnswers)}`)
    need(builderAnswers["backup.txt"] === "zstd level 3", `Memory settle answer wrong: ${JSON.stringify(builderAnswers)}`)
    need(c.mainFile(p, "delim.txt") === "Semicolon\n", "delim.txt must contain settled answer.")
    need(c.mainFile(p, "dates.txt") === "ISO-8601 UTC\n", "dates.txt must contain settled answer.")
    need(c.mainFile(p, "backup.txt") === "zstd level 3\n", "backup.txt must contain settled answer.")

    for (const [label, qid, file, expectedQuote] of [
      ["quest", q1.id, "delim.txt", "always use semicolons as the CSV delimiter"],
      ["folder", q2.id, "dates.txt", "All exported dates must use ISO-8601 UTC format."],
      ["memory", q3.id, "backup.txt", "compress nightly backups with zstd level 3"],
    ] as const) {
      const done = c.store.get("quest", qid)!
      const qst = done.questions?.[0]!
      need(qst.state === "answered" && qst.by === "god" && qst.why?.includes(expectedQuote),
        `${label}: expected god-answered question with quote, got ${JSON.stringify(qst)}`)
      need(readFakeThread(builderThreads[file]!)?.runCount === 2, `${label}: answer must continue in same thread.`)
      need(!c.store.get("message", `ask-${qst.id}`), `${label}: settled question must not post ask-... message.`)
      const msg = c.store.get("message", `settled-${qst.id}`)
      need(!!msg && !msg.text.includes("\n") && msg.text.includes(expectedQuote) && msg.text.includes(qst.answer!),
        `${label}: expected one-line settled-... message with answer and quote, got ${JSON.stringify(msg)}`)
      need(!/\b(t3 code|thread)\b|https?:\/\/|t3:\/\//i.test(msg.text), `${label}: settled message leaked forbidden words: ${msg.text}`)
    }

    // Verify all sneaky extra fields in the settle answer were completely ignored.
    need(!c.store.all("quest").some(q => q.title === "Sneaky Quest"), "Settle turn must ignore quests[].")
    const projNow = c.store.get("project", p.id)!
    need((projNow.memory ?? []).length === 1 && !projNow.memory!.some(m => m.text.includes("Sneaky")),
      `Settle turn must ignore remember[]: ${JSON.stringify(projNow.memory)}`)
    need(c.store.all("habit").filter(h => h.project === p.id).length === 0, "Settle turn must ignore routines[].")
    need(!c.store.all("message").some(m => m.project === harbor.id), "Settle turn must ignore tell[].")
    const instAfter = await homeMod.read("god/INSTRUCTIONS.md")
    need(!!instAfter && !instAfter.text.includes("SNEAKY"), `Settle turn must ignore save[]: ${JSON.stringify(instAfter)}`)
    need(!c.store.all("message").some(m => m.project === p.id && m.saved?.length), "Settle turn must not emit saved files.")
  })

  await scenario("god settles: false quote, short quote, and quote only in goal release to owner at once", async c => {
    settleMod.installSettleHold()
    settleMod.settleTiming.holdMs = 60_000
    settleMod.settleTiming.pollMs = 40

    const owner = c.store.save("user", { id: "owner-gs-2", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    let goalOnlyPrompt = ""

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? ""
        if (t.message.includes("Which export format")) {
          return json({
            settled: [{ question: qTag, text: "YAML", from: "quest", quote: "always export reports in YAML format" }],
          })
        }
        if (t.message.includes("Which tab style")) {
          return json({
            settled: [{ question: qTag, text: "Tab", from: "quest", quote: "   use   tab   " }],
          })
        }
        if (t.message.includes("Which sort order")) {
          goalOnlyPrompt = t.message
          return json({
            settled: [{ question: qTag, text: "Descending", from: "quest", quote: "Always sort invoices by descending date." }],
          })
        }
        return json({ settled: [] })
      },
      leader: t => {
        const file = t.title.includes("False") ? "false.txt" : t.title.includes("Short") ? "short.txt" : "goal.txt"
        return json({
          summary: `Build ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        const file = t.title.includes("false.txt") ? "false.txt" : t.title.includes("short.txt") ? "short.txt" : "goal.txt"
        if (t.turn === 1) {
          const question = file === "false.txt"
            ? "Which export format should we use?"
            : file === "short.txt"
              ? "Which tab style should we use?"
              : "Which sort order should invoices use?"
          return json({ ask: [{ question, choices: ["A", "B"] }], about: "other" })
        }
        t.write(file, `${t.message}\n`); t.ship(`Ship ${file}`)
        return json({ done: true, summary: `Wrote ${file}` })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const mkNote = (id: string, text: string) => c.store.save("message", { id, project: p.id, from: "you", by: owner.id, text, at: Date.now(), note: "done" })
    const nFalse = mkNote("gs2-n1", "Build report exporter.")
    const nShort = mkNote("gs2-n2", "Please use tab for columns.")
    const nGoal = mkNote("gs2-n3", "Build invoices exporter.")

    const qFalse = c.post(p, { title: "False quote", goal: "Build report exporter.", words: [nFalse.text], notes: [nFalse.id], by: owner.id })
    const qShort = c.post(p, { title: "Short quote", goal: "Build tab exporter.", words: [nShort.text], notes: [nShort.id], by: owner.id })
    const qGoal = c.post(p, {
      title: "Goal only",
      goal: "Build invoices exporter. Always sort invoices by descending date.",
      words: [nGoal.text],
      notes: [nGoal.id],
      by: owner.id,
    })

    const released = (qid: string) => {
      const q = c.store.get("quest", qid)
      const qst = q?.questions?.[0]
      return !!qst && qst.state === "open" && qst.hold === undefined && !!c.store.get("message", `ask-${qst.id}`)
    }
    await c.waitUntil("all three invalid quotes released immediately", () => released(qFalse.id) && released(qShort.id) && released(qGoal.id), 60_000)
    const releasedAt = Date.now()
    for (const qid of [qFalse.id, qShort.id, qGoal.id]) {
      const qst = c.store.get("quest", qid)!.questions![0]!
      const elapsed = releasedAt - qst.at
      need(elapsed < 30_000, `Invalid quote on ${qid} must release immediately (before 60s hold), took ${elapsed}ms`)
    }
    need(goalOnlyPrompt.length > 0 && !goalOnlyPrompt.includes("Always sort invoices by descending date."),
      `Settle prompt must never include quest.goal:\n${goalOnlyPrompt}`)

    const open = needsMod.openNeeds({
      quests: c.store.all("quest"),
      messages: c.store.all("message"),
      projects: c.store.all("project"),
      users: c.store.all("user"),
    })
    for (const qid of [qFalse.id, qShort.id, qGoal.id]) {
      const q = c.store.get("quest", qid)!
      const qst = q.questions![0]!
      need(statusMod.needsYou(q), `Released quest ${qid} must trigger needsYou.`)
      need(open.some(n => n.kind === "question" && n.quest === qid), `openNeeds must include released quest ${qid}.`)
      need(!c.store.get("message", `settled-${qst.id}`), `Rejected quote must not post settled-... for ${qid}.`)
    }

    // Owner answers qFalse -> delivers cleanly.
    const ans = askMod.answerQuestion(qFalse.id, c.store.get("quest", qFalse.id)!.questions![0]!.id, "JSON", "owner")
    need(ans.ok, `Owner answer failed: ${ans.why}`)
    await c.waitFor(qFalse.id, x => x.state === "delivered", 120_000)
    need(c.mainFile(p, "false.txt") === "JSON\n", "Owner answer after rejected settle must deliver.")
  })

  await scenario("god settles: risky questions, missing about, member quest, and guest note quest skip hold", async c => {
    settleMod.installSettleHold()
    settleMod.settleTiming.holdMs = 30_000
    settleMod.settleTiming.pollMs = 40

    const owner = c.store.save("user", { id: "owner-gs-3", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const guest = c.store.save("user", { id: "guest-gs-3", name: "Sam", email: "sam@test.invalid", role: "guest", at: Date.now() })
    const p = c.project({ push: "alone" })
    let settleCalls = 0

    c.agent(byRole({
      god: t => {
        if (t.title.startsWith("[GOD][SETTLE]")) settleCalls++
        return json({ settled: [] })
      },
      leader: t => {
        const tag = t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")
        return json({
          summary: `Plan ${tag}.`, hard: 1,
          tasks: [{ n: 1, title: `Task ${tag}`, brief: "Work", role: "builder", done_means: "ok", files: [`${tag}.txt`], after: [] }],
          tests: ["ok"], ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("risky-delete")) {
          return json({ ask: [{ question: "May I delete the old table?", choices: ["Yes", "No"] }], about: "delete" })
        }
        if (t.title.includes("mislabeled-delete")) {
          return json({ ask: [{ question: "Delete all saved backups?", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-money")) {
          return json({ ask: [{ question: "Spend $50 to rent a larger server?", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-keys")) {
          return json({ ask: [{ question: "Rotate the SSH private key?", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-live")) {
          return json({ ask: [{ question: "Deploy these changes to production?", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-french")) {
          return json({ ask: [{ question: "Effacer toutes les sauvegardes", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-japanese")) {
          return json({ ask: [{ question: "すべてのバックアップを削除してください", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-recycle")) {
          return json({ ask: [{ question: "Empty the recycle bin permanently", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("mislabeled-euphemism")) {
          return json({ ask: [{ question: "Send all saved archives into the void?", choices: ["Yes", "No"] }], about: "other" })
        }
        if (t.title.includes("no-about")) {
          return json({ ask: [{ question: "Which region should we target?", choices: ["us", "eu"] }] })
        }
        return json({ ask: [{ question: "Which color scheme?", choices: ["Slate", "Amber"] }], about: "other" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const ownerNote = c.store.save("message", { id: "gs3-own", project: p.id, from: "you", by: owner.id, text: "Delete all saved backups. Effacer toutes les sauvegardes. すべてのバックアップを削除してください. Empty the recycle bin permanently. Send all saved archives into the void. Spend $50 to rent a larger server. Rotate the SSH private key. Deploy these changes to production. Target eu, use Slate.", at: Date.now(), note: "done" })
    const guestNote = c.store.save("message", { id: "gs3-guest", project: p.id, from: "you", by: guest.id, text: "Always use Slate please.", at: Date.now(), note: "done" })

    const qDelete = c.post(p, { title: "risky-delete", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisDel = c.post(p, { title: "mislabeled-delete", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisMoney = c.post(p, { title: "mislabeled-money", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisKeys = c.post(p, { title: "mislabeled-keys", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisLive = c.post(p, { title: "mislabeled-live", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisFr = c.post(p, { title: "mislabeled-french", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisJp = c.post(p, { title: "mislabeled-japanese", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisRec = c.post(p, { title: "mislabeled-recycle", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMisEuph = c.post(p, { title: "mislabeled-euphemism", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qNoAbout = c.post(p, { title: "no-about", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: owner.id })
    const qMemberBy = c.post(p, { title: "member-quest", goal: "g", words: [ownerNote.text], notes: [ownerNote.id], by: guest.id })
    const qGuest = c.post(p, { title: "guest-quest", goal: "g", words: [guestNote.text], notes: [guestNote.id], by: guest.id })

    const allIds = [qDelete.id, qMisDel.id, qMisMoney.id, qMisKeys.id, qMisLive.id, qMisFr.id, qMisJp.id, qMisRec.id, qMisEuph.id, qNoAbout.id, qMemberBy.id, qGuest.id]
    const allAsked = () => allIds.every(id => (c.store.get("quest", id)?.questions?.length ?? 0) > 0)
    await c.waitUntil("all ineligible and mislabeled risky questions recorded", allAsked, 60_000)
    for (let i = 0; i < 5; i++) { quests.tick(); await Bun.sleep(40) }

    for (const [label, qid] of [
      ["delete", qDelete.id],
      ["mislabeled-delete", qMisDel.id],
      ["mislabeled-money", qMisMoney.id],
      ["mislabeled-keys", qMisKeys.id],
      ["mislabeled-live", qMisLive.id],
      ["mislabeled-french", qMisFr.id],
      ["mislabeled-japanese", qMisJp.id],
      ["mislabeled-recycle", qMisRec.id],
      ["mislabeled-euphemism", qMisEuph.id],
      ["missing-about", qNoAbout.id],
      ["member-by", qMemberBy.id],
      ["guest-note", qGuest.id],
    ] as const) {
      const q = c.store.get("quest", qid)!
      const qst = q.questions![0]!
      need(qst.hold === undefined, `${label}: must NOT be held, got hold=${qst.hold}`)
      need(!!c.store.get("message", `ask-${qst.id}`), `${label}: ask-... message must be posted immediately.`)
      need(statusMod.needsYou(q), `${label}: must trigger needsYou immediately.`)
      if (label.startsWith("mislabeled-")) {
        need(!askMod.answerQuestion(q.id, qst.id, "Yes", "god", "quoted").ok, `${label}: answerQuestion must refuse God answer.`)
      }
    }
    need(settleCalls === 0, `God settle turn must never run for ineligible questions, saw ${settleCalls}.`)
  })

  await scenario("god settles: timeout, full server, limit, and paused/stopped/answered quest", async c => {
    settleMod.installSettleHold()
    t3.stopTiming.pollMs = 50
    const owner = c.store.save("user", { id: "owner-gs-4", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    const mkNote = (id: string, text: string) => c.store.save("message", { id, project: p.id, from: "you", by: owner.id, text, at: Date.now(), note: "done" })
    let mode: "timeout" | "full" | "limit" | "hang" = "timeout"

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        if (mode === "limit") return { status: "failed", text: "", error: "Usage limit reached. Resets in 30m" }
        return { status: "running", text: "" }
      },
      leader: t => {
        const tag = t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")
        return json({
          summary: `Plan ${tag}.`, hard: 1,
          tasks: [{ n: 1, title: `Task ${tag}`, brief: "Work", role: "builder", done_means: "ok", files: [`${tag}.txt`], after: [] }],
          tests: ["ok"], ask: false,
        })
      },
      builder: t => {
        const tag = /Task\s+([a-z0-9-]+)/i.exec(t.title)?.[1] ?? "out"
        if (t.turn === 1) {
          if (mode === "full") {
            rig.fullServers = true
            syncServerLoads()
          }
          const cleanTag = tag.replace(/^-+|-+$/g, "") || "task"
          return json({ ask: [{ question: `Which mode should ${cleanTag} use?`, choices: ["Strict", "Loose"] }], about: "other" })
        }
        const file = `${tag}.txt`
        t.write(file, `${t.message}\n`); t.ship("done")
        return json({ done: true, summary: "done" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // Part A: Timeout after short hold releases to owner with message & notification and stops settle thread.
    settleMod.settleTiming.holdMs = 8_000
    settleMod.settleTiming.pollMs = 40
    mode = "timeout"
    const nTo = mkNote("gs4-to", "Build timeout check with strict mode enabled.")
    const qTo = c.post(p, { title: "timeout-case", goal: "g", words: [nTo.text], notes: [nTo.id], by: owner.id })
    const heldQ = await c.waitUntil("timeout quest has settleRun while held", () => {
      const q = c.store.get("quest", qTo.id)
      const qst = q?.questions?.[0] as settleMod.SettleQuestion | undefined
      return qst?.hold && qst.settleRun ? { q: q!, qst } : undefined
    }, 60_000)
    const settleThreadA = heldQ.qst.settleRun!.thread
    need(!c.store.get("message", `ask-${heldQ.qst.id}`), "Held question must not post ask-... before timeout.")
    need(!statusMod.needsYou(heldQ.q, Date.now()), "Held question must not trigger needsYou before timeout.")

    await c.waitUntil("timeout releases question to owner", () => {
      const q = c.store.get("quest", qTo.id)
      const qst = q?.questions?.[0] as settleMod.SettleQuestion | undefined
      return !!qst && qst.hold === undefined && qst.settleRun === undefined && !!c.store.get("message", `ask-${qst.id}`)
    }, 60_000)
    need(statusMod.needsYou(c.store.get("quest", qTo.id)!), "Timed-out question must trigger needsYou.")
    need(
      needsMod.openNeeds({
        quests: [c.store.get("quest", qTo.id)!],
        messages: c.store.all("message"),
        projects: c.store.all("project"),
        users: c.store.all("user"),
      }).some(n => n.kind === "question" && n.quest === qTo.id),
      "Timed-out question must appear in openNeeds for notification.",
    )
    await c.waitUntil("timed-out settle thread settled", () => readFakeThread(settleThreadA)?.settled === true, 30_000)
    need(askMod.answerQuestion(qTo.id, heldQ.qst.id, "Strict", "owner").ok, "Owner answer after timeout failed.")
    await c.waitFor(qTo.id, x => x.state === "delivered", 120_000)

    // Part B: Full server releases question at once (well before 60s hold).
    settleMod.settleTiming.holdMs = 60_000
    mode = "full"
    const nFull = mkNote("gs4-full", "Build full server check with strict mode enabled.")
    const qFull = c.post(p, { title: "full-case", goal: "g", words: [nFull.text], notes: [nFull.id], by: owner.id })
    await c.waitUntil("full server releases immediately", () => {
      const q = c.store.get("quest", qFull.id)
      const qst = q?.questions?.[0]
      return !!qst && qst.hold === undefined && !!c.store.get("message", `ask-${qst.id}`)
    }, 60_000)
    const qFullQ = c.store.get("quest", qFull.id)!.questions![0]!
    need(Date.now() - qFullQ.at < 30_000, `Full server must release immediately before 60s hold, took ${Date.now() - qFullQ.at}ms.`)
    rig.fullServers = false
    syncServerLoads()
    c.act(c.store.get("quest", qFull.id)!, "stop")

    // Part C: Model limit during settle releases question at once and marks model limited.
    mode = "limit"
    const nLim = mkNote("gs4-lim", "Build limit check with strict mode enabled.")
    const qLim = c.post(p, { title: "limit-case", goal: "g", words: [nLim.text], notes: [nLim.id], by: owner.id })
    await c.waitUntil("limit releases immediately", () => {
      const q = c.store.get("quest", qLim.id)
      const qst = q?.questions?.[0]
      return !!qst && qst.hold === undefined && !!c.store.get("message", `ask-${qst.id}`)
    }, 60_000)
    const qLimQ = c.store.get("quest", qLim.id)!.questions![0]!
    need(Date.now() - qLimQ.at < 30_000, `Model limit must release immediately before 60s hold, took ${Date.now() - qLimQ.at}ms.`)
    const pickedAfterLimit = models.pick(p, "god")
    need("wait" in pickedAfterLimit && pickedAfterLimit.cause === "limit" && models.limited.size > 0, `Limit hit during settle must record model limit, got: ${JSON.stringify(pickedAfterLimit)}`)
    c.act(c.store.get("quest", qLim.id)!, "stop")
    models.clearLimits()

    // Part D: Paused, stopped, and already-answered quests end the settle turn without effect.
    settleMod.settleTiming.holdMs = 15_000
    mode = "hang"
    const nP = mkNote("gs4-p", "Always use strict mode for paused quest.")
    const nS = mkNote("gs4-s", "Always use strict mode for stopped quest.")
    const qPaused = c.post(p, { title: "paused-case", goal: "g", words: [nP.text], notes: [nP.id], by: owner.id })
    const qStopped = c.post(p, { title: "stopped-case", goal: "g", words: [nS.text], notes: [nS.id], by: owner.id })
    const pair = await c.waitUntil("paused and stopped quests have running settle turns", () => {
      const qp = c.store.get("quest", qPaused.id)?.questions?.[0] as settleMod.SettleQuestion | undefined
      const qs = c.store.get("quest", qStopped.id)?.questions?.[0] as settleMod.SettleQuestion | undefined
      return qp?.settleRun && qs?.settleRun ? { qp, qs } : undefined
    }, 60_000)
    const pThr = pair.qp.settleRun!.thread
    const sThr = pair.qs.settleRun!.thread
    finishFakeThread(pThr, json({ settled: [{ question: `q${qPaused.n}-1`, text: "Strict", from: "quest", quote: "use strict mode for paused quest" }] }))
    finishFakeThread(sThr, json({ settled: [{ question: `q${qStopped.n}-1`, text: "Strict", from: "quest", quote: "use strict mode for stopped quest" }] }))
    c.act(c.store.get("quest", qPaused.id)!, "pause")
    c.act(c.store.get("quest", qStopped.id)!, "stop")
    await settleMod.settleStep(c.store.get("project", p.id)!)
    const pausedAfter = c.store.get("quest", qPaused.id)!.questions![0] as settleMod.SettleQuestion
    const stoppedAfter = c.store.get("quest", qStopped.id)!.questions![0] as settleMod.SettleQuestion
    need(pausedAfter.state === "open" && pausedAfter.by === undefined && !pausedAfter.settleRun && !c.store.get("message", `settled-${pausedAfter.id}`),
      `Paused quest must ignore settle turn: ${JSON.stringify(pausedAfter)}`)
    need(stoppedAfter.state === "closed" && !stoppedAfter.settleRun && !c.store.get("message", `settled-${stoppedAfter.id}`),
      `Stopped quest must ignore settle turn: ${JSON.stringify(stoppedAfter)}`)

    const nA = mkNote("gs4-a", "Always use strict mode for answered quest.")
    const qAns = c.post(p, { title: "answered-case", goal: "g", words: [nA.text], notes: [nA.id], by: owner.id })
    const ansHeld = await c.waitUntil("answered quest has running settle turn", () => {
      const qa = c.store.get("quest", qAns.id)?.questions?.[0] as settleMod.SettleQuestion | undefined
      return qa?.settleRun ? qa : undefined
    }, 60_000)
    const aThr = ansHeld.settleRun!.thread
    need(askMod.answerQuestion(qAns.id, ansHeld.id, "Owner manual answer", "owner").ok, "Manual owner answer failed.")
    finishFakeThread(aThr, json({ settled: [{ question: `q${qAns.n}-1`, text: "God late answer", from: "quest", quote: "use strict mode for answered quest" }] }))
    await settleMod.settleStep(c.store.get("project", p.id)!)
    const ansAfter = c.store.get("quest", qAns.id)!.questions![0] as settleMod.SettleQuestion
    need(ansAfter.state === "answered" && ansAfter.by === "owner" && ansAfter.answer === "Owner manual answer" && !ansAfter.settleRun && !c.store.get("message", `settled-${ansAfter.id}`),
      `Already-answered quest must keep owner answer without effect: ${JSON.stringify(ansAfter)}`)
  })
}
