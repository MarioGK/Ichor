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
  const { campaignName, nextCampaign, sortsThroughGod } = await import("../../src/additions.ts")
  const god = await import("../../src/god.ts")
  const quests = await import("../../src/quests.ts")
  const same = await import("../../src/same.ts")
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

  // add() 4th argument { by, change } preserved alongside campaign inheritance.
  const delWithBy = store.save("quest", {
    ...plainQuest, id: "q-del-by", n: 107, state: "delivered",
    campaign: { id: "camp-follow", name: "Billing", order: 3 },
  })
  const fWithBy = quests.add(delWithBy, "Include credit notes", undefined, { by: ownerUser.id })
  need(fWithBy.by === ownerUser.id && fWithBy.campaign?.id === "camp-follow" && fWithBy.campaign.order === 4,
    `Follow-up add() must keep 4th arg by and campaign order 4: ${JSON.stringify(fWithBy)}`)

  const openWithBy = store.save("quest", { ...plainQuest, id: "q-open-by", n: 108, state: "planning", words: ["Base"] })
  const afterBy = quests.add(openWithBy, "Use dark borders", undefined, { by: ownerUser.id, change: "Dark borders" })
  need(afterBy.events?.at(-1)?.what === "added" && afterBy.events.at(-1)?.who === ownerUser.id,
    `Open add() must record 4th arg who in event: ${JSON.stringify(afterBy.events)}`)

  // nextCampaign pure helper: active starts campaign 1->2, existing increments, ended without campaign stays plain.
  {
    const activePlain: Quest = { ...plainQuest, id: "q-nc-1", n: 301, title: "Invoices CSV", state: "working", campaign: undefined }
    const r1 = nextCampaign(activePlain, [activePlain], () => "camp-new")
    need(r1?.baseCampaign?.id === "camp-new" && r1.baseCampaign.order === 1 && r1.next.id === "camp-new" && r1.next.order === 2,
      `nextCampaign on active plain quest must create order 1 and 2: ${JSON.stringify(r1)}`)
    const endedPlain: Quest = { ...activePlain, state: "delivered" }
    need(nextCampaign(endedPlain, [endedPlain], () => "camp-nope") === undefined,
      "nextCampaign on delivered plain quest must not invent a campaign")
    const endedCamp: Quest = { ...activePlain, state: "stopped", campaign: { id: "camp-ex", name: "Invoices CSV", order: 1 } }
    const r3 = nextCampaign(endedCamp, [endedCamp], () => "unused")
    need(!r3?.baseCampaign && r3?.next.id === "camp-ex" && r3.next.order === 2,
      `nextCampaign on stopped campaign quest must continue at order 2: ${JSON.stringify(r3)}`)
  }

  // same.ts integration: nearLines includes Message.about, improve() on late quest creates campaign 1->2,
  // god.apply() puts new quest from about / re.quest / notes[].quest / Builds-on into the same campaign,
  // and postNear() preserves Held.chain without tagging unrelated twin quests.
  {
    const p2 = store.save("project", { ...proj, id: "p-same-camp", name: "SameCamp" })
    const qLate = store.save("quest", { ...plainQuest, id: "q-late-1", n: 401, project: p2.id, title: "Invoice export", goal: "Export CSV.", state: "pushing" })
    const aboutNote = god.wish(p2, { text: "Add Slack alerts for overdue bills.", by: ownerUser.id, about: qLate.id })
    const lines = same.nearLines(p2, [aboutNote])
    need(lines.some(l => l.startsWith(`${qLate.n}. Invoice export [nearly live`)),
      `nearLines must include Message.about quest even with different words: ${JSON.stringify(lines)}`)

    const nextFromLate = same.improve(qLate, { text: "Include tax column", change: "Add tax column", by: ownerUser.id })
    const qLateNow = store.get("quest", qLate.id)!
    need(nextFromLate.id !== qLate.id && qLateNow.campaign?.order === 1 && nextFromLate.campaign?.id === qLateNow.campaign.id && nextFromLate.campaign.order === 2,
      `improve() on late quest must create campaign order 1 and 2: qLate=${JSON.stringify(qLateNow.campaign)} next=${JSON.stringify(nextFromLate.campaign)}`)

    const qRun = store.save("quest", { ...plainQuest, id: "q-run-1", n: 410, project: p2.id, title: "CSV export", goal: "Export CSV.", state: "working" })
    const mAbout = god.wish(p2, { text: "Build webhook retry log", by: ownerUser.id, about: qRun.id })
    const run = { server: "local", thread: "t-add-1", link: "", model: "m", started: Date.now() }
    god.apply(p2, [mAbout], {
      reply: "Opened as next quest.",
      asks: false,
      notes: [{ id: mAbout.id.slice(-6), became: "quest" }],
      quests: [{ title: "Webhook retry log", goal: "Show failed webhooks and retry.", notes: [mAbout.id.slice(-6)] }],
    }, run)
    const qRunNow = store.get("quest", qRun.id)!
    const qNext = store.all("quest").find(q => q.project === p2.id && q.title === "Webhook retry log")
    need(qRunNow.campaign?.order === 1 && qNext?.campaign?.id === qRunNow.campaign.id && qNext.campaign.order === 2,
      `god.apply() new quest from Message.about must join campaign: qRun=${JSON.stringify(qRunNow.campaign)} qNext=${JSON.stringify(qNext?.campaign)}`)

    // An additive reply refines the open quest even if the God proposes a new one.
    function reply(text: string, title: string, goal: string) {
      const m = god.wish(p2, { text, by: ownerUser.id, re: { quest: qRun.id, from: "god", text: "CSV export" } })
      god.apply(p2, [m], {
        reply: "Opened.",
        asks: false,
        notes: [{ id: m.id.slice(-6), became: "quest" }],
        quests: [{ title, goal, notes: [m.id.slice(-6)] }],
      }, { ...run, thread: "t-add-" + m.id, started: Date.now() })
      return store.get("message", m.id)!.became
    }
    const added = reply("Also export timestamps", "Timestamp export", "Export timestamps.")
    need(added?.kind === "steer" && added.quest === qRun.id && !store.all("quest").some(q => q.title === "Timestamp export"),
      "An additive reply must stay on the open quest.")

    // A separate quest requested by reply (m.re.quest) joins the campaign at order 3.
    const separate = reply("Create a separate quest to export audit trail", "Audit trail export", "Export audit trail.")
    const qReplyNext = store.all("quest").find(q => q.project === p2.id && q.title === "Audit trail export")
    need(separate?.kind === "quest" && separate.quest === qReplyNext?.id && qReplyNext?.campaign?.id === qRunNow.campaign!.id && qReplyNext.campaign.order === 3,
      `god.apply() new quest from m.re.quest must join campaign at order 3: ${JSON.stringify(qReplyNext?.campaign)}`)

    // Unrelated quest posted via postNear without Held.chain must NOT get a campaign.
    const qOther = store.save("quest", { ...plainQuest, id: "q-other-1", n: 420, project: p2.id, title: "Settings tabs", goal: "Tabs in settings.", state: "working" })
    const unrelated = same.postNear(p2, { title: "Download all data as zip", goal: "Zip download button.", words: ["zip"], notes: ["n-unrel"], near: qOther.n }, "Exports data instead of tabs.")
    need(!unrelated.campaign && !store.get("quest", qOther.id)?.campaign,
      `Unrelated postNear without chain must not create a campaign: ${JSON.stringify(unrelated.campaign)}`)

    // Linked quest posted via postNear WITH Held.chain joins the linked quest's campaign.
    const linked = same.postNear(p2, { title: "Settings audit log", goal: "Audit log for settings.", words: ["audit"], notes: ["n-linked"], near: qOther.n, chain: qOther.id }, "Separate topic.")
    const qOtherNow = store.get("quest", qOther.id)!
    need(qOtherNow.campaign?.order === 1 && linked.campaign?.id === qOtherNow.campaign.id && linked.campaign.order === 2,
      `Linked postNear with Held.chain must join campaign: qOther=${JSON.stringify(qOtherNow.campaign)} linked=${JSON.stringify(linked.campaign)}`)
  }

  // questAdditions UI helper: sorting -> shows line; became next quest -> links to next quest; steered into same quest -> hidden.
  const qNextTarget: Quest = { ...plainQuest, id: "q-ui-next", n: 202, title: "Slack overdue alerts" }
  const uiMsgs: Message[] = [
    { id: "m-sort", project: proj.id, from: "you", text: "Add webhook retries", about: qWorkAct.id, note: "open", at: 100 },
    { id: "m-next", project: proj.id, from: "you", text: "Add Slack overdue alerts", about: qWorkAct.id, note: "done", became: { kind: "quest", quest: qNextTarget.id }, quest: qNextTarget.id, at: 200 },
    { id: "m-same", project: proj.id, from: "you", text: "Use UTF-8 BOM", about: qWorkAct.id, note: "done", became: { kind: "steer", quest: qWorkAct.id }, quest: qWorkAct.id, at: 300 },
  ]
  const rows = questAdditions(qWorkAct, uiMsgs, [qWorkAct, qNextTarget], ["Add webhook retries", "Fresh optimistic addition"])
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
