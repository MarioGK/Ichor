/**
 * SSR checks for the redesigned board, quest card and chat state lines:
 * - every made-up.ts quest renders say()'s now/next/you sentences, StepLine, and at most one main button
 * - all owner actions from the inventory exist in their states (Go, Put it live / Add it to the project,
 *   Try again, Resume, Start anyway, model choice + Other models, Change something, Add something,
 *   Pause, Stop, Open the quest, thread links, History, Show older)
 * - no raw q.why outside of a closed Details disclosure; no Way/Party/JudgeRounds on cards
 * - nothing of the owner's for a guest (no buttons, links, times, usual, details, leader, models, servers)
 * - board groups in exact order: Needs you (or Waits for the owner), Open notes, Running, Waiting, folded Done
 * - Done combines delivered and stopped newest-first, opens when chosen points inside it, and keeps Show older
 * - chat StateLine uses say() for latest, stored first line for older, and preserves two-line delivery messages
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { line, say, usual, usualWords } from "../../src/status.ts"
import type { Message, Project, Quest } from "../../src/types.ts"
import { QuestsView } from "../../src/web/board.tsx"
import { StateLine } from "../../src/web/chat.tsx"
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
  const ownerStatus = say(q, qTasks, { ask: true, live: true, title: titleOf, now: NOW })
  const guestStatus = say(q, qTasks, { guest: true, ask: true, live: true, title: titleOf, now: NOW })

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
    for (const stepLabel of ["Plan", "Build", "Check", "Judge", "Live"]) {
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
  need(!guestHtml.includes("stepline-usual"), `${gTag}: guest must see no usual times`)
  need(!guestHtml.includes('class="age"'), `${gTag}: guest must see no age`)
  need(!guestHtml.includes("Thread"), `${gTag}: guest must see no thread links`)
  need(!guestHtml.includes("Taken for granted") && !guestHtml.includes("What the Judge saw"), `${gTag}: guest must see no owner review lists`)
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

  // asking: Go, Change something, Stop, plan summary, Taken for granted, What can go wrong
  const askHtml = renderCard("asking")
  need(askHtml.includes(">Go<"), "asking: missing Go")
  need(askHtml.includes(">Change something<"), "asking: missing Change something")
  need(askHtml.includes(">Stop<"), "asking: missing Stop")
  need(askHtml.includes(byKey.asking!.plan!.summary), "asking: missing plan summary")
  need(askHtml.includes("Taken for granted"), "asking: missing Taken for granted")
  need(askHtml.includes("What can go wrong"), "asking: missing What can go wrong")
  need(askHtml.includes(usualWords(usualAll.plan)!), "asking: missing usual plan range when >=5 delivered")

  // Without >=5 delivered quests, usual() is empty and no "usually" text appears.
  const askNoUsual = renderCard("asking", { usualMap: {} })
  need(!askNoUsual.includes("usually "), "card must not show usual text when usual() is empty")
  need(!askNoUsual.includes("%"), "card must never invent percentages")

  // push?: Put it live (with live), Add it to the project (without live), proof count above What the Judge saw, Change something, Stop
  const pushLive = renderCard("push_ask")
  need(pushLive.includes(">Put it live<"), "push? (live): missing Put it live")
  need(pushLive.includes('class="card-proof"'), "push?: missing proof count line")
  need(pushLive.includes("What the Judge saw"), "push?: missing What the Judge saw")
  need(pushLive.indexOf('class="card-proof"') < pushLive.indexOf("What the Judge saw"), "push?: proof count must appear above What the Judge saw")
  need(pushLive.includes(">Change something<") && pushLive.includes(">Stop<"), "push?: missing Change something / Stop")

  const noLiveProject: Project = { ...project, live: undefined }
  const pushNoLive = renderCard("push_ask", { project: noLiveProject })
  need(pushNoLive.includes(">Add it to the project<"), "push? (no live): missing Add it to the project")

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

  // working behind: Start anyway (main), Add something, Pause, Stop, plain one-line order
  const behindHtml = renderCard("working_behind")
  need(behindHtml.includes(">Start anyway<"), "working_behind: missing Start anyway")
  need(behindHtml.includes("Comes after quest 14."), "working_behind: missing plain order line")
  need(behindHtml.includes(">Add something<") && behindHtml.includes(">Pause<") && behindHtml.includes(">Stop<"), "working_behind: missing Add something / Pause / Stop")

  // working_wants: model choice main button + Other models with limited model + until
  const wantsHtml = renderCard("working_wants")
  need(wantsHtml.includes(">Use anvil (high)<"), "working_wants: missing main model button")
  need(wantsHtml.includes("Other models"), "working_wants: missing Other models disclosure")
  need(wantsHtml.includes("spark, medium") && wantsHtml.includes("at limit until"), "working_wants: missing limited model with until time")
  need(wantsHtml.includes("reed, low"), "working_wants: missing second free model under Other models")

  // working_wants_none_free: 0 main buttons, Other models open showing limited models
  const wantsNoneHtml = renderCard("working_wants_none_free")
  need(countMatches(wantsNoneHtml, /data-main-button=""/g) === 0, "working_wants_none_free: expected 0 main buttons")
  need(wantsNoneHtml.includes('<details class="other-models" open=""'), "working_wants_none_free: Other models should be open when none free")
  need(wantsNoneHtml.includes("at limit until"), "working_wants_none_free: missing limit times")

  // delivered: what was built (and hidden when hideBuilt=true), commit linking into Changes inside closed Details, in-Ichor Open link, never an external T3 Code link
  const delivHtml = renderCard("delivered")
  need(hasText(delivHtml, byKey.delivered!.built!), "delivered: missing built summary")
  need(delivHtml.includes(`href="#w/${project.id}/quest/${byKey.delivered!.id}/changes/quest"`), "delivered: commit in Details must link to Changes view")
  need(delivHtml.includes(`href="#w/${project.id}/quest/${byKey.delivered!.id}/agent/th-q-deliv-6-1"`), "delivered: task agent in Details must link to in-Ichor agent page")
  need(!delivHtml.includes("target=\"_blank\""), "delivered: agent/changes links must open inside Ichor, never a new window")
  need(!delivHtml.includes("https://t3.example.invalid/1") && !/T3 Code|t3\.codes/i.test(delivHtml), "delivered: external T3 Code link or mention must not appear")
  const delivHidden = renderCard("delivered", { hideBuilt: true })
  need(!hasText(delivHidden, byKey.delivered!.built!), "delivered (hideBuilt): built summary should be hidden")

  // planning: Pause, Add something, Stop, in-Ichor Open for Leader inside closed Details, and no external T3 Code link
  const planHtml = renderCard("planning")
  need(planHtml.includes(`href="#w/${project.id}/quest/${byKey.planning!.id}/agent/th-plan-10"`), "planning: Leader in Details must link to in-Ichor agent page")
  need(!planHtml.includes("https://t3.example.invalid/10") && !/T3 Code|t3\.codes/i.test(planHtml), "planning: external T3 Code link or mention must not appear")
  need(planHtml.includes(">Pause<") && planHtml.includes(">Add something<") && planHtml.includes(">Stop<"), "planning: missing Pause / Add something / Stop")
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
    inRoom: false,
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))

  // History button present on owner board
  need(boardHtml.includes("board-history") && boardHtml.includes(">History<"), "owner board missing History button")

  // Group headings in exact order: Needs you -> Open notes -> Running -> Waiting -> Done
  const idxYou = boardHtml.indexOf('data-group="you"')
  const idxNotes = boardHtml.indexOf('class="open-notes-section"')
  const idxRun = boardHtml.indexOf('data-group="run"')
  const idxWait = boardHtml.indexOf('data-group="wait"')
  const idxDone = boardHtml.indexOf('data-group="done"')
  need(idxYou > 0 && idxNotes > idxYou && idxRun > idxNotes && idxWait > idxRun && idxDone > idxWait,
    `board groups out of order: you=${idxYou}, notes=${idxNotes}, run=${idxRun}, wait=${idxWait}, done=${idxDone}`)
  need(boardHtml.includes("Needs you"), "owner board missing Needs you heading")
  need(boardHtml.includes("Running"), "owner board missing Running heading")
  need(boardHtml.includes("Waiting"), "owner board missing Waiting heading")

  // Done is folded at first with combined count (delivered + stopped) and does not render done cards yet
  need(boardHtml.includes('data-group="done" aria-expanded="false"'), "Done must be folded at first")
  need(boardHtml.includes(`class="done-count">${doneTotal}<`), `Done count must include both delivered and stopped (${doneTotal})`)
  need(!boardHtml.includes(`data-quest="${byKey.delivered!.id}"`), "folded Done must not render delivered cards")
  need(!boardHtml.includes(`data-quest="${byKey.stopped!.id}"`), "folded Done must not render stopped cards")

  // When Done is opened, newest 6 show (including delivered & stopped sorted newest-first) and Show N older appears
  const openDoneHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    tasks,
    leaders,
    project,
    notes: [],
    inRoom: false,
    chosen: "",
    guest: false,
    initialDoneOpen: true,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
  need(openDoneHtml.includes('data-group="done" aria-expanded="true"'), "opened Done must have aria-expanded=true")
  need(openDoneHtml.includes(`data-quest="${byKey.stopped!.id}"`), "opened Done must include stopped quest")
  need(openDoneHtml.includes(`data-quest="${byKey.proof_all!.id}"`), "opened Done must include newest delivered quest")
  need(openDoneHtml.includes(`Show ${doneTotal - 6} older`), `opened Done with ${doneTotal} quests must show Show ${doneTotal - 6} older button`)
  // Stopped (ended ago(170)) is newer than proof_all (ended ago(220)), so stopped comes before proof_all in Done!
  need(openDoneHtml.indexOf(`data-quest="${byKey.stopped!.id}"`) < openDoneHtml.indexOf(`data-quest="${byKey.proof_all!.id}"`),
    "Done quests must be sorted newest first across delivered and stopped")

  // Chosen quest deep inside Done (delivered_legacy, oldest of the 8!) opens Done AND reveals past the first 6
  const chosenDoneHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    tasks,
    leaders,
    project,
    notes: [],
    inRoom: false,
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
    inRoom: true,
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
    inRoom: false,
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
  const expectedLine = line(say(qAsk, askTasks, { ask: true, live: true, title: titleOf, now: NOW }))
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
  need(delivLineHtml.includes("state-line-two"), "two-line delivery must keep state-line-two")
  need(delivLineHtml.includes("Quest 6 is live:") && delivLineHtml.includes("Open the Lantern board to see the updated view."),
    "two-line delivery must preserve both lines verbatim")
}

console.log(`All board, card & chat checks passed (${quests.length} quests x owner/guest/full/small, grouping, Done fold, StateLine).`)
