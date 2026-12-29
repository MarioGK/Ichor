/**
 * SSR checks for the redesigned board, quest card and chat state lines:
 * - every made-up.ts quest renders say()'s now/next/you sentences, StepLine, and at most one main button
 * - all owner actions from the inventory exist in their states (Go, Go live / Update repository,
 *   Try again, Resume, This one first, model choice + Other models, Change something, Add something,
 *   Pause, Stop, Open the quest, thread links, History, Show older)
 * - no raw q.why outside of a closed Details disclosure; no Way/Party/JudgeRounds on cards
 * - nothing of the owner's for a guest (no buttons, links, times, usual, details, leader, models, servers)
 * - board groups in exact order: Needs you (or Waits for the owner), Open notes, Running, Waiting, folded Done
 * - Done combines delivered and stopped newest-first, opens when chosen points inside it, and keeps Show older
 * - chat StateLine uses say() for latest, stored first line for older, and preserves two-line delivery messages
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { eta, line, say, usual } from "../../src/status.ts"
import type { Message, Project, Quest, User } from "../../src/types.ts"
import { buildChainGroups, QuestsView, splitDoneQuests } from "../../src/web/game/board.tsx"
import { StateLine } from "../../src/web/game/chat.tsx"
import { QuestCardView } from "../../src/web/quest.tsx"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function hasText(html: string, text: string): boolean {
  return html.includes(text) || html.includes(escapeHtml(text))
}

function countMatches(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

/** Asserts every quest-details disclosure is closed at first and returns HTML with those blocks removed. */
function stripClosedDetails(html: string, label: string): string {
  need(!/<details class="quest-details"[^>]*\bopen\b/.test(html), `${label}: quest-details must be closed at first`)
  return html.replace(/<details class="quest-details">[\s\S]*?<\/details>/g, "")
}

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

