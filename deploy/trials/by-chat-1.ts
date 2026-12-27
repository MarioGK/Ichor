/** Answering and deciding by writing to the God. */
import * as store from "../../src/store.ts"
import * as god from "../../src/god.ts"
import * as prompts from "../../src/prompts.ts"
import * as sharedMod from "../../src/shared.ts"
import { ownerWish } from "../owner-fixture.ts"
import type { Quest } from "../../src/types.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json, byRole, passCheck } = t
  const { defaultModels, readFakeThread } = t.rig

  await scenario("by chat: free words in another language, two open questions (clear and unclear), wish with answer, and double answer", async c => {
    const owner = c.store.save("user", { id: "owner-bc-1", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    const godPrompts: string[] = []
    let b1Thread = "", b1Answer = ""
    let b2Answer = "", b3Answer = ""

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        godPrompts.push(t.message)
        const openPart = t.message.split("Open notes (handle every one):").at(-1) ?? t.message
        const tag = /\[([0-9a-f]{6})\]/i.exec(openPart)?.[1] ?? ""
        if (openPart.includes("ponto e vírgula")) {
          const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? ""
          return json({
            reply: "Enviei sua resposta.", asks: false,
            notes: [{ id: tag, became: "steer", quest: Number(qTag.slice(1).split("-")[0]) }],
            answer: [{ question: qTag, note: tag }],
            quests: [],
          })
        }
        if (openPart.includes("Yes, include them")) {
          return json({
            reply: "Which quest do you mean — quest 2 or quest 3?", asks: true,
            notes: [{ id: tag, became: "answer" }],
            quests: [],
          })
        }
        if (openPart.includes("For quest 2, keep drafts. Also add a dark badge.")) {
          const q2Tag = /\[(q2-\d+)\]/.exec(t.message)?.[1] ?? ""
          return json({
            reply: "Answered quest 2 and posted a new quest for the dark badge.", asks: false,
            notes: [{ id: tag, became: "quest" }],
            answer: [{ question: q2Tag, note: tag }],
            quests: [{ title: "Dark badge", goal: "Add a dark badge", notes: [tag] }],
          })
        }
        if (openPart.includes("For quest 3, drop drafts.")) {
          const q3Tag = /\[(q3-\d+)\]/.exec(t.message)?.[1] ?? ""
          return json({
            reply: "Answered quest 3.", asks: false,
            notes: [{ id: tag, became: "steer", quest: 3 }],
            answer: [{ question: q3Tag, note: tag }],
            quests: [],
          })
        }
        if (openPart.includes("Actually use comma for quest 1")) {
          return json({
            reply: "Sent comma to quest 1.", asks: false,
            notes: [{ id: tag, became: "steer", quest: 1 }],
            answer: [{ question: "q1-1", note: tag }],
            quests: [],
          })
        }
        return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
      },
      leader: t => {
        if (t.title.includes("Dark badge")) {
          return json({ summary: "Dark badge.", hard: 1, tasks: [{ n: 1, title: "Badge", brief: "Write badge.txt", role: "builder", done_means: "badge.txt", files: ["badge.txt"], after: [] }], tests: ["badge.txt"], ask: false })
        }
        const file = t.title.includes("CSV") ? "csv.txt" : t.title.includes("Digest") ? "digest.txt" : "audit.txt"
        return json({
          summary: `Build ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Badge")) {
          t.write("badge.txt", "badge\n"); t.ship("Badge")
          return json({ done: true, summary: "Wrote badge.txt" })
        }
        if (t.title.includes("csv.txt")) {
          if (t.turn === 1) {
            b1Thread = t.thread
            return json({ ask: [{ question: "Which delimiter should the CSV export use?", choices: ["Comma", "Semicolon"] }], about: "other" })
          }
          b1Answer = t.message
          t.write("csv.txt", `${t.message}\n`); t.ship("CSV")
          return json({ done: true, summary: "Wrote csv.txt" })
        }
        if (t.title.includes("digest.txt")) {
          if (t.turn === 1) return json({ ask: [{ question: "Include draft invoices in digest?", choices: ["Yes", "No"] }], about: "other" })
          b2Answer = t.message
          t.write("digest.txt", `${t.message}\n`); t.ship("Digest")
          return json({ done: true, summary: "Wrote digest.txt" })
        }
        if (t.turn === 1) return json({ ask: [{ question: "Include draft rows in audit?", choices: ["Yes", "No"] }], about: "other" })
        b3Answer = t.message
        t.write("audit.txt", `${t.message}\n`); t.ship("Audit")
        return json({ done: true, summary: "Wrote audit.txt" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // 1. Free words in Portuguese to an English question -> exact words go to same thread; note closes as steer with quest.
    const q1 = c.post(p, { title: "CSV export", goal: "csv.txt exists" })
    await c.waitFor(q1.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
    const ptNote = ownerWish(p, { text: "Pode usar ponto e vírgula, por favor.", by: owner.id })
    await c.waitFor(q1.id, x => x.state === "delivered", 120_000)
    need(godPrompts[0]!.includes(prompts.DECIDE) && godPrompts[0]!.includes("[q1-1]"), `God prompt missing DECIDE or [q1-1]:\n${godPrompts[0]}`)
    need(b1Answer === "Pode usar ponto e vírgula, por favor.", `Builder must get exact owner words, got: ${JSON.stringify(b1Answer)}`)
    need(readFakeThread(b1Thread)?.runCount === 2, "Answer must continue in the same thread.")
    const ptDone = c.store.get("message", ptNote.id)!
    need(ptDone.note === "done" && ptDone.became?.kind === "steer" && ptDone.became?.quest === q1.id,
      `Note must close as steer with quest 1: ${JSON.stringify(ptDone)}`)

    // Double / late answer to q1-1 -> changes nothing, suppresses false reply, says already answered.
    const lateNote = ownerWish(c.store.get("project", p.id)!, { text: "Actually use comma for quest 1.", by: owner.id })
    await c.waitUntil("late answer processed", () => c.store.get("message", lateNote.id)?.note === "done", 60_000)
    const lateMsgs = c.store.all("message").filter(m => m.project === p.id && m.id.includes(lateNote.id))
    need(lateMsgs.some(m => m.id.startsWith("decide-") && /already answered|already delivered/i.test(m.text)),
      `Late answer must emit one plain refusal line: ${JSON.stringify(lateMsgs)}`)
    need(!lateMsgs.some(m => m.text.includes("Sent comma")), `False claim reply must be suppressed: ${JSON.stringify(lateMsgs)}`)

    // 2. Two open questions: unclear answer asks and sends nothing; clear answer + new wish answers only q2 and creates a quest; then q3 answered.
    const q2 = c.post(p, { title: "Digest export", goal: "digest.txt exists" })
    const q3 = c.post(p, { title: "Audit export", goal: "audit.txt exists" })
    await c.waitUntil("both q2 and q3 open", () =>
      (c.store.get("quest", q2.id)?.questions ?? []).some(k => k.state === "open")
      && (c.store.get("quest", q3.id)?.questions ?? []).some(k => k.state === "open"), 60_000)

    const unclear = ownerWish(c.store.get("project", p.id)!, { text: "Yes, include them.", by: owner.id })
    await c.waitUntil("unclear answer processed", () => c.store.get("message", unclear.id)?.note === "done", 60_000)
    need(c.store.get("quest", q2.id)!.questions![0]!.state === "open" && c.store.get("quest", q3.id)!.questions![0]!.state === "open",
      "Unclear answer must leave both questions open.")
    const unclearReply = c.store.all("message").find(m => m.id.startsWith(`reply-${unclear.id}-`))
    need(unclearReply?.asks === true, `Unclear answer must ask which one: ${JSON.stringify(unclearReply)}`)

    const clearAndWish = ownerWish(c.store.get("project", p.id)!, { text: "For quest 2, keep drafts. Also add a dark badge.", by: owner.id })
    await c.waitFor(q2.id, x => x.state === "delivered", 120_000)
    need(b2Answer === "For quest 2, keep drafts. Also add a dark badge.", `q2 must get exact note words: ${JSON.stringify(b2Answer)}`)
    need(c.store.get("quest", q3.id)!.questions![0]!.state === "open", "q3 must stay open while only q2 was answered.")
    const qBadge = c.store.all("quest").find(q => q.project === p.id && q.title === "Dark badge")
    need(!!qBadge, "One note answering a question and holding a wish must also create the new quest.")
    await c.waitFor(qBadge.id, x => x.state === "delivered", 120_000)

    const clearQ3 = ownerWish(c.store.get("project", p.id)!, { text: "For quest 3, drop drafts.", by: owner.id })
    await c.waitFor(q3.id, x => x.state === "delivered", 120_000)
    need(b3Answer === "For quest 3, drop drafts.", `q3 must get exact note words: ${JSON.stringify(b3Answer)}`)
    need(c.store.get("message", clearQ3.id)?.became?.kind === "steer", "q3 answer note must close as steer.")
  })

  await scenario("by chat: shared-workspace question answered by member (refused) and by owner, with workspace isolation", async c => {
    const owner = c.store.save("user", { id: "owner-bc-r", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const guest = c.store.save("user", { id: "guest-bc-r", name: "Sam", email: "sam@test.invalid", role: "guest", at: Date.now() })
    const pPriv = c.project({ name: "PrivateOnly", push: "alone" })
    const p = c.project({ name: "SharedHall", push: "alone" })
    c.store.savePeople(p.id, [guest.id], [])

    const sharedTurns: string[] = []
    let sharedBuilderAnswer = ""

    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        sharedTurns.push(t.message)
        const openPart = t.message.split("Open notes (handle every one):").at(-1) ?? t.message
        const tag = /\[([0-9a-f]{6})\]/i.exec(openPart)?.[1] ?? ""
        const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? "q1-1"
        // Even on the member turn, intentionally try to answer the question so code MUST block it.
        if (openPart.includes("Guest tries Blue")) {
          return json({
            reply: "Sent Blue.", asks: false,
            notes: [{ id: tag, became: "steer", quest: 1 }],
            answer: [{ question: qTag, note: tag }],
            quests: [],
          })
        }
        return json({
          reply: "Sent Green.", asks: false,
          notes: [{ id: tag, became: "steer", quest: 1 }],
          answer: [{ question: qTag, note: tag }],
          quests: [],
        })
      },
      leader: t => {
        const priv = t.title.includes("Private")
        return json({
          summary: priv ? "Plan Private quest." : "Plan Room quest.", hard: 1,
          tasks: [{ n: 1, title: priv ? "Build Private" : "Build Room", brief: "Write file", role: "builder", done_means: "ok", files: [priv ? "priv.txt" : "room.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Private")) {
          if (t.turn === 1) return json({ ask: [{ question: "PRIVATE_ONLY_QUESTION?", choices: ["P1", "P2"] }], about: "other" })
          t.write("priv.txt", "ok\n"); t.ship("priv")
          return json({ done: true, summary: "priv" })
        }
        if (t.turn === 1) return json({ ask: [{ question: "Which room color?", choices: ["Blue", "Green"] }], about: "other" })
        sharedBuilderAnswer = t.message
        t.write("room.txt", `${t.message}\n`); t.ship("room")
        return json({ done: true, summary: "room" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qPriv = c.post(pPriv, { title: "Private quest", goal: "priv.txt" })
    const qShared = c.post(p, { title: "Shared quest", goal: "room.txt" })
    await c.waitUntil("both questions open", () =>
      (c.store.get("quest", qPriv.id)?.questions ?? []).some(k => k.state === "open")
      && (c.store.get("quest", qShared.id)?.questions ?? []).some(k => k.state === "open"), 60_000)

    // Queue member note and owner note at the same time in the same workspace -> split lanes must give them SEPARATE turns!
    const guestNote = god.wish(p, { text: "Guest tries Blue", by: guest.id })
    const ownerNote = ownerWish(p, { text: "Owner picks Green", by: owner.id })

    await c.waitFor(qShared.id, x => x.state === "delivered", 120_000)
    await c.waitUntil("both notes done", () =>
      c.store.get("message", guestNote.id)?.note === "done"
      && c.store.get("message", ownerNote.id)?.note === "done", 60_000)

    need(sharedTurns.length === 2, `Owner and member notes in a shared workspace must get separate turns, saw ${sharedTurns.length}`)
    const openOf = (m: string) => m.split("Open notes (handle every one):").at(-1) ?? ""
    const guestTurn = sharedTurns.find(m => openOf(m).includes("Guest tries Blue"))!
    const ownerTurn = sharedTurns.find(m => openOf(m).includes("Owner picks Green"))!
    need(!!guestTurn && !!ownerTurn && !openOf(guestTurn).includes("Owner picks Green") && !openOf(ownerTurn).includes("Guest tries Blue"), "Member and owner notes must never share a turn.")
    need(!guestTurn.includes(prompts.DECIDE), `Member turn must not receive DECIDE:\n${guestTurn}`)
    need(ownerTurn.includes(prompts.DECIDE) && ownerTurn.includes("Which room color?"), `Owner turn must receive DECIDE + workspace question:\n${ownerTurn}`)
    need(!guestTurn.includes("PRIVATE_ONLY_QUESTION") && !ownerTurn.includes("PRIVATE_ONLY_QUESTION"), "Shared God must see only questions of its own workspace.")
    need(sharedBuilderAnswer === "Owner picks Green", `Only owner's exact words must reach the agent, got: ${JSON.stringify(sharedBuilderAnswer)}`)

    const guestDecide = c.store.all("message").filter(m => m.project === p.id && m.id.startsWith(`decide-${guestNote.id}-`))
    need(guestDecide.some(m => /only the owner/i.test(m.text)), `Member answer attempt must post owner-only line: ${JSON.stringify(guestDecide)}`)
    need(!c.store.all("message").some(m => m.project === p.id && m.text === "Sent Blue."), "Refused member reply must be suppressed.")
    need(c.store.get("quest", qPriv.id)!.questions![0]!.state === "open", "Private quest question must stay untouched.")
  })

  await scenario("by chat: every decision (go, change, push, again, anyway, stop), and refused from guest, other God and routine", async c => {
    const owner = c.store.save("user", { id: "owner-bc-d", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const guest = c.store.save("user", { id: "guest-bc-d", name: "Sam", email: "sam@test.invalid", role: "guest", at: Date.now() })
    const p = c.project({ push: "ask" })
    c.store.savePeople(p.id, [guest.id], [])
    const harbor = c.project({ name: "HarborDec", push: "alone" })
    const now = Date.now()

    const qGo = c.store.save("quest", { id: "qd-go", n: 10, project: p.id, title: "Plan go", goal: "g", state: "asking", round: 1, at: now, plan: { summary: "Plan A", tests: [], risks: [], assumed: [] } })
    const qChange = c.store.save("quest", { id: "qd-chg", n: 11, project: p.id, title: "Plan change", goal: "g", state: "asking", round: 1, at: now, plan: { summary: "Plan B", tests: [], risks: [], assumed: [] } })
    const qPush = c.store.save("quest", { id: "qd-push", n: 12, project: p.id, title: "Ready push", goal: "g", state: "push?", round: 1, at: now, built: "Ready" })
    const qAgain = c.store.save("quest", { id: "qd-again", n: 13, project: p.id, title: "Stuck one", goal: "g", state: "stuck", round: 1, at: now, why: "failed" })
    const qAnyway = c.store.save("quest", { id: "qd-any", n: 14, project: p.id, title: "Behind one", goal: "g", state: "working", behind: [10], round: 1, at: now })
    const qNotBehind = c.store.save("quest", { id: "qd-nobehind", n: 15, project: p.id, title: "Free one", goal: "g", state: "working", round: 1, at: now })
    const qStop = c.store.save("quest", { id: "qd-stop", n: 16, project: p.id, title: "Stop one", goal: "g", state: "working", round: 1, at: now })
    const qDone = c.store.save("quest", { id: "qd-done", n: 17, project: p.id, title: "Already done", goal: "g", state: "delivered", round: 1, at: now })
    const qPause = c.store.save("quest", { id: "qd-pause", n: 18, project: p.id, by: guest.id, title: "Pause one", goal: "g", state: "working", round: 1, at: now })

    const fakeRun = { server: "alpha", thread: "thr-dec", link: "", model: defaultModels.god, started: now }

    // 1. Non-owners (member, another God, routine) attempting EVERY decision -> NOTHING happens and one line says only the owner decides.
    const actors: { label: string; make: (text: string) => import("../../src/types.ts").Message }[] = [
      { label: "guest", make: text => god.wish(p, { text, by: guest.id }) },
      { label: "other-god", make: text => god.wish(p, { text, by: harbor.id }) },
      { label: "routine", make: text => god.wish(p, { text, by: owner.id, habit: "hab-dec" }) },
    ]
    const allDecisions: [number, string][] = [
      [qGo.n, "go"], [qChange.n, "change"], [qPush.n, "push"],
      [qAgain.n, "again"], [qAnyway.n, "anyway"], [qStop.n, "stop"],
    ]
    let seqRun = 1
    for (const actor of actors) {
      for (const [qn, action] of allDecisions) {
        const m = actor.make(`${actor.label} tries ${action} on ${qn}`)
        const tag = m.id.slice(-6)
        god.apply(p, [m], {
          reply: `Did ${action} on quest ${qn}.`,
          asks: false,
          notes: [{ id: tag, became: "steer", quest: qn }],
          steer: [{ quest: qn, do: action, text: "God summary" }],
        }, { ...fakeRun, started: now + seqRun++ })
        const notices = c.store.all("message").filter(x => x.project === p.id && x.id.startsWith(`decide-${m.id}-`))
        need(notices.some(x => /only the owner/i.test(x.text)), `${actor.label}/${action}: expected owner-only notice, got ${JSON.stringify(notices)}`)
        need(!c.store.all("message").some(x => x.id.startsWith(`reply-${m.id}-`) && x.text.includes(`Did ${action}`)),
          `${actor.label}/${action}: false claim reply must be suppressed`)
      }
    }
    need(c.store.get("quest", qGo.id)!.state === "asking", "Non-owner go must do nothing.")
    need(c.store.get("quest", qChange.id)!.state === "asking" && !(c.store.get("quest", qChange.id)!.words?.length), "Non-owner change must do nothing.")
    need(c.store.get("quest", qPush.id)!.state === "push?", "Non-owner push must do nothing.")
    need(c.store.get("quest", qAgain.id)!.state === "stuck", "Non-owner again must do nothing.")
    need(!c.store.get("quest", qAnyway.id)!.anyway, "Non-owner anyway must do nothing.")
    need(c.store.get("quest", qStop.id)!.state === "working", "Non-owner stop must do nothing.")

    // Pause, resume and add still stay as they are (member pause/resume on their own quest stays allowed).
    const gPause = god.wish(p, { text: "Pause quest 18", by: guest.id })
    god.apply(p, [gPause], {
      reply: "Paused.", asks: false, notes: [{ id: gPause.id.slice(-6), became: "steer", quest: qPause.n }],
      steer: [{ quest: qPause.n, do: "pause" }],
    }, { ...fakeRun, started: now + seqRun++ })
    need(c.store.get("quest", qPause.id)!.state === "paused", "pause must stay as before.")
    const gResume = god.wish(p, { text: "Resume quest 18", by: guest.id })
    god.apply(p, [gResume], {
      reply: "Resumed.", asks: false, notes: [{ id: gResume.id.slice(-6), became: "steer", quest: qPause.n }],
      steer: [{ quest: qPause.n, do: "resume" }],
    }, { ...fakeRun, started: now + seqRun++ })
    need(c.store.get("quest", qPause.id)!.state === "working", "resume must stay as before.")

    // 2. Owner performs EVERY decision -> each works and note closes as steer with its quest.
    const runOwnerDecision = (q: Quest, action: string, text: string) => {
      const m = ownerWish(p, { text })
      god.apply(p, [m], {
        reply: `Done ${action}.`, asks: false,
        notes: [{ id: m.id.slice(-6), became: "steer", quest: q.n }],
        steer: [{ quest: q.n, do: action, text: "NEVER_USE_GOD_SUMMARY" }],
      }, { ...fakeRun, started: now + seqRun++ })
      return m
    }

    const mGo = runOwnerDecision(qGo, "go", "Go ahead with quest 10.")
    need(c.store.get("quest", qGo.id)!.state === "working" && c.store.get("message", mGo.id)?.became?.kind === "steer", "Owner go must start quest.")

    const mChange = runOwnerDecision(qChange, "change", "Change quest 11: Use SQLite without pausing writes.")
    const chgAfter = c.store.get("quest", qChange.id)!
    need(chgAfter.state === "planning" && chgAfter.words?.includes("Change quest 11: Use SQLite without pausing writes.") && !chgAfter.words?.includes("NEVER_USE_GOD_SUMMARY"),
      `Owner change must use exact note words and replan: ${JSON.stringify(chgAfter)}`)
    need(c.store.get("message", mChange.id)?.became?.kind === "steer", "change note must close as steer.")

    const mPush = runOwnerDecision(qPush, "push", "Ship quest 12 now.")
    need(c.store.get("quest", qPush.id)!.state === "pushing" && c.store.get("message", mPush.id)?.became?.kind === "steer", "Owner push must start pushing.")

    const mAgain = runOwnerDecision(qAgain, "again", "Try quest 13 again.")
    need(["posted", "planning", "working"].includes(c.store.get("quest", qAgain.id)!.state) && c.store.get("message", mAgain.id)?.became?.kind === "steer",
      `Owner again must reopen stuck quest: ${c.store.get("quest", qAgain.id)!.state}`)

    const mAnyway = runOwnerDecision(qAnyway, "anyway", "Start quest 14 anyway.")
    need(c.store.get("quest", qAnyway.id)!.anyway === true && c.store.get("message", mAnyway.id)?.became?.kind === "steer", "Owner anyway must set anyway=true.")

    const mStop = runOwnerDecision(qStop, "stop", "Stop quest 16.")
    need(c.store.get("quest", qStop.id)!.state === "stopped" && c.store.get("message", mStop.id)?.became?.kind === "steer", "Owner stop must stop quest.")

    // 3. Stale / unfitting decisions (anyway when NOT behind another quest; push on delivered quest) -> change nothing and say so.
    const mBadAnyway = runOwnerDecision(qNotBehind, "anyway", "Start quest 15 anyway.")
    need(!c.store.get("quest", qNotBehind.id)!.anyway, "anyway must not apply when quest does not stand behind another.")
    need(c.store.all("message").some(x => x.id.startsWith(`decide-${mBadAnyway.id}-`) && /not waiting behind/i.test(x.text)),
      "Unfitting anyway must post plain reason.")

    const mBadPush = runOwnerDecision(qDone, "push", "Push quest 17.")
    need(c.store.get("quest", qDone.id)!.state === "delivered", "Stale push must not change delivered quest.")
    need(c.store.all("message").some(x => x.id.startsWith(`decide-${mBadPush.id}-`) && /not waiting/i.test(x.text)),
      "Stale push must post plain reason.")
  })

  await scenario("by chat: wrong note, secret question with typed key, and try again for unread question", async c => {
    const owner = c.store.save("user", { id: "owner-bc-s", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })
    const now = Date.now()

    // 1. Wrong note named by model -> nothing happens to question or asking quest, owner-only notice posted.
    const qAsk = c.store.save("quest", {
      id: "qs-ask", n: 20, project: p.id, title: "Wrong note test", goal: "g", state: "asking", round: 1, at: now,
      plan: { summary: "Plan", tests: [], risks: [], assumed: [] },
      questions: [{
        id: "qs-ask-q1", n: 1, who: "leader", thread: "thr-w", server: "alpha", at: now,
        parts: [{ text: "Keep default?", choices: ["Yes", "No"] }], about: "other", kind: "asked", state: "open",
      }],
    })
    const mReal = ownerWish(p, { text: "Yes, go ahead", by: owner.id })
    god.apply(p, [mReal], {
      reply: "Done.", asks: false,
      notes: [{ id: mReal.id.slice(-6), became: "answer" }],
      answer: [{ question: "q20-1", note: "deadbe" }],
      steer: [{ quest: 20, do: "go", note: "deadbe" }],
    }, { server: "alpha", thread: "thr-gw", link: "", model: defaultModels.god, started: now })
    need(c.store.get("quest", qAsk.id)!.state === "asking" && c.store.get("quest", qAsk.id)!.questions![0]!.state === "open",
      "Wrong note id must change neither question nor quest.")
    need(c.store.all("message").some(x => x.id.startsWith(`decide-${mReal.id}-`) && /only the owner/i.test(x.text)),
      "Wrong note id must emit owner-only notice.")

    // Also steer without any named steer note in notes[] -> nothing happens.
    const mNoSteerNote = god.wish(p, { text: "Just asking how it is", by: owner.id })
    god.apply(p, [mNoSteerNote], {
      reply: "Going!", asks: false,
      notes: [{ id: mNoSteerNote.id.slice(-6), became: "answer" }],
      steer: [{ quest: 20, do: "go" }],
    }, { server: "alpha", thread: "thr-gw2", link: "", model: defaultModels.god, started: now + 1 })
    need(c.store.get("quest", qAsk.id)!.state === "asking", "Owner decision without named steer note must do nothing.")
    c.store.remove("quest", qAsk.id)

    // 2. Secret question: typed key stored as '(hidden)' in wish() AND shared.say(), refused on answer, fixed choice accepted and delivers.
    let secretAnswer = ""
    let firstUnreadThread = ""
    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        const openPart = t.message.split("Open notes (handle every one):").at(-1) ?? t.message
        const tag = /\[([0-9a-f]{6})\]/i.exec(openPart)?.[1] ?? ""
        const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? ""
        const wantsRetry = openPart.includes("もう一度試してください")
        return json({
          reply: "Sent.", asks: false,
          notes: [{ id: tag, became: "steer", quest: Number(qTag.slice(1).split("-")[0] || 0) }],
          answer: [{ question: qTag, note: tag, ...(wantsRetry && { again: true }) }],
          quests: [],
        })
      },
      leader: t => {
        const sec = t.title.includes("Secret")
        return json({
          summary: sec ? "Plan Secret quest." : "Plan Unread quest.", hard: 1,
          tasks: [{ n: 1, title: sec ? "Build Secret" : "Build Unread", brief: "Write file", role: "builder", done_means: "ok", files: [sec ? "sec.txt" : "unread.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Secret")) {
          if (t.turn === 1) return json({ ask: [{ question: "¿Cuál es la contraseña de Stripe?", choices: ["a", "b"] }], about: "other" })
          secretAnswer = t.message
          t.write("sec.txt", "ok\n"); t.ship("sec")
          return json({ done: true, summary: "sec" })
        }
        if (!firstUnreadThread || t.thread === firstUnreadThread) {
          firstUnreadThread = t.thread
          if (t.turn === 1) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["u-1"] }
          return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["u-2"] }
        }
        t.write("unread.txt", "retried\n"); t.ship("unread")
        return json({ done: true, summary: "retried" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const qSec = c.post(p, { title: "Secret quest", goal: "sec.txt" })
    await c.waitFor(qSec.id, x => (x.questions ?? []).some(k => k.state === "open" && !!k.secret), 60_000)

    // shared.say() also shields as "(hidden)" while a secret question is open.
    const fakeKey = ["sk", "live", "1234567890abcdef12345678"].join("_")
    const sharedSecretId = "770000000000000000000001"
    await sharedMod.say(
      { id: owner.id, owner: true, session: "s" },
      { id: sharedSecretId, project: p.id, text: `Here is ${fakeKey}`, media: [] },
    )
    need(c.store.get("message", sharedSecretId)?.text === "(hidden)",
      `shared.say() must store note as "(hidden)" while a secret question is open, got: ${JSON.stringify(c.store.get("message", sharedSecretId)?.text)}`)
    c.store.save("message", { ...c.store.get("message", sharedSecretId)!, note: "done" })

    const typedSecret = ownerWish(p, { text: "pretend-pass-27", by: owner.id })
    need(c.store.get("message", typedSecret.id)?.text === "(hidden)",
      `wish() must store note as "(hidden)" while a secret question is open, got: ${JSON.stringify(c.store.get("message", typedSecret.id)?.text)}`)
    await c.waitUntil("secret key note refused", () => c.store.get("message", typedSecret.id)?.note === "done", 60_000)
    need(c.store.get("quest", qSec.id)!.questions![0]!.state === "open", "Secret question must remain open after typed key.")
    need(c.store.all("message").some(x => x.id.startsWith(`decide-${typedSecret.id}-`) && /settings/i.test(x.text)),
      "Refused secret answer must say value belongs in Ichor's settings.")

    const fixedChoice = ownerWish(c.store.get("project", p.id)!, { text: "It is in the settings now", by: owner.id })
    await c.waitFor(qSec.id, x => x.state === "delivered", 120_000)
    need(secretAnswer === "It is in the settings now", `Fixed secret choice must reach agent: ${JSON.stringify(secretAnswer)}`)
    need(c.store.get("message", fixedChoice.id)?.became?.kind === "steer", "Fixed secret choice note must close as steer.")

    // 3. Unread question: non-retry and negative replies change nothing + say why; explicit retry in any language (Japanese) restarts and delivers.
    const qUnread = c.post(p, { title: "Unread quest", goal: "unread.txt" })
    await c.waitFor(qUnread.id, x => (x.questions ?? []).some(k => k.state === "open" && k.kind === "unread"), 60_000)

    const otherWords = ownerWish(c.store.get("project", p.id)!, { text: "Pick option A please", by: owner.id })
    await c.waitUntil("unread non-retry refused", () => c.store.get("message", otherWords.id)?.note === "done", 60_000)
    need(c.store.get("quest", qUnread.id)!.questions![0]!.state === "open", "Unread question must stay open for non-retry words.")
    need(c.store.all("message").some(x => x.id.startsWith(`decide-${otherWords.id}-`) && /try again/i.test(x.text)),
      "Unread refusal must say only Try again is possible.")

    const spanishNo = ownerWish(c.store.get("project", p.id)!, { text: "No lo intentes otra vez", by: owner.id })
    await c.waitUntil("unread Spanish refusal ignored", () => c.store.get("message", spanishNo.id)?.note === "done", 60_000)
    need(c.store.get("quest", qUnread.id)!.questions![0]!.state === "open", "Negative Spanish reply must never restart an unread question.")

    const retryNote = ownerWish(c.store.get("project", p.id)!, { text: "日本語でもう一度試してください", by: owner.id })
    await c.waitFor(qUnread.id, x => x.state === "delivered", 120_000)
    need(c.mainFile(p, "unread.txt") === "retried\n", "Japanese retry request must restart and deliver unread quest.")
    need(c.store.get("message", retryNote.id)?.became?.kind === "steer", "Unread retry note must close as steer.")
  })
}
