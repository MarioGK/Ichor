/**
 * Unit tests for src/additions.ts, add() follow-up campaign inheritance,
 * act(say) routing through the God, and the questAdditions UI helper.
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-additions-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp

let code = 0
try {
  const { campaignName, sortsThroughGod } = await import("../../src/additions.ts")
  const quests = await import("../../src/quests.ts")
  const store = await import("../../src/store.ts")
  const { questAdditions } = await import("../../src/web/quest.tsx")
  type Message = import("../../src/types.ts").Message
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest

  const proj: Project = {
    id: "p-camp",
    name: "Ichor",
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  }
  store.save("project", proj)

  const plainQuest: Quest = {
    id: "q-plain",
    n: 10,
    project: proj.id,
    title: "Normal quest",
    goal: "Normal goal",
    words: ["First word", "Second word"],
    state: "planning",
    round: 1,
    at: Date.now(),
  }

  // sortsThroughGod, campaignName, add() follow-up campaign inheritance, act(say) routing, and questAdditions UI helper
  need(campaignName("  Monthly   invoices \n") === "Monthly invoices", "campaignName must normalize whitespace")
  need(campaignName("") === "Campaign", "empty campaignName must fall back to Campaign")

  for (const st of ["working", "judging", "push?"] as const) {
    need(sortsThroughGod({ state: st }), `sortsThroughGod must be true for ${st}`)
    need(sortsThroughGod({ state: "paused", before: st }), `sortsThroughGod must be true for paused from ${st}`)
  }
  for (const st of ["posted", "planning", "asking", "stuck", "pushing", "going", "delivered", "stopped"] as const) {
    need(!sortsThroughGod({ state: st }), `sortsThroughGod must be false for ${st}`)
  }
  for (const before of ["posted", "planning", "asking"] as const) {
    need(!sortsThroughGod({ state: "paused", before }), `sortsThroughGod must be false for paused from ${before}`)
  }

  // add() follow-up joins campaign when delivered/stopped quest has one, and stays plain when it does not.
  const delCamp = store.save("quest", {
    ...plainQuest, id: "q-del-camp", n: 101, state: "delivered",
    campaign: { id: "camp-follow", name: "Billing", order: 1 },
  })
  const fCamp = quests.add(delCamp, "Also add PDF export")
  need(fCamp.id !== delCamp.id && fCamp.campaign?.id === "camp-follow" && fCamp.campaign.name === "Billing" && fCamp.campaign.order === 2,
    `Follow-up from delivered campaign quest must join campaign at order 2: ${JSON.stringify(fCamp.campaign)}`)

  const stopCamp = store.save("quest", {
    ...plainQuest, id: "q-stop-camp", n: 102, state: "stopped",
    campaign: { id: "camp-follow", name: "Billing", order: 2 },
  })
  const fStop = quests.add(stopCamp, "Retry billing with simpler flow")
  need(fStop.campaign?.id === "camp-follow" && fStop.campaign.order === 3,
    `Follow-up from stopped campaign quest must get next free order 3: ${JSON.stringify(fStop.campaign)}`)

  const delPlain = store.save("quest", { ...plainQuest, id: "q-del-plain", n: 103, state: "delivered", campaign: undefined })
  const fPlain = quests.add(delPlain, "Follow-up without campaign")
  need(!fPlain.campaign, `Follow-up from non-campaign quest must not invent a campaign: ${JSON.stringify(fPlain.campaign)}`)

  // act(say) routes working/judging/push?/paused-from-working through wish() with Message.about, while planning/asking/stuck call add() directly.
  const ownerUser = store.save("user", { id: "u-camp-owner", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
  const qWorkAct = store.save("quest", { ...plainQuest, id: "q-act-work", n: 104, state: "working", words: ["Original"] })
  const actRes = quests.act(qWorkAct, "say", "New topic from quest page", ownerUser.id)
  need(!!actRes?.note, "act(say) on working quest must return { note }")
  const actMsg = store.get("message", actRes!.note!)
  need(actMsg && actMsg.about === qWorkAct.id && actMsg.note === "open" && actMsg.by === ownerUser.id && actMsg.text === "New topic from quest page",
    `act(say) must create open note with about=quest.id and writer: ${JSON.stringify(actMsg)}`)
  need(store.get("quest", qWorkAct.id)!.words?.length === 1, "act(say) on working quest must not mutate quest.words directly")

  const qPausedWork = store.save("quest", { ...plainQuest, id: "q-act-pw", n: 105, state: "paused", before: "judging", words: ["Orig"] })
  const actPausedRes = quests.act(qPausedWork, "say", "Addition while paused from judging", ownerUser.id)
  need(!!actPausedRes?.note && store.get("message", actPausedRes!.note!)?.about === qPausedWork.id,
    "act(say) on quest paused from judging must create note with about")

  const qPlanAct = store.save("quest", { ...plainQuest, id: "q-act-plan", n: 106, state: "planning", words: ["Orig"] })
  const actPlanRes = quests.act(qPlanAct, "say", "Clarify during planning", ownerUser.id)
  need(!actPlanRes?.note && store.get("quest", qPlanAct.id)!.words?.includes("Clarify during planning"),
    "act(say) during planning must keep direct add()")

  // questAdditions UI helper: sorting -> shows line; became next quest -> links to next quest; steered into same quest -> hidden.
  const qNextTarget: Quest = { ...plainQuest, id: "q-ui-next", n: 202, title: "Slack overdue alerts" }
  const uiMsgs: Message[] = [
    { id: "m-sort", project: proj.id, from: "you", text: "Add webhook retries", about: qWorkAct.id, note: "open", at: 100 },
    { id: "m-next", project: proj.id, from: "you", text: "Add Slack overdue alerts", about: qWorkAct.id, note: "done", became: { kind: "quest", quest: qNextTarget.id }, quest: qNextTarget.id, at: 200 },
    { id: "m-same", project: proj.id, from: "you", text: "Use UTF-8 BOM", about: qWorkAct.id, note: "done", became: { kind: "steer", quest: qWorkAct.id }, quest: qWorkAct.id, at: 300 },
  ]
  const rows = questAdditions(qWorkAct, uiMsgs, [qWorkAct, qNextTarget], undefined, ["Add webhook retries", "Fresh optimistic addition"])
  need(rows.length === 3, `Expected 3 visible addition rows (1 open, 1 next, 1 unique pending), got ${JSON.stringify(rows)}`)
  need(rows[0]!.kind === "sorting" && rows[0]!.text === "Add webhook retries", "Open addition must show sorting line")
  need(rows[1]!.kind === "next" && rows[1]!.quest?.id === qNextTarget.id && rows[1]!.href?.includes(qNextTarget.id),
    `Next-quest addition must link to target quest: ${JSON.stringify(rows[1])}`)
  need(rows[2]!.kind === "sorting" && rows[2]!.text === "Fresh optimistic addition", "Pending optimistic addition must show immediately and dedupe against live message")
  need(!rows.some(r => r.text === "Use UTF-8 BOM"), "Addition steered into this quest must disappear")

  console.log("All additions checks passed.")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
