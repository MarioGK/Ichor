/**
 * Isolated regression tests for circular wait refusal, dependency chain resolution,
 * idempotent blocked fallback questions, and obsolete blocked-state cleanup.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const home = mkdtempSync(join(tmpdir(), "ichor-wake-chain-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.ICHOR_DEV = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

let code = 0
try {
  const store = await import("../../src/store.ts")
  const stuck = await import("../../src/stuck.ts")
  type Message = import("../../src/types.ts").Message
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type QuestHelp = import("../../src/types.ts").QuestHelp
  type QuestHelpCase = import("../../src/types.ts").QuestHelpCase

  const models = {
    god: "claudeAgent/claude-opus-5-6:medium",
    leader: "claudeAgent/claude-opus-5-6:high",
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

  const pMain: Project = store.save("project", {
    id: "proj-main",
    name: "MainApp",
    url: `${home}/main.git`,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models,
    allowed: { party: ["claudeAgent/claude-sonnet-4-6:medium"], judge: ["claudeAgent/claude-opus-5-6:high"] },
  })

  const pIchor: Project = store.save("project", {
    id: "proj-ichor",
    name: "Ichor",
    url: `${home}/ichor.git`,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models,
  })

  const pOther: Project = store.save("project", {
    id: "proj-other",
    name: "SideApp",
    url: `${home}/side.git`,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models,
  })

  const mkQuest = (
    id: string,
    n: number,
    opts: Partial<Quest> & { project?: string } = {},
  ): Quest => store.save("quest", {
    id,
    n,
    project: opts.project ?? pMain.id,
    title: opts.title ?? `Quest ${n}`,
    goal: opts.goal ?? `Finish quest ${n}`,
    state: opts.state ?? "stuck",
    round: opts.round ?? 1,
    why: opts.why ?? "Both plans failed.",
    at: opts.at ?? Date.now() - 10_000,
    ...opts,
  })

  const mkWake = (q: Quest, wakeN = q.help?.n ?? 1): Message => store.save("message", {
    id: stuck.wakeNoteId(q.id, wakeN),
    project: q.project,
    from: "you",
    text: `Quest ${q.n} "${q.title}" is stuck.`,
    at: Date.now() - 1_000,
    note: "open",
    missed: 0,
    wake: { quest: q.id, n: wakeN },
  })

  const lookingHelp = (n = 1, extra: Partial<QuestHelp> = {}): QuestHelp => ({
    state: "looking",
    n,
    reasons: [],
    total: 0,
    ...extra,
  })

  const waitingHelp = (
    n: number,
    extra: Partial<QuestHelp> = {},
  ): QuestHelp => ({
    state: "waiting",
    n,
    reasons: [{ key: "plans:leader", tries: 1 }],
    total: 1,
    ...extra,
  })

  const assertRejectedCleanly = (
    label: string,
    res: { ok: true } | { ok: false; why: string },
    q: Quest,
    wakeN: number,
  ) => {
    need(!res.ok, `${label}: expected rejection, got ok`)
    need(res.why.trim().length > 0, `${label}: expected usable rejection reason`)
    const afterQ = store.get("quest", q.id)
    need(afterQ?.help?.state === "looking", `${label}: quest must stay in looking, got ${afterQ?.help?.state}`)
    need(afterQ?.help?.after === undefined && afterQ?.help?.afterId === undefined, `${label}: must not set after/afterId`)
    need(afterQ?.help?.until === undefined, `${label}: must not set timed wait`)
    need(afterQ?.help?.total === (q.help?.total ?? 0), `${label}: must not record a try`)
    need((afterQ?.help?.reasons.length ?? 0) === (q.help?.reasons.length ?? 0), `${label}: must not bump reasons`)
    need((afterQ?.help?.tried?.length ?? 0) === (q.help?.tried?.length ?? 0), `${label}: must not append tried entry`)
    const fixMsg = store.get("message", stuck.fixChatId(q.id, wakeN))
    need(!fixMsg, `${label}: must not save false success chat (${fixMsg?.text})`)
    const note = store.get("message", stuck.wakeNoteId(q.id, wakeN))
    need(note?.note === "open", `${label}: wake note must remain open after rejection`)
  }

  // 1. Self-ring (A -> A), including explicit cyclic target combined with minutes.
  {
    const qA = mkQuest("q-self-a", 1, { help: lookingHelp(1) })
    const noteA = mkWake(qA, 1)
    const res1 = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 1, text: "wait on self" },
      reply: "Waiting for quest 1.",
    })
    assertRejectedCleanly("self-ring", res1, qA, 1)
    need(/itself|circular/i.test(res1.ok ? "" : res1.why), `self-ring reason should explain cycle: ${!res1.ok && res1.why}`)

    const resWithMins = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 1, minutes: 15, text: "wait on self with minutes" },
      reply: "Waiting 15 minutes.",
    })
    assertRejectedCleanly("self-ring-with-minutes", resWithMins, qA, 1)
  }

  // 2. Direct ring (A -> B -> A), including explicit cyclic target combined with minutes.
  {
    const qA = mkQuest("q-dir-a", 2, { help: lookingHelp(1) })
    mkQuest("q-dir-b", 3, { help: waitingHelp(1, { after: 2, afterId: qA.id }) })
    const noteA = mkWake(qA, 1)
    const res = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 3, text: "wait on B" },
      reply: "Waiting for quest 3.",
    })
    assertRejectedCleanly("direct-ring", res, qA, 1)
    need(/circular/i.test(res.ok ? "" : res.why), `direct-ring reason should mention circular wait: ${!res.ok && res.why}`)

    const resWithMins = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 3, minutes: 10 },
      reply: "Fallback minutes should not hide explicit cycle.",
    })
    assertRejectedCleanly("direct-ring-with-minutes", resWithMins, qA, 1)
  }

  // 3. Three-quest ring (A -> B -> C -> A), including explicit cyclic target with minutes.
  {
    const qA = mkQuest("q-tri-a", 4, { help: lookingHelp(1) })
    const qC = mkQuest("q-tri-c", 6, { help: waitingHelp(1, { after: 4, afterId: qA.id }) })
    mkQuest("q-tri-b", 5, { help: waitingHelp(1, { after: 6, afterId: qC.id }) })
    const noteA = mkWake(qA, 1)
    const res = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 5, text: "wait on B in 3-ring" },
      reply: "Waiting for quest 5.",
    })
    assertRejectedCleanly("three-quest-ring", res, qA, 1)
    need(/circular/i.test(res.ok ? "" : res.why), `three-quest-ring reason should mention circular wait: ${!res.ok && res.why}`)

    const resWithMins = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 5, minutes: 25 },
      reply: "Waiting 25 minutes.",
    })
    assertRejectedCleanly("three-quest-ring-with-minutes", resWithMins, qA, 1)
  }

  // 4. Entry into an existing ring (A -> B -> C -> B, where requester A is outside the ring).
  {
    const qA = mkQuest("q-entry-a", 7, { help: lookingHelp(1) })
    const qB = mkQuest("q-entry-b", 8, { help: waitingHelp(1, { after: 9, afterId: "q-entry-c" }) })
    mkQuest("q-entry-c", 9, { help: waitingHelp(1, { after: 8, afterId: qB.id }) })
    const noteA = mkWake(qA, 1)
    const res = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 8, text: "join existing ring" },
      reply: "Waiting for quest 8.",
    })
    assertRejectedCleanly("entry-into-existing-ring", res, qA, 1)
    need(/circular/i.test(res.ok ? "" : res.why), `entry-ring reason should mention circular wait: ${!res.ok && res.why}`)
  }

  // 5. afterId precedence and legitimate cross-project forIchor links.
  {
    // 5a. afterId points back to requester even though after number points to a benign working quest -> REJECT.
    const qWork = mkQuest("q-id-work-50", 50, { state: "working", help: undefined })
    const qA = mkQuest("q-id-a", 11, { help: lookingHelp(1) })
    mkQuest("q-id-b", 12, { help: waitingHelp(1, { after: qWork.n, afterId: qA.id }) })
    const noteA = mkWake(qA, 1)
    const res = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 12 },
      reply: "Waiting for quest 12.",
    })
    assertRejectedCleanly("afterId-precedence-detects-cycle", res, qA, 1)

    // 5b. afterId points to a benign working quest even though after number equals requester.n -> ACCEPT.
    const qWork2 = mkQuest("q-id-work-51", 51, { state: "working", help: undefined })
    const qA2 = mkQuest("q-id-a2", 13, { help: lookingHelp(1) })
    const qB2 = mkQuest("q-id-b2", 14, { help: waitingHelp(1, { after: qA2.n, afterId: qWork2.id }) })
    const noteA2 = mkWake(qA2, 1)
    const res2 = stuck.applyWakeAnswer(pMain, noteA2, {
      fix: { do: "wait", after: 14, text: "resume once 14 finishes" },
      reply: "Waiting for quest 14.",
    })
    need(res2.ok, `afterId-precedence-allows-valid failed: ${!res2.ok && res2.why}`)
    const savedA2 = store.get("quest", qA2.id)
    need(savedA2?.help?.state === "waiting" && savedA2.help.after === 14 && savedA2.help.afterId === qB2.id,
      `afterId-precedence-allows-valid did not save wait: ${JSON.stringify(savedA2?.help)}`)

    // 5c. Legitimate cross-project forIchor link (same n as requester in pMain, but afterId points to working urgent quest in pIchor) -> ACCEPT.
    const qA3 = mkQuest("q-ichor-a3", 15, { help: lookingHelp(1) })
    const qUrgentOk = mkQuest("q-ichor-urgent-ok", 15, {
      project: pIchor.id,
      state: "working",
      fault: "q-ichor-b3",
      help: undefined,
    })
    const qB3 = mkQuest("q-ichor-b3", 16, {
      help: waitingHelp(1, { after: qUrgentOk.n, afterId: qUrgentOk.id, forIchor: true }),
    })
    const noteA3 = mkWake(qA3, 1)
    const res3 = stuck.applyWakeAnswer(pMain, noteA3, {
      fix: { do: "wait", after: 16 },
      reply: "Waiting for quest 16.",
    })
    need(res3.ok, `legitimate forIchor chain should succeed: ${!res3.ok && res3.why}`)
    const savedA3 = store.get("quest", qA3.id)
    need(savedA3?.help?.state === "waiting" && savedA3.help.afterId === qB3.id,
      `forIchor valid chain did not enter waiting: ${JSON.stringify(savedA3?.help)}`)

    // 5d. Cross-project forIchor link with an invalid ordinary return link -> REJECT.
    const qA4 = mkQuest("q-ichor-a4", 17, { help: lookingHelp(1) })
    const qUrgentLoop = mkQuest("q-ichor-urgent-loop", 101, {
      project: pIchor.id,
      state: "stuck",
      fault: "q-ichor-b4",
      help: waitingHelp(1, { after: qA4.n, afterId: qA4.id }),
    })
    mkQuest("q-ichor-b4", 18, {
      help: waitingHelp(1, { after: qUrgentLoop.n, afterId: qUrgentLoop.id, forIchor: true }),
    })
    const noteA4 = mkWake(qA4, 1)
    const res4 = stuck.applyWakeAnswer(pMain, noteA4, {
      fix: { do: "wait", after: 18 },
      reply: "Waiting for quest 18.",
    })
    assertRejectedCleanly("cross-project-forIchor-ring", res4, qA4, 1)
  }

  // 6. Number-only legacy links (missing afterId, conflicting afterId, and colliding project numbers).
  {
    // 6a. Three-quest legacy ring using only `after` numbers (no afterId).
    const qA = mkQuest("q-leg-a", 21, { help: lookingHelp(1) })
    mkQuest("q-leg-b", 22, { help: waitingHelp(1, { after: 23 }) })
    mkQuest("q-leg-c", 23, { help: waitingHelp(1, { after: 21 }) })
    const noteA = mkWake(qA, 1)
    const res = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 22 },
      reply: "Waiting for quest 22.",
    })
    assertRejectedCleanly("legacy-number-three-ring", res, qA, 1)

    // 6b. Refuse to extend a broken explicit link whose number names a different quest.
    const qA2 = mkQuest("q-leg-a2", 24, { help: lookingHelp(1) })
    mkQuest("q-leg-b2", 25, { help: waitingHelp(1, { after: 24, afterId: "q-deleted-id" }) })
    const noteA2 = mkWake(qA2, 1)
    const res2 = stuck.applyWakeAnswer(pMain, noteA2, {
      fix: { do: "wait", after: 25 },
      reply: "Waiting for quest 25.",
    })
    assertRejectedCleanly("conflicting-afterId", res2, qA2, 1)

    // 6c. Another project has an earlier quest with the same number; non-forIchor legacy link still detects same-project ring.
    mkQuest("q-other-collide-27", 27, { project: pOther.id, state: "working", help: undefined })
    const qA3 = mkQuest("q-leg-a3", 27, { help: lookingHelp(1) })
    mkQuest("q-leg-b3", 28, { help: waitingHelp(1, { after: 27 }) })
    const noteA3 = mkWake(qA3, 1)
    const res3 = stuck.applyWakeAnswer(pMain, noteA3, {
      fix: { do: "wait", after: 28 },
      reply: "Waiting for quest 28.",
    })
    assertRejectedCleanly("legacy-same-project-precedence", res3, qA3, 1)
  }

  // 7. Inactive, completed, stopped, missing, and timed-only links stop the walk cleanly.
  {
    // 7a. Non-stuck (working) quest with stale help.waiting pointing back to requester -> ACCEPT.
    const qA1 = mkQuest("q-inact-a1", 31, { help: lookingHelp(1) })
    mkQuest("q-inact-b1", 32, { state: "working", help: waitingHelp(1, { after: 31, afterId: qA1.id }) })
    const r1 = stuck.applyWakeAnswer(pMain, mkWake(qA1, 1), { fix: { do: "wait", after: 32 }, reply: "Wait on 32." })
    need(r1.ok, `working target with stale help should be accepted: ${!r1.ok && r1.why}`)

    // 7b. Stuck quest in state "looking" with stale after pointing back to requester -> ACCEPT.
    const qA2 = mkQuest("q-inact-a2", 33, { help: lookingHelp(1) })
    mkQuest("q-inact-b2", 34, { help: lookingHelp(1, { after: 33, afterId: qA2.id }) })
    const r2 = stuck.applyWakeAnswer(pMain, mkWake(qA2, 1), { fix: { do: "wait", after: 34 }, reply: "Wait on 34." })
    need(r2.ok, `looking target with stale after should be accepted: ${!r2.ok && r2.why}`)

    // 7c. Chain ending at a delivered quest with stale waiting link back to requester -> ACCEPT.
    const qA3 = mkQuest("q-inact-a3", 35, { help: lookingHelp(1) })
    const qC3 = mkQuest("q-inact-c3", 37, { state: "delivered", help: waitingHelp(1, { after: 35, afterId: qA3.id }) })
    mkQuest("q-inact-b3", 36, { help: waitingHelp(1, { after: 37, afterId: qC3.id }) })
    const r3 = stuck.applyWakeAnswer(pMain, mkWake(qA3, 1), { fix: { do: "wait", after: 36 }, reply: "Wait on 36." })
    need(r3.ok, `chain ending at delivered quest should be accepted: ${!r3.ok && r3.why}`)

    // 7d. Chain ending at a stopped quest with stale waiting link back to requester -> ACCEPT.
    const qA4 = mkQuest("q-inact-a4", 38, { help: lookingHelp(1) })
    const qC4 = mkQuest("q-inact-c4", 40, { state: "stopped", help: waitingHelp(1, { after: 38, afterId: qA4.id }) })
    mkQuest("q-inact-b4", 39, { help: waitingHelp(1, { after: 40, afterId: qC4.id }) })
    const r4 = stuck.applyWakeAnswer(pMain, mkWake(qA4, 1), { fix: { do: "wait", after: 39 }, reply: "Wait on 39." })
    need(r4.ok, `chain ending at stopped quest should be accepted: ${!r4.ok && r4.why}`)

    // 7e. Chain ending at a missing quest -> ACCEPT.
    const qA5 = mkQuest("q-inact-a5", 41, { help: lookingHelp(1) })
    mkQuest("q-inact-b5", 42, { help: waitingHelp(1, { after: 9999, afterId: "q-does-not-exist" }) })
    const r5 = stuck.applyWakeAnswer(pMain, mkWake(qA5, 1), { fix: { do: "wait", after: 42 }, reply: "Wait on 42." })
    need(r5.ok, `chain ending at missing quest should be accepted: ${!r5.ok && r5.why}`)

    // 7f. Chain ending at a timed-only wait -> ACCEPT.
    const qA6 = mkQuest("q-inact-a6", 43, { help: lookingHelp(1) })
    const qC6 = mkQuest("q-inact-c6", 45, { help: waitingHelp(1, { until: Date.now() + 20 * 60_000 }) })
    mkQuest("q-inact-b6", 44, { help: waitingHelp(1, { after: 45, afterId: qC6.id }) })
    const r6 = stuck.applyWakeAnswer(pMain, mkWake(qA6, 1), { fix: { do: "wait", after: 44 }, reply: "Wait on 44." })
    need(r6.ok, `chain ending at timed-only wait should be accepted: ${!r6.ok && r6.why}`)
  }

  // 8. Valid multi-hop chain and independent 1..720 minute waits (and blocked cleanup on decision).
  {
    const qD = mkQuest("q-valid-d", 63, { state: "working", help: undefined })
    const qC = mkQuest("q-valid-c", 62, { help: waitingHelp(1, { after: 63, afterId: qD.id }) })
    const qB = mkQuest("q-valid-b", 61, { help: waitingHelp(1, { after: 62, afterId: qC.id }) })
    const qA = mkQuest("q-valid-a", 60, {
      help: lookingHelp(1, {
        blocked: { n: 1, since: Date.now() - 30_000, ticks: 3, why: "All servers are busy." },
      }),
    })
    const noteA = mkWake(qA, 1)
    const res = stuck.applyWakeAnswer(pMain, noteA, {
      fix: { do: "wait", after: 61, text: "retry once 61 lands" },
      reply: "Quest 60 waits for quest 61.\nIt will resume automatically.",
    })
    need(res.ok, `valid 3-hop chain should succeed: ${!res.ok && res.why}`)
    const savedA = store.get("quest", qA.id)
    need(savedA?.help?.state === "waiting" && savedA.help.after === 61 && savedA.help.afterId === qB.id,
      `valid chain did not persist wait: ${JSON.stringify(savedA?.help)}`)
    need(savedA?.help?.blocked === undefined, "accepting wait decision must remove blocked state")
    need(savedA?.help?.total === 1, `valid wait must record 1 try, got ${savedA?.help?.total}`)
    const chatA = store.get("message", stuck.fixChatId(qA.id, 1))
    need(!!chatA && chatA.asks === false, "valid wait must save non-asking fix chat")
    need(store.get("message", noteA.id)?.note === "done", "valid wait must close wake note")

    // Independent timed waits: 1 and 720 accepted; 0 and 721 rejected.
    const qMin1 = mkQuest("q-time-1", 64, {
      help: lookingHelp(1, {
        blocked: { n: 1, since: Date.now() - 10_000, ticks: 2, why: "Temporary server pause." },
      }),
    })
    const before1 = Date.now()
    const rMin1 = stuck.applyWakeAnswer(pMain, mkWake(qMin1, 1), {
      fix: { do: "wait", minutes: 1, text: "short pause" },
      reply: "Waiting 1 minute.",
    })
    need(rMin1.ok, `1-minute wait should succeed: ${!rMin1.ok && rMin1.why}`)
    const saved1 = store.get("quest", qMin1.id)
    need(saved1?.help?.state === "waiting" && (saved1.help.until ?? 0) >= before1 + 55_000,
      `1-minute wait until mismatch: ${JSON.stringify(saved1?.help)}`)
    need(saved1?.help?.blocked === undefined, "accepting timed wait must remove blocked state")

    const qMin720 = mkQuest("q-time-720", 65, { help: lookingHelp(1) })
    const before720 = Date.now()
    const rMin720 = stuck.applyWakeAnswer(pMain, mkWake(qMin720, 1), {
      fix: { do: "wait", minutes: 720 },
      reply: "Waiting 12 hours.",
    })
    need(rMin720.ok, `720-minute wait should succeed: ${!rMin720.ok && rMin720.why}`)
    const saved720 = store.get("quest", qMin720.id)
    need(saved720?.help?.state === "waiting" && (saved720.help.until ?? 0) >= before720 + 719 * 60_000,
      `720-minute wait until mismatch: ${JSON.stringify(saved720?.help)}`)

    const qMin0 = mkQuest("q-time-0", 66, { help: lookingHelp(1) })
    const nMin0 = mkWake(qMin0, 1)
    assertRejectedCleanly("minutes-0-rejected", stuck.applyWakeAnswer(pMain, nMin0, { fix: { do: "wait", minutes: 0 } }), qMin0, 1)
    assertRejectedCleanly("minutes-721-rejected", stuck.applyWakeAnswer(pMain, nMin0, { fix: { do: "wait", minutes: 721 } }), qMin0, 1)
  }

  // 9. Repeated invalid cyclic answers reach the existing 3-miss fallback cleanly.
  {
    const qA = mkQuest("q-miss-a", 70, { title: "Cyclic retry quest", help: lookingHelp(1) })
    const qC = mkQuest("q-miss-c", 72, { help: waitingHelp(1, { after: 70, afterId: qA.id }) })
    mkQuest("q-miss-b", 71, { help: waitingHelp(1, { after: 72, afterId: qC.id }) })
    const noteId = mkWake(qA, 1).id

    for (let attempt = 1; attempt <= 3; attempt++) {
      const curNote = store.get("message", noteId)!
      const res = stuck.applyWakeAnswer(pMain, curNote, {
        fix: { do: "wait", after: 71 },
        reply: "Waiting for quest 71.",
      })
      assertRejectedCleanly(`repeated-cyclic-attempt-${attempt}`, res, qA, 1)
      store.save("message", { ...curNote, missed: attempt, state: attempt >= 3 ? "failed" : undefined })
      stuck.stuckTick(store.get("quest", qA.id)!)
      if (attempt < 3) {
        need(store.get("quest", qA.id)?.help?.state === "looking",
          `attempt ${attempt} must stay looking before 3 misses`)
        need(!store.get("message", stuck.fixChatId(qA.id, 1)),
          `attempt ${attempt} must not create fallback chat early`)
      }
    }

    const askedQ = store.get("quest", qA.id)
    need(askedQ?.help?.state === "asked", `expected asked after 3 cyclic misses, got ${askedQ?.help?.state}`)
    need(askedQ?.help?.after === undefined && askedQ?.help?.afterId === undefined, "fallback must not create waiting dependency")
    need(!!askedQ?.help?.question && askedQ.help.question.length <= 160 && askedQ.help.question.includes("Try once more? Yes or no."),
      `fallback question invalid: ${askedQ?.help?.question}`)
    const fixMsg = store.get("message", stuck.fixChatId(qA.id, 1))
    need(!!fixMsg && fixMsg.asks === true && fixMsg.text === askedQ.help.question,
      `fallback fix chat missing or mismatched: ${JSON.stringify(fixMsg)}`)
    need(store.get("message", noteId)?.note === "done", "wake note must be closed after fallback")
  }

  // 10. Idempotent blocked fallback, secret safety, length limit, chat-first order, and blocked cleanup.
  {
    // 10a. Matching blocked stuck wake -> single actionable question with short safe reason, <=160 chars, retry choice, chat-first order, idempotent.
    const secretKey = "sk-live-AbCdEf1234567890GhIjKlMnOpQrStUvWx"
    const qBlk = mkQuest("q-blk-1", 80, {
      title: "Very long title about syncing the authentication pipeline across multiple regions and worker queues",
      help: lookingHelp(2, {
        blocked: {
          n: 2,
          since: Date.now() - 120_000,
          ticks: 40,
          why: `The God's model hit its limit with token ${secretKey}\nand extra diagnostic text that keeps going for many more words beyond the limit.`,
        },
      }),
    })
    const wakeBlk = mkWake(qBlk, 2)

    const order: string[] = []
    const stopListen = store.listen(c => {
      if ("doc" in c) order.push(`${c.kind}:${c.doc.id}`)
    })
    stuck.fallbackAsk(qBlk.id, 2)
    stopListen()

    const expectedFixId = stuck.fixChatId(qBlk.id, 2)
    need(
      order.join(",") === `message:${expectedFixId},quest:${qBlk.id},message:${wakeBlk.id}`,
      `fallbackAsk must write fix chat first, then quest, then close wake note; got ${order.join(",")}`,
    )

    const afterBlk = store.get("quest", qBlk.id)
    const fixBlk = store.get("message", expectedFixId)
    const noteBlk = store.get("message", wakeBlk.id)
    need(afterBlk?.help?.state === "asked", `blocked fallback must move to asked, got ${afterBlk?.help?.state}`)
    need(afterBlk?.help?.blocked === undefined, "blocked fallback must clear obsolete help.blocked")
    need(!!afterBlk?.help?.question, "blocked fallback must set help.question")
    const question = afterBlk.help.question
    need(question.length <= 160, `blocked fallback question exceeded 160 chars (${question.length}): ${question}`)
    need(!question.includes("\n") && !question.includes("\r"), `blocked fallback question must be single-line: ${question}`)
    need(!question.includes(secretKey), `blocked fallback question leaked secret: ${question}`)
    need(question.includes("Try once more? Yes or no."), `blocked fallback must preserve clear retry choice: ${question}`)
    need(/model hit its limit/i.test(question), `blocked fallback must include the short blocked reason: ${question}`)
    need(!!fixBlk && fixBlk.asks === true && fixBlk.quest === qBlk.id && fixBlk.from === "god" && fixBlk.text === question,
      `blocked fallback fix message invalid: ${JSON.stringify(fixBlk)}`)
    need(noteBlk?.note === "done" && noteBlk.became?.kind === "dropped",
      `blocked fallback must close wake note as dropped: ${JSON.stringify(noteBlk)}`)

    // Idempotency: calling fallbackAsk again produces zero store writes and keeps exactly one fix message.
    const repeatOrder: string[] = []
    const stopRepeat = store.listen(c => {
      if ("doc" in c) repeatOrder.push(`${c.kind}:${c.doc.id}`)
    })
    stuck.fallbackAsk(qBlk.id, 2)
    stopRepeat()
    need(repeatOrder.length === 0, `repeated fallbackAsk must be a no-op, got writes: ${repeatOrder.join(",")}`)
    const fixMsgs = store.all("message").filter(m => m.quest === qBlk.id && m.from === "god")
    need(fixMsgs.length === 1, `expected exactly 1 fix chat message for blocked quest, got ${fixMsgs.length}`)

    // 10b. Stale blocked.n !== wakeN preserves ordinary fallback text and still removes blocked.
    const qStaleBlk = mkQuest("q-blk-stale", 81, {
      title: "Parser crash",
      help: lookingHelp(3, {
        blocked: { n: 1, since: 1_000, ticks: 5, why: "Stale reason from wake 1" },
      }),
    })
    mkWake(qStaleBlk, 3)
    stuck.fallbackAsk(qStaleBlk.id, 3)
    const afterStale = store.get("quest", qStaleBlk.id)
    need(afterStale?.help?.state === "asked", "stale blocked fallback must transition to asked")
    need(afterStale?.help?.blocked === undefined, "stale blocked fallback must clear obsolete blocked")
    need(
      afterStale?.help?.question === 'Quest 81 "Parser crash" is stuck: two plans failed. Try once more? Yes or no.',
      `stale blocked must preserve ordinary fallback text, got: ${afterStale?.help?.question}`,
    )

    // 10c. Non-stuck slow-case fallback preserves ordinary release behavior and clears blocked.
    const slowCase: QuestHelpCase = {
      what: "slow",
      key: "plan:thr-slow-1",
      step: "plan",
      thread: "thr-slow-1",
      server: "srv-1",
      since: Date.now() - 60_000,
      line: "running 10m",
    }
    const qSlow = mkQuest("q-blk-slow", 82, {
      title: "Slow planning quest",
      state: "planning",
      leader: { server: "srv-1", thread: "thr-slow-1", link: "t3://thr-slow-1", model: models.leader, started: Date.now() - 60_000 },
      help: lookingHelp(1, {
        case: slowCase,
        blocked: { n: 1, since: Date.now() - 20_000, ticks: 5, why: "No server has room." },
      }),
    })
    const slowWake = mkWake(qSlow, 1)
    stuck.fallbackAsk(qSlow.id, 1)
    const afterSlow = store.get("quest", qSlow.id)
    const slowChat = store.get("message", stuck.fixChatId(qSlow.id, 1))
    need(afterSlow?.help?.case === undefined && afterSlow?.help?.blocked === undefined,
      `slow-case fallback must clear case and blocked: ${JSON.stringify(afterSlow?.help)}`)
    need(!!slowChat && slowChat.asks === false && /could not look at planning yet\. It goes on and is looked at again later\.$/.test(slowChat.text),
      `slow-case fallback must say that nobody looked yet: ${JSON.stringify(slowChat)}`)
    need((afterSlow?.relook?.["plan:thr-slow-1"]?.at ?? 0) > Date.now(), "a look that never happened must be planned again")
    need(store.get("message", slowWake.id)?.note === "done", "slow-case fallback must close wake note")

    // 10d. Cleanup on new wake, case drop, clearedCaseHelp, and accepted decisions (stuck ask + slow pending).
    const qWithBlk = mkQuest("q-blk-clean", 83, {
      help: lookingHelp(1, {
        blocked: { n: 1, since: 1_000, ticks: 2, why: "T3 Code could not start." },
      }),
    })
    const newStuckHelp = stuck.onQuestStuck(qWithBlk, "error")
    need(newStuckHelp.blocked === undefined, "onQuestStuck must start a new wake without blocked")
    const newCaseHelp = stuck.onQuestCase(qWithBlk, slowCase)
    need(newCaseHelp.blocked === undefined, "onQuestCase must start a new case wake without blocked")
    const cleared = stuck.clearedCaseHelp(qWithBlk.help)
    need(cleared?.blocked === undefined, "clearedCaseHelp must remove blocked")

    const qDropCase = mkQuest("q-blk-drop", 84, {
      state: "planning",
      help: lookingHelp(1, {
        case: slowCase,
        blocked: { n: 1, since: 1_000, ticks: 2, why: "No room" },
      }),
    })
    mkWake(qDropCase, 1)
    const dropped = stuck.dropQuestCase(qDropCase, "Moved on")
    need(dropped.help?.blocked === undefined && dropped.help?.case === undefined,
      `dropQuestCase must clear blocked and case: ${JSON.stringify(dropped.help)}`)

    const qAskAccept = mkQuest("q-blk-ask", 85, {
      help: lookingHelp(1, {
        blocked: { n: 1, since: 1_000, ticks: 2, why: "Model limit" },
      }),
    })
    const resAsk = stuck.applyWakeAnswer(pMain, mkWake(qAskAccept, 1), {
      fix: { do: "ask", text: "Reset cache before retry? Yes or no." },
      reply: "Quest 85 needs a decision.\nReset cache before retry? Yes or no.",
    })
    need(resAsk.ok, `ask decision should succeed: ${!resAsk.ok && resAsk.why}`)
    need(store.get("quest", qAskAccept.id)?.help?.blocked === undefined, "accepting ask decision must remove blocked")

    const qSlowPending = mkQuest("q-blk-pending", 86, {
      state: "planning",
      leader: { server: "srv-1", thread: "thr-slow-2", link: "t3://thr-slow-2", model: models.leader, started: Date.now() - 60_000 },
      help: lookingHelp(1, {
        case: { ...slowCase, key: "plan:thr-slow-2", thread: "thr-slow-2" },
        blocked: { n: 1, since: 1_000, ticks: 2, why: "No room" },
      }),
    })
    const resSlowRepair = stuck.applyWakeAnswer(pMain, mkWake(qSlowPending, 1), {
      fix: { do: "repair", text: "Restart planner with focused scope." },
      reply: "Restarting planning.",
    })
    need(resSlowRepair.ok, `slow repair decision should succeed: ${!resSlowRepair.ok && resSlowRepair.why}`)
    const savedSlowPending = store.get("quest", qSlowPending.id)
    need(!!savedSlowPending?.help?.pending && savedSlowPending.help.blocked === undefined,
      `accepting slow pending decision must remove blocked: ${JSON.stringify(savedSlowPending?.help)}`)
  }

  // 11. do:"ichor" never creates urgent quests or attaches waiting links; it asks the owner with visible diagnostics.
  {
    const prevIchorRepo = process.env.ICHOR_REPO
    process.env.ICHOR_REPO = pIchor.url
    try {
      // 11a. Same-project ring (A -> B -> C -> A where B is marked as A's fault quest in Ichor workspace):
      //      do:"wait" after B must still be rejected; do:"ichor" must ask without posting or waiting.
      const qSameA = mkQuest("q-ichor-reuse-same-a", 90, { project: pIchor.id, help: lookingHelp(1) })
      const qSameC = mkQuest("q-ichor-reuse-same-c", 92, {
        project: pIchor.id,
        help: waitingHelp(1, { after: qSameA.n, afterId: qSameA.id }),
      })
      const qSameB = mkQuest("q-ichor-reuse-same-b", 91, {
        project: pIchor.id,
        fault: qSameA.id,
        help: waitingHelp(1, { after: qSameC.n, afterId: qSameC.id }),
      })
      const noteSameA = mkWake(qSameA, 1)

      const resWaitSame = stuck.applyWakeAnswer(pIchor, noteSameA, {
        fix: { do: "wait", after: qSameB.n },
        reply: "Waiting for quest 91.",
      })
      assertRejectedCleanly("ichor-same-project-wait-ring", resWaitSame, qSameA, 1)

      const sameBefore = store.all("quest").length
      const resIchorSame = stuck.applyWakeAnswer(pIchor, noteSameA, {
        fix: { do: "ichor", text: "Ichor fault already tracked in quest 91" },
        reply: "Opened an urgent Ichor quest 91.",
      })
      need(resIchorSame.ok, `ichor fallback to ask should succeed: ${!resIchorSame.ok && resIchorSame.why}`)
      need(store.all("quest").length === sameBefore, "do:ichor must not create any quest")
      const savedSameA = store.get("quest", qSameA.id)
      need(
        savedSameA?.help?.state === "asked"
          && savedSameA.help.after === undefined
          && savedSameA.help.afterId === undefined
          && savedSameA.help.forIchor === undefined,
        `ichor must ask owner instead of waiting on ring: ${JSON.stringify(savedSameA?.help)}`,
      )
      need(store.get("message", stuck.fixChatId(qSameA.id, 1))?.asks === true, "ichor must save asking diagnostic chat")
      need(store.get("message", noteSameA.id)?.note === "done", "ichor ask must close wake note")

      // 11b. Cross-project case (A in pMain, B in pIchor marked as A's fault quest, B -> C -> A):
      //      do:"ichor" must ask without creating another quest or attaching A->B->C->A.
      const beforeCount = store.all("quest").filter(o => o.project === pIchor.id).length
      const qCrossA = mkQuest("q-ichor-reuse-cross-a", 93, { project: pMain.id, help: lookingHelp(1) })
      const qCrossC = mkQuest("q-ichor-reuse-cross-c", 95, {
        project: pMain.id,
        help: waitingHelp(1, { after: qCrossA.n, afterId: qCrossA.id }),
      })
      mkQuest("q-ichor-reuse-cross-b", 94, {
        project: pIchor.id,
        fault: qCrossA.id,
        help: waitingHelp(1, { after: qCrossC.n, afterId: qCrossC.id }),
      })
      const noteCrossA = mkWake(qCrossA, 1)
      const resIchorCross = stuck.applyWakeAnswer(pMain, noteCrossA, {
        fix: { do: "ichor", text: "Cross-project Ichor fault loop" },
        reply: "Waiting for urgent Ichor quest.",
      })
      need(resIchorCross.ok, `cross-project ichor fallback to ask should succeed: ${!resIchorCross.ok && resIchorCross.why}`)
      const afterCount = store.all("quest").filter(o => o.project === pIchor.id).length
      need(afterCount === beforeCount + 1, "ichor ask must not create another urgent quest")
      const savedCrossA = store.get("quest", qCrossA.id)
      need(
        savedCrossA?.help?.state === "asked"
          && savedCrossA.help.after === undefined
          && savedCrossA.help.afterId === undefined
          && savedCrossA.help.forIchor === undefined,
        `cross-project ichor must ask owner instead of attaching wait: ${JSON.stringify(savedCrossA?.help)}`,
      )

      // 11c. Open existing urgent fault quest: do:"ichor" still asks the owner, names the open quest, clears blocked, and does not attach forIchor.
      const qOkA = mkQuest("q-ichor-reuse-ok-a", 96, {
        project: pMain.id,
        help: lookingHelp(1, {
          blocked: { n: 1, since: Date.now() - 10_000, ticks: 2, why: "Temporary pause" },
        }),
      })
      const qOkUrgent = mkQuest("q-ichor-reuse-ok-b", 97, {
        project: pIchor.id,
        state: "working",
        fault: qOkA.id,
        help: undefined,
      })
      const noteOkA = mkWake(qOkA, 1)
      const countBeforeOk = store.all("quest").length
      const resIchorOk = stuck.applyWakeAnswer(pMain, noteOkA, {
        fix: { do: "ichor", text: "Reuse active urgent Ichor quest" },
        reply: "Opened urgent quest 97.",
      })
      need(resIchorOk.ok, `ichor ask with open fault quest should succeed: ${!resIchorOk.ok && resIchorOk.why}`)
      need(store.all("quest").length === countBeforeOk, "ichor ask must not post any new quest")
      const savedOkA = store.get("quest", qOkA.id)
      need(
        savedOkA?.help?.state === "asked"
          && savedOkA.help.after === undefined
          && savedOkA.help.afterId === undefined
          && savedOkA.help.forIchor === undefined
          && savedOkA.help.blocked === undefined
          && savedOkA.help.question?.includes(String(qOkUrgent.n)),
        `ichor ask with open fault quest state mismatch: ${JSON.stringify(savedOkA?.help)}`,
      )
      need(store.get("message", noteOkA.id)?.note === "done", "ichor ask must close wake note")
    } finally {
      if (prevIchorRepo === undefined) delete process.env.ICHOR_REPO
      else process.env.ICHOR_REPO = prevIchorRepo
    }
  }

  console.log("PASS deploy/tests/wake-chain.ts")
} catch (e) {
  console.error("FAIL deploy/tests/wake-chain.ts:", e)
  code = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