// 1. Render every quest in deploy/made-up.ts as full (board) and small (chat) cards for owner and guest.
for (const q of quests) {
  const qTasks = tasks.filter(t => t.quest === q.id)
  const hero = q.hero ? leaderById.get(q.hero) : undefined
  const ownerStatus = say(q, qTasks, { ask: true, live: project.live, title: titleOf, now: NOW })
  const guestStatus = say(q, qTasks, { guest: true, ask: true, live: project.live, title: titleOf, now: NOW })

  for (const full of [true, false]) {
    const tag = `${q.id}[owner,${full ? "full" : "small"}]`
    const html = renderToStaticMarkup(createElement(QuestCardView, {
      q,
      tasks: qTasks,
      hero,
      project,
      usualMap: usualAll,
      titleOf,
      owner: true,
      full,
      tell: noopTell,
      now: NOW,
    }))

    // Sentences of say(): now, next, you
    need(hasText(html, ownerStatus.now), `${tag}: missing say().now: ${ownerStatus.now}`)
    need(hasText(html, ownerStatus.next), `${tag}: missing say().next: ${ownerStatus.next}`)
    need(hasText(html, ownerStatus.you), `${tag}: missing say().you: ${ownerStatus.you}`)

    // StepLine with all 5 steps and effect anchors
    need(html.includes('<ol class="stepline" data-way=""'), `${tag}: missing StepLine with data-way`)
    need(html.includes('data-way-start=""'), `${tag}: missing data-way-start anchor`)
    need(html.includes('data-goal=""'), `${tag}: missing data-goal anchor`)
    need(html.includes(`data-quest="${q.id}"`), `${tag}: missing data-quest anchor`)
    need(html.includes(`data-state="${q.state}"`), `${tag}: missing data-state anchor`)
    need(html.includes('class="face"'), `${tag}: missing .face anchor for owner`)
    for (const stepLabel of ["Plan", "Build", "Check", "Angel", "Live"]) {
      need(html.includes(`>${stepLabel}<`), `${tag}: missing step ${stepLabel}`)
    }
    if (q.state !== "delivered" && q.state !== "stopped") {
      need(html.includes('aria-current="step"'), `${tag}: open quest missing aria-current="step"`)
    }

    // At most one main button, matching say().act
    const mainButtons = countMatches(html, /data-main-button=""/g)
    need(mainButtons <= 1, `${tag}: found ${mainButtons} main buttons (at most 1 allowed)`)
    if (ownerStatus.act) {
      need(mainButtons === 1, `${tag}: expected 1 main button for ${ownerStatus.act.what}`)
      need(hasText(html, ownerStatus.act.label), `${tag}: main button missing label "${ownerStatus.act.label}"`)
    } else {
      need(mainButtons === 0, `${tag}: expected 0 main buttons, got ${mainButtons}`)
    }

    // Removed duplicate blocks stay off the card
    need(!html.includes('class="way '), `${tag}: Way graph must not render on card`)
    need(!html.includes('class="party-box"'), `${tag}: Party box must not render on card`)
    need(!html.includes('class="rounds"'), `${tag}: JudgeRounds must not render on card`)

    // No raw q.why outside of a closed Details
    const outsideDetails = stripClosedDetails(html, tag)
    if (q.why && q.why.length >= 16) {
      need(!hasText(outsideDetails, q.why), `${tag}: raw q.why leaked outside closed Details: ${q.why}`)
      need(hasText(html, q.why), `${tag}: raw q.why should stay reachable inside closed Details`)
    }

    // Open the quest link always present for owner
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `${tag}: missing quest link`)
    need(html.includes("Open the quest"), `${tag}: missing Open the quest link`)
  }

  // Guest rendering: nothing of the owner's!
  const gTag = `${q.id}[guest]`
  const guestHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q,
    tasks: qTasks,
    hero,
    project,
    usualMap: usualAll,
    titleOf,
    owner: false,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
  need(hasText(guestHtml, guestStatus.now), `${gTag}: missing guest say().now`)
  need(hasText(guestHtml, guestStatus.next), `${gTag}: missing guest say().next`)
  need(hasText(guestHtml, guestStatus.you), `${gTag}: missing guest say().you`)
  need(!guestHtml.includes("<button"), `${gTag}: guest must see no buttons`)
  need(!guestHtml.includes("data-main-button"), `${gTag}: guest must see no main button`)
  need(!guestHtml.includes("Open the quest"), `${gTag}: guest must see no Open the quest link`)
  need(!guestHtml.includes(`#w/${project.id}/quest/`), `${gTag}: guest must see no quest link`)
  need(!guestHtml.includes("quest-details"), `${gTag}: guest must see no Details`)
  need(!guestHtml.includes('class="face"'), `${gTag}: guest must see no Leader sigil`)
  need(!guestHtml.includes('class="step-time"'), `${gTag}: guest must see steps without times`)
  need(!guestHtml.includes("eta-line"), `${gTag}: guest must see no ETA line`)
  need(!guestHtml.includes("Too early to say"), `${gTag}: guest must see no Too early to say`)
  need(!guestHtml.includes('class="age"'), `${gTag}: guest must see no age`)
  need(!guestHtml.includes("Thread"), `${gTag}: guest must see no thread links`)
  need(!guestHtml.includes("Taken for granted") && !guestHtml.includes("What the Angel saw"), `${gTag}: guest must see no owner review lists`)
  if (q.why && q.why.length >= 16) {
    need(!hasText(guestHtml, q.why), `${gTag}: guest leaked raw q.why`)
  }
  for (const leaked of ["anvil", "spark", "quill", "reed", "north", "south", "west"]) {
    need(!guestHtml.toLowerCase().includes(leaked), `${gTag}: guest leaked owner detail "${leaked}"`)
  }
}

