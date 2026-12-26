/**
 * Regression tests ensuring src/stuck.ts never posts urgent quests or starts new work
 * without explicit owner action across stuck, slow, and twice wake paths, while keeping
 * diagnostics visible, avoiding retry loops, and preserving existing persisted waits.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-stuck-no-urgent-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.ICHOR_DEV = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const store = await import("../../src/store.ts")
  const stuck = await import("../../src/stuck.ts")
  const prompts = await import("../../src/prompts.ts")
  type Message = import("../../src/types.ts").Message
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type QuestHelpCase = import("../../src/types.ts").QuestHelpCase
  type Run = import("../../src/types.ts").Run

  const models = {
    god: "claudeAgent/claude-opus-5-6:medium",
    leader: "claudeAgent/claude-opus-5-6:high",
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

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
  const pApp: Project = store.save("project", {
    id: "proj-app",
    name: "Harbor",
    url: `${home}/harbor.git`,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models,
  })
  process.env.ICHOR_REPO = pIchor.url

  const mkRun = (thread: string, ended?: number): Run => ({
    server: "srv-1",
    thread,
    link: `t3://${thread}`,
    model: models.leader,
    started: Date.now() - 60_000,
    ...(ended !== undefined && { ended }),
  })

  const mkWake = (q: Quest, n = q.help?.n ?? 1): Message => store.save("message", {
    id: stuck.wakeNoteId(q.id, n),
    project: q.project,
    from: "you",
    text: "wake",
    at: Date.now(),
    note: "open",
    missed: 0,
    wake: { quest: q.id, n },
  })

  const secret = "sk-live-AbCdEf1234567890GhIjKlMnOpQrStUvWx"

  // 0. Source guard: src/stuck.ts must not import post or act from ./quests.ts.
  const stuckSource = readFileSync(join(import.meta.dir, "../../src/stuck.ts"), "utf8")
  const questsImport = /import\s+\{([^}]+)\}\s+from\s+"\.\/quests\.ts"/.exec(stuckSource)?.[1] ?? ""
  assert.ok(!/\bpost\b/.test(questsImport), `src/stuck.ts must not import post: ${questsImport}`)
  assert.ok(!/\bact\b/.test(questsImport), `src/stuck.ts must not import act: ${questsImport}`)

  // 1. Stuck quest do:"ichor" (ordinary, mustAsk, already-fault, empty text, misleading reply):
  //    zero new quests, no retry loop, chat-first ask with hidden diagnostic, wake note closed.
  const qStuck = store.save("quest", {
    id: "q-no-urg-1",
    n: 1,
    project: pApp.id,
    title: "Broken repair brief",
    goal: "Fix app",
    state: "stuck",
    round: 3,
    why: "Brief was cut.",
    at: Date.now() - 10_000,
    help: { state: "looking", n: 1, reasons: [], total: 0, mustAsk: true },
  } as Quest)
  const wake1 = mkWake(qStuck, 1)
  const countBefore1 = store.all("quest").length
  const writes: string[] = []
  const stopListen = store.listen(c => { if ("doc" in c) writes.push(`${c.kind}:${c.doc.id}`) })
  const res1 = stuck.applyWakeAnswer(pApp, wake1, {
    fix: { do: "ichor", text: `Repair brief truncated with token ${secret}`, after: 1, minutes: 5 },
    reply: "Opened an urgent quest in Ichor and waiting for it to land.",
  })
  stopListen()
  assert.equal(res1.ok, true, "stuck do:ichor must return ok without retry")
  assert.equal(store.all("quest").length, countBefore1, "stuck do:ichor must create zero new quests")
  assert.deepEqual(writes, [
    `message:${stuck.fixChatId(qStuck.id, 1)}`,
    `quest:${qStuck.id}`,
    `message:${wake1.id}`,
  ])
  const after1 = store.get("quest", qStuck.id)!
  assert.equal(after1.help?.state, "asked")
  assert.equal(after1.help?.after, undefined)
  assert.equal(after1.help?.afterId, undefined)
  assert.equal(after1.help?.forIchor, undefined)
  assert.equal(after1.help?.until, undefined)
  assert.ok(after1.help?.question && after1.help.question.length <= 160)
  assert.ok(!after1.help!.question!.includes("\n"))
  assert.ok(!after1.help!.question!.includes(secret))
  assert.match(after1.help!.question!, /no quest was opened/i)
  const chat1 = store.get("message", stuck.fixChatId(qStuck.id, 1))!
  assert.equal(chat1.asks, true)
  assert.ok(chat1.text.includes("Repair brief truncated"), `diagnostic missing: ${chat1.text}`)
  assert.ok(!chat1.text.includes(secret), "secret leaked in fix chat")
  assert.ok(!/Opened an urgent quest/i.test(chat1.text), `must not echo misleading reply: ${chat1.text}`)
  assert.equal(store.get("message", wake1.id)?.note, "done")
  assert.equal(store.get("message", wake1.id)?.became?.kind, "answer")

  // Repeated callback is a safe no-op.
  const countRepeat = store.all("quest").length
  assert.equal(stuck.applyWakeAnswer(pApp, wake1, { fix: { do: "ichor", text: "again" } }).ok, true)
  assert.equal(store.all("quest").length, countRepeat)

  // Already-fault quest with empty fix.text still asks cleanly without retry.
  const qFault = store.save("quest", {
    id: "q-no-urg-fault",
    n: 2,
    project: pIchor.id,
    title: "Fault quest",
    goal: "Fix fault",
    state: "stuck",
    fault: "q-orig",
    round: 2,
    at: Date.now() - 5_000,
    help: { state: "looking", n: 1, reasons: [], total: 0 },
  } as Quest)
  const wakeFault = mkWake(qFault, 1)
  const countFault = store.all("quest").length
  assert.equal(stuck.applyWakeAnswer(pIchor, wakeFault, { fix: { do: "ichor", text: "" } }).ok, true)
  assert.equal(store.all("quest").length, countFault)
  assert.equal(store.get("quest", qFault.id)?.help?.state, "asked")
  assert.match(store.get("message", stuck.fixChatId(qFault.id, 1))!.text, /already an Ichor fault quest/i)

  // 2. Slow case (plan & prepare) do:"ichor" with mustAsk: zero new quests, keeps case, asks owner.
  const slowPlanCase: QuestHelpCase = {
    what: "slow",
    key: "plan:thr-slow",
    step: "plan",
    thread: "thr-slow",
    server: "srv-1",
    since: Date.now() - 10 * 60_000,
    line: "running 10m",
  }
  const qSlow = store.save("quest", {
    id: "q-no-urg-slow",
    n: 3,
    project: pApp.id,
    title: "Slow planner",
    goal: "Plan work",
    state: "planning",
    round: 1,
    leader: mkRun("thr-slow"),
    at: Date.now() - 10 * 60_000,
    help: { state: "looking", n: 1, reasons: [], total: 0, mustAsk: true, case: slowPlanCase },
  } as Quest)
  const wakeSlow = mkWake(qSlow, 1)
  const countSlow = store.all("quest").length
  const resSlow = stuck.applyWakeAnswer(pApp, wakeSlow, {
    fix: { do: "ichor", text: `Ichor planner loop with ${secret}` },
    reply: "Opened an urgent quest in Ichor.",
  })
  assert.equal(resSlow.ok, true)
  assert.equal(store.all("quest").length, countSlow, "slow do:ichor must create zero new quests")
  const afterSlow = store.get("quest", qSlow.id)!
  assert.equal(afterSlow.help?.state, "asked")
  assert.equal(afterSlow.help?.case?.key, slowPlanCase.key)
  assert.match(afterSlow.help!.question!, /Let it go on\? Yes or no\./)
  const chatSlow = store.get("message", stuck.fixChatId(qSlow.id, 1))!
  assert.equal(chatSlow.asks, true)
  assert.ok(chatSlow.text.includes("Ichor planner loop"))
  assert.ok(!chatSlow.text.includes(secret))
  assert.ok(!/Opened an urgent quest/i.test(chatSlow.text))

  const prepCase: QuestHelpCase = {
    what: "slow",
    key: "prepare:1",
    step: "prepare",
    since: Date.now() - 10 * 60_000,
    line: "preparing 10m",
  }
  const qPrep = store.save("quest", {
    id: "q-no-urg-prep",
    n: 4,
    project: pApp.id,
    title: "Slow prepare",
    goal: "Prepare work",
    state: "planning",
    round: 1,
    at: Date.now() - 10 * 60_000,
    help: { state: "looking", n: 1, reasons: [], total: 0, case: prepCase },
  } as Quest)
  const wakePrep = mkWake(qPrep, 1)
  const countPrep = store.all("quest").length
  assert.equal(stuck.applyWakeAnswer(pApp, wakePrep, { fix: { do: "ichor", text: "Prepare stalled in Ichor" } }).ok, true)
  assert.equal(store.all("quest").length, countPrep)
  assert.equal(store.get("quest", qPrep.id)?.help?.state, "asked")
  assert.equal(store.get("quest", qPrep.id)?.help?.case?.key, prepCase.key)

  // 3. Twice case do:"ichor" with mustAsk: zero new quests, keeps case held, asks owner.
  const twiceCase: QuestHelpCase = {
    what: "twice",
    key: "leader:1",
    step: "leader",
    since: Date.now() - 60_000,
    line: "stopped twice without a result (answer, answer)",
    reasons: ["bad json", "bad json"],
    causes: ["answer", "answer"],
    run: mkRun("thr-tw", Date.now() - 60_000),
  }
  const qTwice = store.save("quest", {
    id: "q-no-urg-twice",
    n: 5,
    project: pApp.id,
    title: "Twice failed leader",
    goal: "Plan twice",
    state: "planning",
    round: 1,
    at: Date.now() - 120_000,
    help: { state: "looking", n: 1, reasons: [], total: 0, mustAsk: true, case: twiceCase },
  } as Quest)
  const wakeTwice = mkWake(qTwice, 1)
  const countTwice = store.all("quest").length
  const resTwice = stuck.applyWakeAnswer(pApp, wakeTwice, {
    fix: { do: "ichor", text: `Ichor stripped JSON with ${secret}` },
    reply: "Opened an urgent quest.",
  })
  assert.equal(resTwice.ok, true)
  assert.equal(store.all("quest").length, countTwice, "twice do:ichor must create zero new quests")
  const afterTwice = store.get("quest", qTwice.id)!
  assert.equal(afterTwice.help?.state, "asked")
  assert.equal(afterTwice.help?.case?.key, twiceCase.key)
  assert.match(afterTwice.help!.question!, /Try this step again\? Yes or no\./)
  const chatTwice = store.get("message", stuck.fixChatId(qTwice.id, 1))!
  assert.equal(chatTwice.asks, true)
  assert.ok(chatTwice.text.includes("Ichor stripped JSON"))
  assert.ok(!chatTwice.text.includes(secret))
  assert.ok(!/Opened an urgent quest/i.test(chatTwice.text))

  // 4. Prompts & diagnostic files never offer "ichor" as an action.
  assert.ok(!prompts.FIX.includes('"ichor"'))
  assert.ok(prompts.FIX.includes("repair|smaller|model|wait|ask"))
  for (const [qCase, wNote, label] of [
    [qSlow, wakeSlow, "slow plan"],
    [qPrep, wakePrep, "slow prepare"],
    [qTwice, wakeTwice, "twice leader"],
  ] as const) {
    // Temporarily ensure non-mustAsk to inspect full decision list.
    store.save("quest", { ...qCase, help: { ...qCase.help!, state: "looking", mustAsk: undefined } })
    store.save("message", wNote)
    const noteText = stuck.formatWakeNote(wNote, "/tmp/wake")
    assert.ok(!/\bichor\b/i.test(noteText.split("\n")[1] ?? ""), `${label} wake note still offers ichor: ${noteText}`)
    const files = await stuck.buildWakeFiles(pApp, store.get("quest", qCase.id)!, wNote.id, { skipRemote: true })
    const startMd = files.find(f => f.rel === "00-start.md")!.content
    assert.ok(!/Allowed decisions:.*\bichor\b/i.test(startMd), `${label} 00-start.md still offers ichor:\n${startMd}`)
    assert.match(startMd, /Automatic "ichor" quests are disabled/)
    if (label === "slow prepare") {
      const nowMd = files.find(f => f.rel === "now.md")!.content
      assert.ok(!/\bichor\b/i.test(nowMd), `prepare now.md still offers ichor:\n${nowMd}`)
    }
  }

  // 5. Pre-existing persisted forIchor waits still behave safely in stuckTick (resume on delivered, ask on stopped).
  const qUrgDone = store.save("quest", {
    id: "q-urg-done",
    n: 10,
    project: pIchor.id,
    title: "Urgent: old fault",
    goal: "Old",
    state: "delivered",
    round: 1,
    fault: "q-wait-done",
    at: Date.now() - 50_000,
  } as Quest)
  const qWaitDone = store.save("quest", {
    id: "q-wait-done",
    n: 11,
    project: pApp.id,
    title: "Waiting for delivered fault",
    goal: "Resume",
    state: "stuck",
    round: 1,
    at: Date.now() - 50_000,
    help: { state: "waiting", n: 1, reasons: [], total: 1, after: qUrgDone.n, afterId: qUrgDone.id, forIchor: true },
  } as Quest)
  stuck.stuckTick(qWaitDone)
  assert.notEqual(store.get("quest", qWaitDone.id)?.state, "stuck", "delivered persisted forIchor wait must resume owner quest")

  const qUrgStopped = store.save("quest", {
    id: "q-urg-stopped",
    n: 12,
    project: pIchor.id,
    title: "Urgent: stopped fault",
    goal: "Old",
    state: "stopped",
    round: 1,
    fault: "q-wait-stopped",
    at: Date.now() - 50_000,
  } as Quest)
  const qWaitStopped = store.save("quest", {
    id: "q-wait-stopped",
    n: 13,
    project: pApp.id,
    title: "Waiting for stopped fault",
    goal: "Ask",
    state: "stuck",
    round: 1,
    at: Date.now() - 50_000,
    help: { state: "waiting", n: 1, reasons: [], total: 1, after: qUrgStopped.n, afterId: qUrgStopped.id, forIchor: true },
  } as Quest)
  const countBeforeStop = store.all("quest").length
  stuck.stuckTick(qWaitStopped)
  assert.equal(store.all("quest").length, countBeforeStop, "stopped persisted forIchor wait must not post a new quest")
  assert.equal(store.get("quest", qWaitStopped.id)?.help?.state, "asked")

  console.log("PASS deploy/tests/stuck-no-urgent.ts")
} finally {
  rmSync(home, { recursive: true, force: true })
}
