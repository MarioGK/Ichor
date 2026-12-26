/**
 * Tests atlasModel() and modelKey() over deploy/made-up.ts plus explicit cases:
 * - every QuestState (posted, planning, asking, working, judging, pushing, push?, going, delivered, stopped, stuck, paused)
 * - wants (needs-model), working behind (waiting vs anyway), archived project
 * - campaign present (sorted by order, quests sorted by n) and absent (lone quests ordered by n)
 * - hero set only while quest is at work and leader exists
 * - say() called identically to board.tsx (ask, live, archived, title, now) and sub === badge(q)
 * - wishes: sending, open (With the God), failed message / refused outbox (Not answered), deduped by id, gone when turned into a quest
 * - lone ordering: lone quests by n then wishes by time (so a new quest takes its wish's slot)
 * - links from q.behind of non-delivered, non-stopped quests
 * - screen-reader reading list order: needs, stuck, running, waiting, planned, finished
 * - modelKey stability across live ticks and non-visual updates, sensitivity to visual changes
 * - purity: src/web/atlas/model.ts has no React imports and no browser globals
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { eta, needsYou, say, usual } from "../../src/status.ts"
import type { Message, Project, Quest } from "../../src/types.ts"
import { layoutAtlas } from "../../src/web/atlas/layout.ts"
import { angelCopy, atlasModel, modelKey } from "../../src/web/atlas/model.ts"
import type { OutboxItem } from "../../src/web/outbox.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// 0. Static purity check: no React imports or browser globals in model.ts
{
  const src = readFileSync(join(import.meta.dir, "../../src/web/atlas/model.ts"), "utf8")
  need(!/from\s+["']react["']/.test(src), "model.ts must not import react")
  need(/import\s+type\s+\{[^}]*OutboxItem[^}]*\}\s+from\s+["']\.\.\/outbox\.ts["']/.test(src), "model.ts must import OutboxItem with import type")
  for (const banned of ["window", "document", "localStorage", "sessionStorage", "navigator", "HTMLElement", "requestAnimationFrame"]) {
    need(!new RegExp(`\\b${banned}\\b`).test(src), `model.ts must not reference browser global ${banned}`)
  }
}

// 1. Run atlasModel on deploy/made-up.ts covering every QuestState, wants, behind, etc.
{
  const m = atlasModel({
    project,
    quests,
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })

  // Stopped quest must NOT be on the map
  need(!m.byId[byKey.stopped!.id], "stopped quest must not appear in atlasModel")
  need(!m.places.some(p => p.id === byKey.stopped!.id), "stopped quest must not appear in places")
  need(!m.list.some(e => e.id === byKey.stopped!.id), "stopped quest must not appear in list")

  // Every non-stopped quest of project appears exactly once
  const expectedCount = quests.filter(q => q.state !== "stopped").length
  need(m.places.length === expectedCount, `expected ${expectedCount} map places, got ${m.places.length}`)
  need(m.list.length === expectedCount, `expected ${expectedCount} list entries, got ${m.list.length}`)

  // Citadel counts: 7 delivered (6 normal + 1 legacy), 14 stuck (7 explicit + 7 legacy)
  const expectedDelivered = quests.filter(q => q.state === "delivered").length
  const expectedStuck = quests.filter(q => q.state === "stuck").length
  need(m.citadel.delivered === expectedDelivered, `citadel.delivered expected ${expectedDelivered}, got ${m.citadel.delivered}`)
  need(m.citadel.stuck === expectedStuck, `citadel.stuck expected ${expectedStuck}, got ${m.citadel.stuck}`)

  const expectedUsual = usual(quests, tasks, project.id, { live: !!project.live })

  // Verify exact state mappings and eta() parity for every QuestState and special modifier
  const checkState = (key: string, expected: string, expectedHero?: string) => {
    const q = byKey[key]!
    const p = m.places.find(x => x.id === q.id)!
    need(p, `missing place for ${key} (${q.id})`)
    need(p.state === expected, `${key}: expected state ${expected}, got ${p.state}`)
    need(p.needs === needsYou(q), `${key}: needs mismatch (${p.needs} vs ${needsYou(q)})`)
    need(p.sub.length > 0 && !/\bjudg/i.test(p.sub), `${key}: sub "${p.sub}" must be non-empty and never say Judge/Judging`)
    need(p.hero === expectedHero, `${key}: hero expected ${expectedHero ?? "undefined"}, got ${p.hero ?? "undefined"}`)

    const d = m.byId[q.id]!
    need(d.kind === "quest", `${key}: detail kind must be quest`)
    const qTasks = tasks.filter(t => t.quest === q.id)
    const rawSay = say(q, qTasks, {
      ask: project.push === "ask",
      live: !!project.live,
      archived: !!project.archived,
      title: titleOf,
      now: NOW,
    })
    const expectedSay = {
      ...rawSay,
      now: angelCopy(rawSay.now),
      next: angelCopy(rawSay.next),
      you: angelCopy(rawSay.you),
    }
    need(JSON.stringify(d.status) === JSON.stringify(expectedSay), `${key}: say() mismatch`)

    const expectedEta = eta(q, qTasks, expectedUsual, { now: NOW, live: !!project.live, archived: !!project.archived })
    need(JSON.stringify(d.eta) === JSON.stringify(expectedEta), `${key}: eta() mismatch`)
    if (expectedEta?.short) {
      need(p.sub.includes(expectedEta.short), `${key}: label sub "${p.sub}" must include eta.short "${expectedEta.short}"`)
    }
    const listEntry = m.list.find(e => e.id === q.id)!
    if (expectedEta) {
      need(listEntry.summary.includes(expectedEta.text), `${key}: list summary missing eta.text`)
      if (expectedEta.longer) need(listEntry.summary.includes(expectedEta.longer), `${key}: list summary missing eta.longer`)
    }
  }

  checkState("delivered", "live", undefined)
  checkState("posted", "planned", undefined)
  checkState("planning", "building", "lead-sable")
  checkState("asking", "needs-plan", undefined)
  checkState("working_tasks", "building", "lead-sable")
  checkState("working_behind", "waiting", undefined)
  checkState("working_wants", "needs-model", undefined)
  checkState("working_wants_none_free", "needs-model", undefined)
  checkState("judging", "judging", "lead-bramble")
  checkState("judging_round2", "judging", "lead-sable")
  checkState("judging_short", "judging", "lead-kestrel")
  checkState("push_ask", "needs-live", undefined)
  checkState("pushing", "building", "lead-kestrel")
  checkState("going", "building", "lead-vesper")
  checkState("paused_working", "waiting", undefined)
  checkState("stuck_rounds", "stuck", undefined)

  // working with behind AND anyway === true -> building (not waiting!)
  {
    const qAnyway: Quest = { ...byKey.working_behind!, id: "q-anyway", n: 99, anyway: true, hero: "lead-sable" }
    const m2 = atlasModel({ project, quests: [byKey.working_tasks!, qAnyway], tasks, messages: [], sending: [], leaders, now: NOW })
    const p = m2.places.find(x => x.id === "q-anyway")!
    need(p.state === "building", `working with behind+anyway must be building, got ${p.state}`)
    need(p.hero === "lead-sable", `working with behind+anyway must show hero`)
  }

  // Links from q.behind of non-delivered, non-stopped quests
  need(
    m.links.some(l => l.from === byKey.working_tasks!.id && l.to === byKey.working_behind!.id),
    "missing link q14 -> q21 from behind",
  )
  need(
    m.links.some(l => l.from === byKey.long_title!.id && l.to === byKey.working_behind_long!.id),
    "missing link q22 -> q23 from behind",
  )

  // Screen-reader reading list order: needs -> stuck -> running -> waiting -> planned -> finished
  const order = ["needs", "stuck", "running", "waiting", "planned", "finished"]
  let lastRank = -1
  for (const entry of m.list) {
    const r = order.indexOf(entry.group)
    need(r >= lastRank, `list out of reading order at ${entry.id} (${entry.group})`)
    lastRank = r
  }

  // Feeds cleanly into layoutAtlas()!
  const laid = layoutAtlas({ width: 390, height: 560, campaigns: m.campaigns, places: m.places, links: m.links })
  need(laid.places.length > 0 && laid.labels.length > 0, "made-up atlasModel should lay out cleanly")
}

// 2. Archived project: needs is always false, heroes hidden, stuck quests land in "stuck" list group
{
  const archivedProject: Project = { ...project, archived: NOW - 1000 }
  const m = atlasModel({
    project: archivedProject,
    quests: [byKey.asking!, byKey.stuck_rounds!, byKey.working_tasks!, byKey.working_wants!, byKey.delivered!],
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  need(m.needs.length === 0, `archived project must have 0 needs, got ${m.needs.length}`)
  for (const p of m.places) {
    need(!p.needs, `archived place ${p.id} must have needs=false`)
    need(!p.hero, `archived place ${p.id} must have hero=undefined`)
  }
  const stuckEntry = m.list.find(e => e.id === byKey.stuck_rounds!.id)!
  need(stuckEntry.group === "stuck", `archived stuck quest should be in "stuck" group, got ${stuckEntry.group}`)
  need(m.byId[byKey.asking!.id]!.kind === "quest" && (m.byId[byKey.asking!.id] as { status: { needs: boolean } }).status.needs === false, "archived say() must have needs=false")
}

// 3. Campaigns present (sorted by order, quests ordered by n) vs lone places
{
  const qCampB2: Quest = { ...byKey.working_tasks!, id: "q-b2", n: 12, campaign: { id: "camp-b", name: "Beta", order: 2 } }
  const qCampB1: Quest = { ...byKey.delivered!, id: "q-b1", n: 4, campaign: { id: "camp-b", name: "Beta", order: 2 } }
  const qCampA2: Quest = { ...byKey.posted!, id: "q-a2", n: 9, campaign: { id: "camp-a", name: "Alpha", order: 1 } }
  const qCampA1: Quest = { ...byKey.delivered_1!, id: "q-a1", n: 2, campaign: { id: "camp-a", name: "Alpha", order: 1 } }
  const qLone2: Quest = { ...byKey.asking!, id: "q-l2", n: 15 }
  const qLone1: Quest = { ...byKey.judging!, id: "q-l1", n: 5 }

  const m = atlasModel({
    project,
    quests: [qCampB2, qLone2, qCampA2, qCampB1, qLone1, qCampA1],
    tasks: [],
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  need(m.campaigns.map(c => c.id).join(",") === "camp-a,camp-b", `campaigns must be sorted by order: got ${m.campaigns.map(c => c.id).join(",")}`)
  const ids = m.places.map(p => p.id)
  need(ids.join(",") === "q-a1,q-a2,q-b1,q-b2,q-l1,q-l2", `unexpected place order: ${ids.join(",")}`)
}

// 4. Wishes: sending, open (With the God), failed message, refused outbox, dedupe by id, removed when turned into quest, and lone slot order
{
  const msgOpen: Message = {
    id: "000000000000000000000001",
    project: project.id,
    from: "you",
    text: "Add dark contrast mode to the reading view for late night sessions",
    at: NOW - 30_000,
    note: "open",
  }
  const msgFailed: Message = {
    id: "000000000000000000000002",
    project: project.id,
    from: "you",
    text: "Try building a bookmark export tool",
    at: NOW - 20_000,
    note: "open",
    state: "failed",
  }
  const msgDone: Message = {
    id: "000000000000000000000003",
    project: project.id,
    from: "you",
    text: "Already turned into quest",
    at: NOW - 40_000,
    note: "done",
    became: { kind: "quest", quest: "q-from-note" },
  }
  const msgGod: Message = {
    id: "000000000000000000000004",
    project: project.id,
    from: "god",
    text: "Working on it",
    at: NOW - 15_000,
    note: "open",
  }
  const msgOtherProject: Message = {
    id: "000000000000000000000005",
    project: "other-proj",
    from: "you",
    text: "Belongs elsewhere",
    at: NOW - 10_000,
    note: "open",
  }
  // Duplicate id in sending + messages (must appear ONCE, using server message state!)
  const outDup: OutboxItem = {
    id: msgOpen.id,
    person: "owner",
    chat: project.id,
    target: { project: project.id },
    text: msgOpen.text,
    at: msgOpen.at,
  }
  const outSending: OutboxItem = {
    id: "000000000000000000000006",
    person: "owner",
    chat: project.id,
    target: { project: project.id },
    text: "Make buttons bigger on mobile",
    at: NOW - 5_000,
  }
  const outRefused: OutboxItem = {
    id: "000000000000000000000007",
    person: "owner",
    chat: project.id,
    target: { project: project.id },
    text: "Refused wish message",
    at: NOW - 2_000,
    wrong: "Workspace is archived.",
  }

  const qLone1: Quest = { ...byKey.delivered_1!, id: "q-lone-1", n: 1 }
  const qLone2: Quest = { ...byKey.working_tasks!, id: "q-lone-2", n: 2 }

  const before = atlasModel({
    project,
    quests: [qLone2, qLone1],
    tasks: [],
    messages: [msgOpen, msgFailed, msgDone, msgGod, msgOtherProject],
    sending: [outDup, outSending, outRefused],
    leaders,
    now: NOW,
  })

  // Check exact wish places & order: lone quests by n (q-lone-1, q-lone-2), then wishes by time (01, 02, 06, 07)
  const expectedOrder = [
    "q-lone-1",
    "q-lone-2",
    `wish-${msgOpen.id}`,
    `wish-${msgFailed.id}`,
    `wish-${outSending.id}`,
    `wish-${outRefused.id}`,
  ]
  need(before.places.map(p => p.id).join(",") === expectedOrder.join(","), `wish order mismatch: ${before.places.map(p => p.id).join(",")}`)

  const wOpen = before.byId[`wish-${msgOpen.id}`]!
  const wFailed = before.byId[`wish-${msgFailed.id}`]!
  const wSend = before.byId[`wish-${outSending.id}`]!
  const wRefused = before.byId[`wish-${outRefused.id}`]!
  need(wOpen.kind === "wish" && wOpen.sub === "With the God" && wOpen.state === "unknown" && wOpen.text === msgOpen.text, "open wish mismatch")
  need(wFailed.kind === "wish" && wFailed.sub === "Not answered" && wFailed.failed, "failed message wish mismatch")
  need(wSend.kind === "wish" && wSend.sub === "Sending" && !wSend.failed, "sending outbox wish mismatch")
  need(wRefused.kind === "wish" && wRefused.sub === "Not answered" && wRefused.failed && wRefused.wrong === "Workspace is archived.", "refused outbox wish mismatch")

  // When msgOpen becomes quest 3 (via q.notes OR note='done'), its wish disappears and quest 3 takes index 2 (the exact same lone slot!)
  const qFromWish: Quest = {
    ...byKey.posted!,
    id: "q-from-wish",
    n: 3,
    title: "Add dark contrast mode",
    notes: [msgOpen.id],
  }
  const after = atlasModel({
    project,
    quests: [qLone1, qLone2, qFromWish],
    tasks: [],
    messages: [{ ...msgOpen, note: "done", became: { kind: "quest", quest: qFromWish.id } }, msgFailed],
    sending: [outDup, outSending, outRefused], // even if outDup still sits in outbox briefly!
    leaders,
    now: NOW,
  })
  need(!after.byId[`wish-${msgOpen.id}`], "wish must disappear once turned into a quest")
  need(after.places[2]!.id === qFromWish.id, `new quest should take index 2 of its wish, got ${after.places[2]!.id}`)

  // Also test stale note='open' when q.notes already claims it
  const afterStale = atlasModel({
    project,
    quests: [qLone1, qLone2, qFromWish],
    tasks: [],
    messages: [msgOpen],
    sending: [],
    leaders,
    now: NOW,
  })
  need(!afterStale.byId[`wish-${msgOpen.id}`], "wish must disappear when q.notes claims its id even if message note is still open")
}

// 5. modelKey: unchanged on non-visual updates (now tick, task text, stopped quest, other project), changes on visual updates
{
  const base = atlasModel({ project, quests: [byKey.working_tasks!, byKey.delivered!], tasks, messages: [], sending: [], leaders, now: NOW })
  const tickLater = atlasModel({ project, quests: [byKey.working_tasks!, byKey.delivered!], tasks, messages: [], sending: [], leaders, now: NOW + 60_000 })
  const withStopped = atlasModel({ project, quests: [byKey.working_tasks!, byKey.delivered!, byKey.stopped!], tasks, messages: [], sending: [], leaders, now: NOW })
  const withDifferentGoal = atlasModel({
    project,
    quests: [{ ...byKey.working_tasks!, goal: "Changed goal only" }, byKey.delivered!],
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  need(base.modelKey === tickLater.modelKey, "modelKey must not change when now ticks")
  need(base.modelKey === withStopped.modelKey, "modelKey must not change when a stopped quest is added")
  need(base.modelKey === withDifferentGoal.modelKey, "modelKey must not change when only non-visual quest goal changes")
  need(base.modelKey === modelKey(base), "modelKey() helper must match model.modelKey")

  // Visual changes MUST change modelKey
  const titleChanged = atlasModel({
    project,
    quests: [{ ...byKey.working_tasks!, title: "Renamed quest" }, byKey.delivered!],
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  const stateChanged = atlasModel({
    project,
    quests: [{ ...byKey.working_tasks!, state: "stuck" }, byKey.delivered!],
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  need(titleChanged.modelKey !== base.modelKey, "modelKey must change when title changes")
  need(stateChanged.modelKey !== base.modelKey, "modelKey must change when state/citadel changes")

  // With >=5 delivered quests, 1-second tick keeps shown label words and modelKey stable,
  // while advancing enough to change eta.short updates both p.sub and modelKey.
  const fullNow = atlasModel({ project, quests, tasks, messages: [], sending: [], leaders, now: NOW })
  const full1s = atlasModel({ project, quests, tasks, messages: [], sending: [], leaders, now: NOW + 1_000 })
  need(fullNow.modelKey === full1s.modelKey, "modelKey must not change on a 1-second tick when shown words stay the same")
  const fullLater = atlasModel({ project, quests, tasks, messages: [], sending: [], leaders, now: NOW + 15 * 60_000 })
  const subNow = fullNow.places.find(p => p.id === byKey.working_tasks!.id)!.sub
  const subLater = fullLater.places.find(p => p.id === byKey.working_tasks!.id)!.sub
  if (subNow !== subLater) {
    need(fullNow.modelKey !== fullLater.modelKey, "modelKey must change when shown ETA words change")
  }
}

// 6. Links must NOT be emitted for delivered or stopped quests
{
  const q1: Quest = { ...byKey.delivered_1!, id: "q-d1", n: 1 }
  const q2: Quest = { ...byKey.working_behind!, id: "q-w2", n: 2, behind: [1] }
  const q3: Quest = { ...byKey.delivered_2!, id: "q-d3", n: 3, behind: [2] }
  const q4: Quest = { ...byKey.stopped!, id: "q-s4", n: 4, behind: [2] }
  const m = atlasModel({ project, quests: [q1, q2, q3, q4], tasks: [], messages: [], sending: [], leaders, now: NOW })
  need(m.links.length === 0, `expected 0 links when endpoints are delivered/stopped, got ${JSON.stringify(m.links)}`)
}

console.log(`All atlas-model checks passed (${quests.length} made-up quests, all QuestStates, wishes, campaigns, archive, links, modelKey).`)