// 2. Verify every action from the inventory in its expected state, plus state-specific blocks and usual() silence.
{
  const renderCard = (key: string, over: { full?: boolean; project?: Project; usualMap?: typeof usualAll; hideBuilt?: boolean } = {}) => {
    const q = byKey[key]!
    return renderToStaticMarkup(createElement(QuestCardView, {
      q,
      tasks: tasks.filter(t => t.quest === q.id),
      hero: q.hero ? leaderById.get(q.hero) : undefined,
      project: over.project ?? project,
      usualMap: over.usualMap ?? usualAll,
      titleOf,
      owner: true,
      full: over.full ?? true,
      hideBuilt: over.hideBuilt,
      tell: noopTell,
      now: NOW,
    }))
  }

  // asking: Go, Change something, Reject quest, plan summary, Taken for granted, What can go wrong
  const askHtml = renderCard("asking")
  need(askHtml.includes(">Go<"), "asking: missing Go")
  need(askHtml.includes(">Change something<"), "asking: missing Change something")
  need(askHtml.includes(">Reject quest<"), "asking: missing Reject quest")
  need(askHtml.includes(byKey.asking!.plan!.summary), "asking: missing plan summary")
  need(askHtml.includes("Taken for granted"), "asking: missing Taken for granted")
  need(askHtml.includes("What can go wrong"), "asking: missing What can go wrong")
  const askEta = eta(byKey.asking!, tasks.filter(t => t.quest === byKey.asking!.id), usualAll, { now: NOW, live: !!project.live })!
  need(askEta.known && hasText(askHtml, askEta.text), `asking: missing eta text when >=5 delivered: ${askEta.text}`)
  need(askEta.stepText && hasText(askHtml, askEta.stepText), `asking: missing eta stepText: ${askEta.stepText}`)
  need(!askHtml.includes("usually "), "card must not show old 'usually ' step range")

  // Without >=5 delivered quests, usual() is empty and 'Too early to say' appears (never invented numbers or percentages).
  const askNoUsual = renderCard("asking", { usualMap: {} })
  need(askNoUsual.includes("Too early to say"), "card must show 'Too early to say' when usual() is empty")
  need(!askNoUsual.includes("usually "), "card must not show usual text when usual() is empty")
  need(!askNoUsual.replace(/src="data:image\/svg\+xml[^"]*"/g, "").includes("%"), "card must never invent percentages")

  // push?: Go live (with live), Update repository (without live), proof count above What the Judge saw, Change something, Stop
  const pushLive = renderCard("push_ask")
  need(pushLive.includes(">Go live<"), "push? (live): missing Go live")
  need(pushLive.includes('class="card-proof"'), "push?: missing proof count line")
  need(pushLive.includes("What the Angel saw"), "push?: missing What the Angel saw")
  need(pushLive.indexOf('class="card-proof"') < pushLive.indexOf("What the Angel saw"), "push?: proof count must appear above What the Angel saw")
  need(pushLive.includes(">Change something<") && pushLive.includes(">Stop<"), "push?: missing Change something / Stop")

  const noLiveProject: Project = { ...project, live: undefined }
  const pushNoLive = renderCard("push_ask", { project: noLiveProject })
  need(pushNoLive.includes(">Update repository<"), "push? (no live): missing Update repository")

  // stuck: Try again (main), Change something, Stop, raw why only in closed Details
  const stuckHtml = renderCard("stuck_rounds")
  need(stuckHtml.includes(">Try again<"), "stuck: missing Try again")
  need(stuckHtml.includes(">Change something<") && stuckHtml.includes(">Stop<"), "stuck: missing Change something / Stop")

  // paused: Resume (main), Add something, Stop
  const pausedHtml = renderCard("paused_working")
  need(pausedHtml.includes(">Resume<"), "paused: missing Resume")
  need(pausedHtml.includes(">Add something<") && pausedHtml.includes(">Stop<"), "paused: missing Add something / Stop")

  // stopped: Try again (quiet row, 0 main buttons)
  const stoppedHtml = renderCard("stopped")
  need(stoppedHtml.includes(">Try again<"), "stopped: missing Try again")
  need(countMatches(stoppedHtml, /data-main-button=""/g) === 0, "stopped: must have 0 main buttons")

  // working behind: This one first (main), Add something, Pause, Stop, plain one-line order (no Start anyway on cards)
  const behindHtml = renderCard("working_behind")
  need(behindHtml.includes(">This one first<"), "working_behind: missing This one first")
  need(!behindHtml.includes(">Start anyway<"), "working_behind: Start anyway must not appear on cards")
  need(behindHtml.includes("Comes after quest 14."), "working_behind: missing plain order line")
  need(behindHtml.includes(">Add something<") && behindHtml.includes(">Pause<") && behindHtml.includes(">Stop<"), "working_behind: missing Add something / Pause / Stop")

  // working_wants: model choice main button + Other models selector
  const wantsHtml = renderCard("working_wants")
  need(wantsHtml.includes(">Use Anvil<"), "working_wants: missing main model button")
  need(wantsHtml.includes("Other models") && wantsHtml.includes("mp-limit-trigger"), "working_wants: missing Other models selector")

  // working_wants_none_free: 0 main buttons, Other models selector prominent
  const wantsNoneHtml = renderCard("working_wants_none_free")
  need(countMatches(wantsNoneHtml, /data-main-button=""/g) === 0, "working_wants_none_free: expected 0 main buttons")
  need(wantsNoneHtml.includes("mp-limit-primary") && wantsNoneHtml.includes("Other models"), "working_wants_none_free: Other models selector should be primary when none free")

  // delivered: what was built (and hidden when hideBuilt=true), commit linking into Changes inside closed Details, in-Ichor Open link, never an external T3 Code link
  const delivHtml = renderCard("delivered")
  need(hasText(delivHtml, byKey.delivered!.built!), "delivered: missing built summary")
  need(delivHtml.includes(`href="#w/${project.id}/quest/${byKey.delivered!.id}/changes/quest"`), "delivered: commit in Details must link to Changes view")
  need(delivHtml.includes(`href="#w/${project.id}/quest/${byKey.delivered!.id}/agent/th-q-deliv-6-1"`), "delivered: task agent in Details must link to in-Ichor agent page")
  need(!delivHtml.includes("target=\"_blank\""), "delivered: agent/changes links must open inside Ichor, never a new window")
  need(!delivHtml.includes("https://t3.example.invalid/1") && !/T3 Code|t3\.codes/i.test(delivHtml), "delivered: external T3 Code link or mention must not appear")
  const delivHidden = renderCard("delivered", { hideBuilt: true })
  need(!hasText(delivHidden, byKey.delivered!.built!), "delivered (hideBuilt): built summary should be hidden")

  // planning: Pause, Add something, Reject quest, in-Ichor Open for Leader inside closed Details, and no external T3 Code link
  const planHtml = renderCard("planning")
  need(planHtml.includes(`href="#w/${project.id}/quest/${byKey.planning!.id}/agent/th-plan-10"`), "planning: Leader in Details must link to in-Ichor agent page")
  need(!planHtml.includes("https://t3.example.invalid/10") && !/T3 Code|t3\.codes/i.test(planHtml), "planning: external T3 Code link or mention must not appear")
  need(planHtml.includes(">Pause<") && planHtml.includes(">Add something<") && planHtml.includes(">Reject quest<"), "planning: missing Pause / Add something / Reject quest")
}

// Only the owner's running row shortens the Angel's status.
for (const [key, leader, suffix] of [
  ["judging", "Bramble", ""],
  ["judging_round2", "Sable", " (round 2)"],
] as const) {
  const q = byKey[key]!
  const qTasks = tasks.filter(t => t.quest === q.id)
  const board = (role: User["role"], roster = leaders) => renderToStaticMarkup(createElement(QuestsView, {
    quests: [q], tasks: qTasks, leaders: roster, project, notes: [], chosen: "", guest: role === "guest", now: NOW,
    me: { id: role, name: role, email: "", at: NOW, role },
  }))
  const full = say(q, qTasks, { now: NOW }).now
  need(full === `The Angel is trying the whole quest${suffix}.`, `${key}: unexpected full status: ${full}`)
  const ownerRow = board("owner")
  need(hasText(ownerRow, `${leader} + Angel · Trial in progress`), `${key}: missing compact trial status`)
  need(ownerRow.includes('aria-label="Workspace specialties"'), `${key}: missing owner specialties`)
  need(board("member").includes('aria-label="Workspace specialties"'), `${key}: missing member specialties`)
  const guestRow = board("guest")
  need(hasText(guestRow, say(q, qTasks, { guest: true, now: NOW }).now), `${key}: missing guest status`)
  need(!guestRow.includes("Trial in progress") && !guestRow.includes(leader), `${key}: guest saw owner party details`)
  need(!guestRow.includes('aria-label="Workspace specialties"'), `${key}: guest saw workspace specialties`)
  need(q.hero && !board("guest", []).includes(q.hero), `${key}: guest saw a Leader ID before the roster loaded`)
}

// Two workspaces can share a blocker number.
{
  function quest(workspace: string, n: number): Quest {
    return {
      id: `${workspace}-${n}`, project: workspace, n, title: `${workspace} quest ${n}`,
      goal: "Check the queue", state: "working", at: NOW, round: 1,
      behind: n === 1 ? undefined : [1],
    }
  }

  const blocker = quest(project.id, 1)
  const foreign = quest("other", 1)
  const waiting = [quest(project.id, 2), quest(project.id, 3)]
  const local = [blocker, ...waiting]
  for (const allQuests of [[foreign, ...local], [...local, foreign]]) {
    const html = renderToStaticMarkup(createElement(QuestsView, {
      project, quests: local, allQuests, tasks: [], notes: [], chosen: "", now: NOW,
    }))
    assert.ok(html.includes(`href="#w/${project.id}/quest/${blocker.id}">${blocker.title}</a>`), "The chain must link to the local blocker")
    assert.ok(!html.includes(foreign.title), "The chain showed another workspace's quest")
  }

  const [missing] = buildChainGroups(waiting, [foreign, ...waiting])
  assert.ok(missing?.kind === "chain" && !missing.blockerQuest, "An unavailable blocker must stay unlinked")

  const both = [...waiting, quest("other", 2), quest("other", 3)]
  const groups = buildChainGroups(both, [blocker, foreign, ...both])
  assert.equal(new Set(groups.map(g => g.key)).size, 2)
  for (const group of groups) {
    assert.ok(group.kind === "chain" && group.quests.every(q => q.project === group.blockerQuest?.project))
  }
  console.log("Board links stay in their workspace in either order, including missing and mixed blockers")
}

// 3. Board grouping: exact order, Done folded with count, chosen in Done opens fold, Show older, guest & empty board.
{
  const openNote: Message = {
    id: "000000000000000000000099",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Check print layout on mobile.",
    at: NOW - 5 * 60_000,
    note: "open",
  }

  // Owner board with all made-up quests (all delivered + stopped combined under folded Done)
  const doneTotal = quests.filter(q => q.state === "delivered" || q.state === "stopped").length
  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    tasks,
    leaders,
    project,
    notes: [openNote],
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))

  // History button present on owner board
  need(boardHtml.includes("board-history") && boardHtml.includes(">History<"), "owner board missing History button")

  // Group headings in exact order: Needs you -> Running -> Open notes -> Waiting -> Done
  // (the filter tabs above carry the same data-group, so look at the headings).
  const heading = (group: string) => boardHtml.indexOf(`group-head${group === "done" ? " done-toggle" : ""}" data-group="${group}"`)
  const idxYou = heading("you")
  const idxNotes = boardHtml.indexOf("open-notes-section")
  const idxRun = heading("run")
  const idxWait = heading("wait")
  const idxDone = heading("done")
  need(idxYou > 0 && idxRun > idxYou && idxNotes > idxRun && idxWait > idxNotes && idxDone > idxWait,
    `board groups out of order: you=${idxYou}, notes=${idxNotes}, run=${idxRun}, wait=${idxWait}, done=${idxDone}`)
  need(boardHtml.includes("Needs you"), "owner board missing Needs you heading")
  need(boardHtml.includes("Running"), "owner board missing Running heading")
  need(boardHtml.includes("Waiting"), "owner board missing Waiting heading")

  // What went live today stands lit on its own; the older done and stopped are folded with their count.
  const { todayWins, olderDone } = splitDoneQuests(quests.filter(q => q.state === "delivered" || q.state === "stopped"), NOW)
  need(todayWins.length + olderDone.length === doneTotal && olderDone.length > 6, "made-up data must have more than 6 older done quests")
  for (const q of todayWins) need(boardHtml.includes(`data-quest="${q.id}"`), `live today: missing ${q.id}`)
  need(boardHtml.includes('data-group="done" aria-expanded="false"'), "Done must be folded at first")
  need(boardHtml.includes(`done-count">${olderDone.length}<`), `Done count must be the older delivered and stopped (${olderDone.length})`)
  for (const q of olderDone) need(!boardHtml.includes(`data-quest="${q.id}"`), `folded Done must not render ${q.id}`)

  // When Done is opened, the newest 6 older ones show (delivered and stopped together) and Show N older appears
  const openDoneHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    tasks,
    leaders,
    project,
    notes: [],
    chosen: "",
    guest: false,
    initialDoneOpen: true,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
  need(openDoneHtml.includes('data-group="done" aria-expanded="true"'), "opened Done must have aria-expanded=true")
  const newest = [...olderDone].sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || (b.n ?? 0) - (a.n ?? 0))
  const at = (q: { id: string }) => openDoneHtml.indexOf(`data-quest="${q.id}"`)
  newest.slice(0, 6).forEach((q, i) => {
    need(at(q) > 0, `opened Done must include ${q.id}`)
    if (i) need(at(newest[i - 1]!) < at(q), "Done quests must be sorted newest first across delivered and stopped")
  })
  need(openDoneHtml.includes(`Show ${olderDone.length - 6} older`), `opened Done must show Show ${olderDone.length - 6} older`)

  // Chosen quest deep inside Done (delivered_legacy, oldest of the 8!) opens Done AND reveals past the first 6
  const chosenDoneHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    tasks,
    leaders,
    project,
    notes: [],
    chosen: byKey.delivered_legacy!.id,
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
  need(chosenDoneHtml.includes('data-group="done" aria-expanded="true"'), "chosen quest in Done must open Done fold")
  need(chosenDoneHtml.includes(`data-quest="${byKey.delivered_legacy!.id}"`) && chosenDoneHtml.includes('data-chosen="true"'),
    "chosen older quest in Done must be rendered and marked chosen")

  // Guest board: "Waits for the owner" instead of "Needs you", no History button
  const guestBoardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    tasks,
    leaders,
    project,
    notes: [],
    chosen: "",
    guest: true,
    now: NOW,
    tell: noopTell,
  }))
  need(guestBoardHtml.includes("Waits for the owner"), "guest board must read Waits for the owner")
  need(!guestBoardHtml.includes("Needs you"), "guest board must not read Needs you")
  need(!guestBoardHtml.includes("board-history"), "guest board must not show History")

  // Empty board tells the user what to do
  const emptyHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [],
    tasks: [],
    leaders: [],
    project,
    notes: [],
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
  need(emptyHtml.includes("The board is empty") && emptyHtml.includes("Tell the God what you want"),
    "empty board must tell the user what to do")
  need(emptyHtml.includes(">History<"), "empty owner board still shows History")
}

