/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { prompts, stuckMod, stuckFixtures, scenario, passCheck } from "../trial-kit.ts"

await scenario("stuck god d: quest 4 ichor fault asks owner once without urgent quests and preserves legacy waits", async c => {
  stuckMod.stuckHelp.on = true
  const prevIchorRepo = process.env.ICHOR_REPO
  const ichorProj = c.project({ name: "Ichor", push: "alone" }, { "src/secret.ts": "export const v = 0\n" })
  const otherProj = c.project({ name: "Other", push: "alone" }, { "src/app.ts": "export const app = 0\n" })
  process.env.ICHOR_REPO = ichorProj.url

  try {
    const secret = "sk-live-AbCdEf1234567890GhIjKlMnOpQrStUvWx"
    let otherJudge = 0
    let selfJudge = 0
    let godCalls = 0
    let phase: "other" | "self" = "other"
    let lastStartMd = ""
    let lastWakePrompt = ""

    need(!prompts.FIX.includes('"ichor"') && prompts.FIX.includes("repair|smaller|model|wait|ask"),
      `FIX prompt must omit "ichor": ${prompts.FIX}`)

    const assertAskedWithoutUrgent = (
      qId: string,
      expectedDiag: string,
      misleadingClaim: string,
      questsBefore: number,
      label: string,
    ) => {
      need(c.store.all("quest").length === questsBefore, `${label}: must create zero new quests`)
      need(!c.store.all("quest").some(x => x.fault === qId || x.title.startsWith("Urgent:")),
        `${label}: must never post an urgent fault quest`)
      const asked = c.store.get("quest", qId)!
      need(asked.state === "stuck", `${label}: quest must stay stuck waiting for owner, got ${asked.state}`)
      need(asked.help?.state === "asked", `${label}: expected help.state="asked", got ${JSON.stringify(asked.help)}`)
      for (const field of ["after", "afterId", "forIchor", "until", "pending", "blocked", "then"] as const) {
        need(asked.help?.[field] === undefined, `${label}: help.${field} must be cleared, got ${JSON.stringify(asked.help)}`)
      }
      const question = asked.help?.question ?? ""
      need(question.length > 0 && question.length <= 160 && !question.includes("\n"),
        `${label}: question must be single-line and <=160 chars: ${JSON.stringify(question)}`)
      need(/no quest was opened/i.test(question), `${label}: question must state no quest was opened: ${question}`)
      need(!question.includes(secret), `${label}: question leaked secret`)
      need(!question.includes(misleadingClaim), `${label}: question echoed misleading claim: ${question}`)

      const wakeNotes = c.store.all("message").filter(m => m.wake?.quest === qId)
      need(wakeNotes.length === 1 && wakeNotes[0]!.note === "done" && wakeNotes[0]!.became?.kind === "answer",
        `${label}: expected one closed wake note, got ${JSON.stringify(wakeNotes)}`)

      const fixChat = c.store.get("message", stuckMod.fixChatId(qId, asked.help!.n))
      need(!!fixChat && fixChat.asks === true, `${label}: expected asking fix chat message, got ${JSON.stringify(fixChat)}`)
      need(fixChat.text.includes(expectedDiag), `${label}: fix chat missing diagnostic "${expectedDiag}": ${fixChat.text}`)
      need(!fixChat.text.includes(secret), `${label}: fix chat leaked secret`)
      need(!fixChat.text.includes(misleadingClaim), `${label}: fix chat echoed misleading claim: ${fixChat.text}`)

      const askMsgs = c.store.all("message").filter(m => m.quest === qId && m.asks)
      need(askMsgs.length === 1, `${label}: must ask the owner at most once, got ${askMsgs.length}`)
      return { asked, wakeNote: wakeNotes[0]! }
    }

    c.agent(byRole({
      leader: () => {
        if (phase === "self") {
          return json({
            summary: "Update src/secret.ts link handling.",
            hard: 2,
            tasks: [{ n: 1, title: "Update secret links", brief: stuckFixtures.Q4.cutBrief, role: "builder", done_means: "tests pass", files: ["src/secret.ts"], after: [] }],
            tests: ["tests pass"],
            ask: false,
          })
        }
        return json({
          summary: "Update app links.",
          hard: 1,
          tasks: [{ n: 1, title: "Update app", brief: `${stuckFixtures.Q4.cutBrief}\n${stuckFixtures.Q4.hiddenNote}`, role: "builder", done_means: "tests pass", files: ["src/app.ts"], after: [] }],
          tests: ["tests pass"],
          ask: false,
        })
      },
      builder: t => {
        if (phase === "self") {
          t.write("src/secret.ts", "export const v = 10\n")
          t.ship("Edit secret.ts in self quest")
          return json({ done: true, summary: "Edited src/secret.ts" })
        }
        t.write("src/app.ts", "export const app = 1\n")
        t.ship("Update app")
        return json({ done: true, summary: "Updated app" })
      },
      repair: t => {
        if (phase === "self") {
          t.write("src/secret.ts", `export const v = "self-${selfJudge}-${t.turn}-${Date.now()}"\n`)
          t.ship("Repair self quest")
          return json({ done: true, summary: "Repaired self quest" })
        }
        t.write("src/app.ts", `export const app = ${otherJudge + 2}\n`)
        t.ship("Repair other quest")
        return json({ done: true, summary: "Repaired app" })
      },
      check: passCheck,
      judge: () => {
        if (phase === "other") {
          otherJudge++
          return json({ passed: false, findings: [{ text: stuckFixtures.Q4.finding, stops: "must", was: otherJudge === 1 ? 0 : 1 }] })
        }
        selfJudge++
        return json({ passed: false, findings: [{ text: stuckFixtures.Q4.finding, stops: "must", was: selfJudge === 1 ? 0 : 1 }] })
      },
      god: t => {
        godCalls++
        lastWakePrompt = t.message
        const dir = /Files:\s+(\S+)/.exec(t.message)?.[1]
        need(!!dir && existsSync(`${dir}/00-start.md`), `Missing 00-start.md in wake prompt:\n${t.message}`)
        lastStartMd = readFileSync(`${dir}/00-start.md`, "utf8")
        return json({
          reply: "Ichor truncated the repairer brief and hid non-secret query links in src/secret.ts.\nOpened an urgent quest in Ichor and waiting for it to land.",
          fix: {
            do: "ichor",
            text: phase === "other"
              ? `Ichor cut the repairer brief mid-word (token ${secret}) in src/secret.ts.`
              : `Ichor MIXED pattern (token ${secret}) still destroys shared document links.`,
          },
        })
      },
    }))

    // Part 1: cross-workspace stuck quest asks owner once, never creates an urgent quest, rejects misleading claim.
    const qOther = c.post(otherProj, { title: "Quest 4 external", goal: "Preserve shared document links." })
    const countBeforeOther = c.store.all("quest").length
    await c.waitFor(qOther.id, x => x.state === "stuck" && x.help?.state === "asked")
    need(Number(godCalls) === 1, `cross-workspace: expected 1 God wake, got ${godCalls}`)
    need(lastWakePrompt.includes(prompts.FIX), "cross-workspace: wake prompt must include FIX")
    need(lastStartMd.includes('Automatic "ichor" quests are disabled.'),
      `cross-workspace: 00-start.md must state automatic ichor quests are disabled:\n${lastStartMd}`)
    need(!/Allowed decisions:.*\bichor\b/i.test(lastStartMd),
      `cross-workspace: 00-start.md must not offer ichor:\n${lastStartMd}`)

    const part1 = assertAskedWithoutUrgent(
      qOther.id,
      "Ichor cut the repairer brief mid-word",
      "Opened an urgent quest",
      countBeforeOther,
      "cross-workspace",
    )
    // Repeated ticks and replayed wake answers must remain idempotent and never ask twice or post new work.
    stuckMod.stuckTick(part1.asked)
    stuckMod.stuckTick(c.store.get("quest", qOther.id)!)
    const replay1 = stuckMod.applyWakeAnswer(otherProj, part1.wakeNote, {
      fix: { do: "ichor", text: "Retry claim should be ignored." },
      reply: "Opened an urgent quest in Ichor.",
    })
    need(replay1.ok, "cross-workspace: replayed applyWakeAnswer should be a safe no-op")
    need(Number(godCalls) === 1, `cross-workspace: repeated ticks must not wake God again, got ${godCalls}`)
    assertAskedWithoutUrgent(
      qOther.id,
      "Ichor cut the repairer brief mid-word",
      "Opened an urgent quest",
      countBeforeOther,
      "cross-workspace-replay",
    )
    c.act(c.store.get("quest", qOther.id)!, "stop")

    // Part 2: same-workspace stuck quest inside Ichor asks owner once, never creates an urgent quest, rejects misleading claim.
    phase = "self"
    lastStartMd = ""
    lastWakePrompt = ""
    const qSelf = c.post(ichorProj, { title: "Quest 4 inside Ichor", goal: "Fix link handling in src/secret.ts." })
    const countBeforeSelf = c.store.all("quest").length
    await c.waitFor(qSelf.id, x => x.state === "stuck" && x.help?.state === "asked")
    need(Number(godCalls) === 2, `same-workspace: expected 2 total God wakes, got ${godCalls}`)
    need(lastWakePrompt.includes(prompts.FIX), "same-workspace: wake prompt must include FIX")
    need(lastStartMd.includes('Automatic "ichor" quests are disabled.'),
      `same-workspace: 00-start.md must state automatic ichor quests are disabled:\n${lastStartMd}`)
    need(!/Allowed decisions:.*\bichor\b/i.test(lastStartMd),
      `same-workspace: 00-start.md must not offer ichor:\n${lastStartMd}`)

    const part2 = assertAskedWithoutUrgent(
      qSelf.id,
      "Ichor MIXED pattern",
      "Opened an urgent quest",
      countBeforeSelf,
      "same-workspace",
    )
    stuckMod.stuckTick(part2.asked)
    stuckMod.stuckTick(c.store.get("quest", qSelf.id)!)
    const replay2 = stuckMod.applyWakeAnswer(ichorProj, part2.wakeNote, {
      fix: { do: "ichor", text: "Retry self claim should be ignored." },
      reply: "Opened an urgent quest in Ichor.",
    })
    need(replay2.ok, "same-workspace: replayed applyWakeAnswer should be a safe no-op")
    need(Number(godCalls) === 2, `same-workspace: repeated ticks must not wake God again, got ${godCalls}`)
    assertAskedWithoutUrgent(
      qSelf.id,
      "Ichor MIXED pattern",
      "Opened an urgent quest",
      countBeforeSelf,
      "same-workspace-replay",
    )
    c.act(c.store.get("quest", qSelf.id)!, "stop")

    // Part 3: existing open fault quest or already-fault quest still never posts or attaches wait links.
    const qOther2 = c.store.save("quest", {
      id: c.store.newId(), n: 99, project: otherProj.id, title: "Dup fault", goal: "g", state: "stuck", round: 3, at: Date.now(),
      help: { state: "looking", n: 1, reasons: [], total: 0 },
    })
    const qLegacyOpen = c.store.save("quest", {
      id: c.store.newId(), n: 50, project: ichorProj.id, title: "Urgent: legacy open fault",
      goal: "Legacy fault", state: "asking", fault: qOther2.id, round: 1, at: Date.now() - 30_000,
    })
    const dupWake = c.store.save("message", {
      id: stuckMod.wakeNoteId(qOther2.id, 1), project: otherProj.id, from: "you", text: "w", at: Date.now(), note: "open", wake: { quest: qOther2.id, n: 1 },
    })
    const countBeforeDup = c.store.all("quest").length
    const dupRes = stuckMod.applyWakeAnswer(otherProj, dupWake, {
      fix: { do: "ichor", text: `Same fault as open quest (token ${secret}).` },
      reply: "Same fault.\nWaiting for existing urgent quest.",
    })
    need(dupRes.ok, "existing-fault: do:ichor should ask cleanly without retry")
    need(c.store.all("quest").length === countBeforeDup, "existing-fault: must not create any new quest")
    const dupAfter = c.store.get("quest", qOther2.id)!
    need(dupAfter.help?.state === "asked" && dupAfter.help.after === undefined && dupAfter.help.afterId === undefined && dupAfter.help.forIchor === undefined,
      `existing-fault: must ask without attaching wait link: ${JSON.stringify(dupAfter.help)}`)
    need(!!dupAfter.help?.question?.includes(`open quest ${qLegacyOpen.n}`),
      `existing-fault: question must name open quest ${qLegacyOpen.n}: ${dupAfter.help?.question}`)
    const dupChat = c.store.get("message", stuckMod.fixChatId(qOther2.id, 1))!
    need(dupChat.asks === true && dupChat.text.includes(`open quest ${qLegacyOpen.n}`) && dupChat.text.includes("Same fault as open quest") && !dupChat.text.includes(secret),
      `existing-fault: diagnostic missing or leaked secret: ${dupChat.text}`)
    need(!dupChat.text.includes("Waiting for existing urgent quest"),
      `existing-fault: must not echo misleading reply: ${dupChat.text}`)
    need(c.store.get("message", dupWake.id)?.note === "done", "existing-fault: wake note must close")
    c.act(dupAfter, "stop")

    const qAlreadyFault = c.store.save("quest", {
      id: c.store.newId(), n: 51, project: ichorProj.id, title: "Already fault quest",
      goal: "Fix fault", state: "stuck", fault: qOther.id, round: 2, at: Date.now() - 10_000,
      help: { state: "looking", n: 1, reasons: [], total: 0 },
    })
    const faultWake = c.store.save("message", {
      id: stuckMod.wakeNoteId(qAlreadyFault.id, 1), project: ichorProj.id, from: "you", text: "w", at: Date.now(), note: "open", wake: { quest: qAlreadyFault.id, n: 1 },
    })
    const countBeforeFault = c.store.all("quest").length
    const faultRes = stuckMod.applyWakeAnswer(ichorProj, faultWake, {
      fix: { do: "ichor", text: "" },
      reply: "Opened another urgent quest.",
    })
    need(faultRes.ok, "already-fault: do:ichor with empty text should ask cleanly")
    need(c.store.all("quest").length === countBeforeFault, "already-fault: must create zero new quests")
    const faultAfter = c.store.get("quest", qAlreadyFault.id)!
    need(faultAfter.help?.state === "asked", `already-fault: expected asked, got ${JSON.stringify(faultAfter.help)}`)
    const faultChat = c.store.get("message", stuckMod.fixChatId(qAlreadyFault.id, 1))!
    need(faultChat.asks === true && /already an Ichor fault quest/i.test(faultChat.text) && !faultChat.text.includes("Opened another urgent quest"),
      `already-fault: bad fix chat: ${faultChat.text}`)
    stuckMod.stuckTick(faultAfter)
    need(c.store.all("message").filter(m => m.quest === qAlreadyFault.id && m.asks).length === 1,
      "already-fault: repeated tick must not ask twice")
    c.act(faultAfter, "stop")

    // Part 4: legacy persisted forIchor waits survive restarts, resume on delivery, and ask once on stop/missing without reposting.
    const qWaitOpen = c.store.save("quest", {
      id: c.store.newId(), n: 100, project: otherProj.id, title: "Legacy wait open",
      goal: "Resume after delivered legacy fault", state: "stuck", round: 1, at: Date.now() - 40_000,
      help: { state: "waiting", n: 1, reasons: [], total: 1, after: qLegacyOpen.n, afterId: qLegacyOpen.id, forIchor: true },
    })
    const countBeforeLegacy = c.store.all("quest").length
    stuckMod.stuckTick(qWaitOpen)
    stuckMod.stuckTick(c.store.get("quest", qWaitOpen.id)!)
    const waitStill = c.store.get("quest", qWaitOpen.id)!
    need(waitStill.state === "stuck" && waitStill.help?.state === "waiting"
      && waitStill.help.after === qLegacyOpen.n && waitStill.help.afterId === qLegacyOpen.id && waitStill.help.forIchor === true,
      `legacy-open: wait link must survive repeated ticks/restarts: ${JSON.stringify(waitStill.help)}`)
    need(c.store.all("quest").length === countBeforeLegacy, "legacy-open: must not create any quest")
    need(c.store.all("message").filter(m => m.quest === qWaitOpen.id && m.asks).length === 0,
      "legacy-open: must not ask while legacy quest is still open")

    c.store.save("quest", { ...c.store.get("quest", qLegacyOpen.id)!, state: "delivered" })
    stuckMod.stuckTick(c.store.get("quest", qWaitOpen.id)!)
    const waitResumed = c.store.get("quest", qWaitOpen.id)!
    need(waitResumed.state !== "stuck" && !waitResumed.help?.forIchor,
      `legacy-delivered: must resume once legacy fault delivers: ${JSON.stringify({ state: waitResumed.state, help: waitResumed.help })}`)
    need(c.store.all("quest").length === countBeforeLegacy, "legacy-delivered: must not create any quest")
    c.act(waitResumed, "stop")

    const qWaitStopped = c.store.save("quest", {
      id: c.store.newId(), n: 101, project: otherProj.id, title: "Legacy wait stopped",
      goal: "Ask once when stopped", state: "stuck", round: 1, at: Date.now() - 40_000,
    })
    const qLegacyStopped = c.store.save("quest", {
      id: c.store.newId(), n: 52, project: ichorProj.id, title: "Urgent: stopped legacy fault",
      goal: "Stopped fault", state: "stopped", fault: qWaitStopped.id, round: 1, at: Date.now() - 40_000,
    })
    c.store.save("quest", {
      ...qWaitStopped,
      help: { state: "waiting", n: 1, reasons: [], total: 1, after: qLegacyStopped.n, afterId: qLegacyStopped.id, forIchor: true },
    })
    const countBeforeStopped = c.store.all("quest").length
    stuckMod.stuckTick(c.store.get("quest", qWaitStopped.id)!)
    stuckMod.stuckTick(c.store.get("quest", qWaitStopped.id)!)
    const stoppedAfter = c.store.get("quest", qWaitStopped.id)!
    need(c.store.all("quest").length === countBeforeStopped, "legacy-stopped: must not post a new quest")
    need(stoppedAfter.help?.state === "asked" && stoppedAfter.help.forIchor === undefined
      && stoppedAfter.help.after === undefined && stoppedAfter.help.afterId === undefined,
      `legacy-stopped: must clear wait and ask owner: ${JSON.stringify(stoppedAfter.help)}`)
    need(!!stoppedAfter.help?.question?.includes(`urgent quest ${qLegacyStopped.n} was stopped`),
      `legacy-stopped: question must name stopped quest: ${stoppedAfter.help?.question}`)
    need(c.store.all("message").filter(m => m.quest === qWaitStopped.id && m.asks).length === 1,
      "legacy-stopped: must ask owner at most once across repeated ticks")
    c.act(stoppedAfter, "stop")

    const qWaitMissing = c.store.save("quest", {
      id: c.store.newId(), n: 102, project: otherProj.id, title: "Legacy wait missing",
      goal: "Ask once when missing", state: "stuck", round: 1, at: Date.now() - 40_000,
      help: { state: "waiting", n: 1, reasons: [], total: 1, after: 9999, afterId: "missing-legacy-id", forIchor: true },
    })
    const countBeforeMissing = c.store.all("quest").length
    stuckMod.stuckTick(qWaitMissing)
    stuckMod.stuckTick(c.store.get("quest", qWaitMissing.id)!)
    const missingAfter = c.store.get("quest", qWaitMissing.id)!
    need(c.store.all("quest").length === countBeforeMissing, "legacy-missing: must not post a new quest")
    need(missingAfter.help?.state === "asked" && missingAfter.help.forIchor === undefined
      && missingAfter.help.after === undefined && missingAfter.help.afterId === undefined,
      `legacy-missing: must clear wait and ask owner: ${JSON.stringify(missingAfter.help)}`)
    need(c.store.all("message").filter(m => m.quest === qWaitMissing.id && m.asks).length === 1,
      "legacy-missing: must ask owner at most once across repeated ticks")
    c.act(missingAfter, "stop")
  } finally {
    if (prevIchorRepo === undefined) delete process.env.ICHOR_REPO
    else process.env.ICHOR_REPO = prevIchorRepo
  }
})