// 4. Chat StateLine: newest uses say(), older uses first stored line + link, two-line delivery stays untouched.
{
  const qAsk = byKey.asking!
  const askTasks = tasks.filter(t => t.quest === qAsk.id)
  const expectedLine = line(say(qAsk, askTasks, { ask: true, live: project.live, title: titleOf, now: NOW }))
  const mLatest: Message = {
    id: "asking-1",
    project: project.id,
    from: "god",
    quest: qAsk.id,
    text: "Raw stored line from earlier\nSecond line details",
    at: NOW - 60_000,
  }
  const latestHtml = renderToStaticMarkup(createElement(StateLine, {
    m: mLatest,
    kind: "asking",
    q: qAsk,
    tasks: askTasks,
    project,
    titleOf,
    isLatest: true,
    guest: false,
    now: NOW,
  }))
  need(hasText(latestHtml, expectedLine), `latest StateLine must use say(): expected "${expectedLine}"`)
  need(!latestHtml.includes("Raw stored line"), "latest StateLine must not show raw stored text")

  const olderHtml = renderToStaticMarkup(createElement(StateLine, {
    m: mLatest,
    kind: "asking",
    q: qAsk,
    tasks: askTasks,
    project,
    titleOf,
    isLatest: false,
    guest: false,
    now: NOW,
  }))
  need(olderHtml.includes("Raw stored line from earlier") && !olderHtml.includes("Second line details"),
    "older StateLine must show only the first line of stored message")
  need(olderHtml.includes(`href="#w/${project.id}/quest/${qAsk.id}"`), "older StateLine must link to quest for owner")

  const olderGuestHtml = renderToStaticMarkup(createElement(StateLine, {
    m: mLatest,
    kind: "asking",
    q: qAsk,
    tasks: askTasks,
    project,
    titleOf,
    isLatest: false,
    guest: true,
    now: NOW,
  }))
  need(!olderGuestHtml.includes("<a "), "older StateLine must not link to quest for guest")

  // Two-line delivery stays untouched
  const mDeliv: Message = {
    id: "done-1",
    project: project.id,
    from: "god",
    quest: byKey.delivered!.id,
    text: "Quest 6 is live: Remember collapsed sections across visits.\nOpen the Lantern board to see the updated view.",
    at: NOW - 60_000,
  }
  const delivLineHtml = renderToStaticMarkup(createElement(StateLine, {
    m: mDeliv,
    kind: "done",
    q: byKey.delivered!,
    tasks: [],
    project,
    titleOf,
    isLatest: true,
    guest: false,
    now: NOW,
  }))
  need(delivLineHtml.includes('data-two="true"'), "two-line delivery must keep its two lines")
  need(delivLineHtml.includes("Quest 6 is live:") && delivLineHtml.includes("Open the Lantern board to see the updated view."),
    "two-line delivery must preserve both lines verbatim")
}

// 5. Small quest card (src/web/quest.tsx + src/web/now.tsx): 3 steps (Build, Angel, Live), no empty Leader face, no normal usual range.
{
  const smallQ: Quest = {
    id: "q-small-card",
    n: 50,
    project: project.id,
    title: "Small colour change with a very long title that still wraps cleanly on narrow screens",
    goal: "Change one button colour.",
    small: true,
    wished: NOW - 5 * 60_000,
    state: "working",
    round: 1,
    at: NOW - 4 * 60_000,
    events: [{ at: NOW - 4 * 60_000, what: "posted" }],
  }
  const smallCardHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q: smallQ,
    tasks: [],
    project,
    usualMap: usualAll,
    titleOf,
    owner: true,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
  need(smallCardHtml.includes('data-steps="3"'), "small quest card StepLine must render 3 steps")
  need(smallCardHtml.includes(">Build<") && smallCardHtml.includes(">Angel<") && smallCardHtml.includes(">Live<"), "small quest card missing Build/Angel/Live")
  need(!smallCardHtml.includes(">Plan<") && !smallCardHtml.includes(">Check<"), "small quest card must omit Plan and Check")
  need(!smallCardHtml.includes('class="face"'), "small quest card must not render an empty Leader face")
  need(!smallCardHtml.includes("stepline-usual"), "small quest card must not show normal-quest usual range")
  need(hasText(smallCardHtml, "A builder is making this small change."), "small quest card missing small now text")
  need(hasText(smallCardHtml, "Then the Angel looks at it once."), "small quest card missing small next text")
}

console.log(`All board, card & chat checks passed (${quests.length} quests x owner/guest/full/small, grouping, Done fold, StateLine, small card).`)
