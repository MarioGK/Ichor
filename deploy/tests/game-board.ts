/**
 * Comprehensive SSR + real-Chromium tests for the Round 2 forged Quest Board (src/web/game/board.tsx & board.css):
 * 1. Every quest state in deploy/made-up.ts (standalone full/small + strict guest redaction)
 * 2. All owner actions (Go, Go live / Update repository, Try again, Resume, This one first,
 *    model choice + Other models, Change something, Add something, Pause, Stop, Open the quest,
 *    Thread links, Details, History, Show older)
 * 3. Dependency chains ("8 wait for Quest 11"), Today's wins (lit red), folded Older done
 * 4. Plain-word unframed developer telemetry ("agents on ... servers", "usually ... min", "first try")
 * 5. Suggestion rows (model, servers, wish, offline, done, declined) & Open notes
 * 6. Real Chromium browser tests across 360, 390, 1440 px, dark & light themes:
 *    - zero horizontal overflow, >= 16px inputs, >= 44px phone tap targets
 *    - above-the-fold proof: ALL 3 needing + ALL 5 running visible at 1440x900;
 *      ALL 3 needing + >= 2 running visible at 390x844 without scrolling
 *    - unfold-in-place row reveals readable >=12px steps, proof, Change/Stop, Details
 *    - running quests show quest sigil + Leader being at work (hidden for guests)
 *    - live transition lights up quest in Live today (data-just-live="true")
 *    - part-done transition triggers bar fill cue (data-part-done="true")
 *    - real board of today scenario (15 running, 11 waiting in chains behind Q14/Q15, 10 live today)
 *    - search filter, state tab filter, Leader filter, j/k/Enter/? keyboard navigation
 *    - 60 quests smooth under 4x CPU throttling (Emulation.setCPUThrottlingRate)
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { noticeOf } from "../../src/notice.ts"
import { eta, say, usual } from "../../src/status.ts"
import type { Message, Project, Quest, Server, Task } from "../../src/types.ts"
import {
  angelWords,
  buildChainGroups,
  computeBoardTelemetry,
  importantQuests,
  QuestCardView,
  QuestsView,
  SuggestionCardView,
} from "../../src/web/game/board.tsx"
import { findChromium } from "../logo-shots.ts"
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

function stripClosedDetails(html: string, label: string): string {
  need(!/<details class="[^"]*quest-details[^"]*"[^>]*\bopen\b/.test(html), `${label}: quest-details must be closed at first`)
  return html.replace(/<details class="[^"]*quest-details[^"]*">[\s\S]*?<\/details>/g, "")
}

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

const sampleServers: Server[] = [
  { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 8, load1: 2.4, freeGb: 20, totalGb: 32, diskGb: 180, turns: 4 } },
  { id: "south", ssh: "south.internal", on: true, load: { at: NOW, online: true, cores: 8, load1: 1.6, freeGb: 24, totalGb: 32, diskGb: 240, turns: 2 } },
]

// ==========================================================================
// PART 1: PURE SSR CHECKS (every state, actions, guest, chains, telemetry, suggestions)
// ==========================================================================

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

    if (q.state === "push?") {
      const nv = noticeOf(q)
      need(html.includes('data-golive-card="true"'), `${tag}: push? must render GoLiveCard`)
      need(hasText(html, nv.customers) && hasText(html, nv.touches) && hasText(html, nv.takeBack), `${tag}: push? missing noticeOf answers`)
    } else {
      need(hasText(html, angelWords(ownerStatus.now)), `${tag}: missing say().now`)
      need(hasText(html, angelWords(ownerStatus.next)), `${tag}: missing say().next`)
      need(hasText(html, angelWords(ownerStatus.you)), `${tag}: missing say().you`)
    }
    need(html.includes('data-way=""'), `${tag}: missing data-way`)
    need(html.includes('data-way-start=""'), `${tag}: missing data-way-start`)
    need(html.includes('data-goal=""'), `${tag}: missing data-goal`)
    need(html.includes(`data-quest="${q.id}"`), `${tag}: missing data-quest`)
    need(html.includes(`data-state="${q.state}"`), `${tag}: missing data-state`)
    need(html.includes("face"), `${tag}: missing .face anchor`)
    for (const stepLabel of ["Plan", "Build", "Check", "Angel", "Live"]) {
      need(html.includes(`>${stepLabel}<`), `${tag}: missing step ${stepLabel}`)
    }
    const visibleOnly = html.replace(/<details class="[^"]*quest-details[^"]*">[\s\S]*?<\/details>/g, "").replace(/src="data:image\/svg\+xml[^"]*"/g, "").replace(/data-[a-z-]+="[^"]*"/g, "")
    need(!/\bJudge\b|\bJudging\b/.test(visibleOnly), `${tag}: user-visible text must say Angel, never Judge`)

    const mainButtons = countMatches(html, /data-main-button=""/g)
    need(mainButtons <= 1, `${tag}: found ${mainButtons} main buttons`)
    if (ownerStatus.act) {
      const expectedLabel = q.state === "push?" && project.live ? "Go live" : ownerStatus.act.label
      need(mainButtons === 1, `${tag}: expected 1 main button for ${ownerStatus.act.what}`)
      need(hasText(html, expectedLabel), `${tag}: main button missing label "${expectedLabel}"`)
    } else {
      need(mainButtons === 0, `${tag}: expected 0 main buttons, got ${mainButtons}`)
    }

    const outsideDetails = stripClosedDetails(html, tag)
    if (q.why && q.why.length >= 16) {
      need(!hasText(outsideDetails, q.why), `${tag}: raw q.why leaked outside closed Details`)
      need(hasText(html, q.why), `${tag}: raw q.why should stay reachable inside closed Details`)
    }
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `${tag}: missing quest link`)
    need(html.includes("Open the quest"), `${tag}: missing Open the quest link`)
  }

  // Strict guest redaction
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
  need(hasText(guestHtml, angelWords(guestStatus.now)), `${gTag}: missing guest say().now`)
  need(hasText(guestHtml, angelWords(guestStatus.next)), `${gTag}: missing guest say().next`)
  need(hasText(guestHtml, angelWords(guestStatus.you)), `${gTag}: missing guest say().you`)
  need(!guestHtml.includes("<button"), `${gTag}: guest must see no buttons`)
  need(!guestHtml.includes("Open the quest"), `${gTag}: guest must see no Open the quest link`)
  need(!guestHtml.includes(`#w/${project.id}/quest/`), `${gTag}: guest must see no quest link`)
  need(!guestHtml.includes("quest-details"), `${gTag}: guest must see no Details`)
  need(!guestHtml.includes("data-being="), `${gTag}: guest must see no Leader being`)
  need(!guestHtml.includes("gb-step-time"), `${gTag}: guest must see no step times`)
  need(!guestHtml.includes("eta-line"), `${gTag}: guest must see no ETA line`)
  need(!guestHtml.includes("Too early to say"), `${gTag}: guest must see no Too early to say`)
  need(!guestHtml.includes("gb-age"), `${gTag}: guest must see no age`)
  need(!guestHtml.includes("Thread"), `${gTag}: guest must see no thread links`)
  need(!guestHtml.includes("Taken for granted") && !guestHtml.includes("What the Angel saw"), `${gTag}: guest must see no owner review lists`)
  if (q.why && q.why.length >= 16) {
    need(!hasText(guestHtml, q.why), `${gTag}: guest leaked raw q.why`)
  }
  const guestNoDataImg = guestHtml.replace(/src="data:image\/svg\+xml[^"]*"/g, "")
  for (const leaked of ["anvil", "spark", "quill", "reed", "north", "south", "west", "sable", "kestrel", "bramble", "vesper"]) {
    need(!guestNoDataImg.toLowerCase().includes(leaked), `${gTag}: guest leaked owner detail "${leaked}"`)
  }
}

// Verify state-specific actions + green proof attribute
{
  const renderCard = (key: string, over: { project?: Project; usualMap?: typeof usualAll; hideBuilt?: boolean } = {}) => {
    const q = byKey[key]!
    return renderToStaticMarkup(createElement(QuestCardView, {
      q,
      tasks: tasks.filter(t => t.quest === q.id),
      hero: q.hero ? leaderById.get(q.hero) : undefined,
      project: over.project ?? project,
      usualMap: over.usualMap ?? usualAll,
      titleOf,
      owner: true,
      full: true,
      hideBuilt: over.hideBuilt,
      tell: noopTell,
      now: NOW,
    }))
  }

  const askHtml = renderCard("asking")
  need(askHtml.includes(">Go<") && askHtml.includes(">Change something<") && askHtml.includes(">Reject quest<"), "asking: missing actions")
  need(askHtml.includes("Taken for granted") && askHtml.includes("What can go wrong"), "asking: missing review blocks")
  const askEta = eta(byKey.asking!, tasks.filter(t => t.quest === byKey.asking!.id), usualAll, { now: NOW, live: !!project.live })!
  need(askEta.known && hasText(askHtml, askEta.text), `asking: missing eta().text (${askEta.text})`)
  need(askEta.stepText && hasText(askHtml, askEta.stepText), `asking: missing eta().stepText (${askEta.stepText})`)
  const askNoUsual = renderCard("asking", { usualMap: {} })
  const askNoUsualEta = askNoUsual.match(/<div class="eta-line"[\s\S]*?<\/div>/)?.[0] ?? ""
  need(askNoUsualEta.includes("Too early to say"), "asking: empty usualMap must show Too early to say")
  need(!askNoUsualEta.includes("%"), "asking: empty usualMap must not invent percentages")

  // Delivered quests inform the estimate without taking a slot in Important quests.
  const working = byKey.working_tasks!
  const history = quests.filter(q => q.state === "delivered")
  const board = [...history, working]
  const expected = eta(working, tasks, usual(board, tasks, project.id), { now: NOW, live: !!project.live })
  const entries = importantQuests(project, board, tasks, NOW)
  need(entries.length === 1 && entries[0]?.id === working.id, "Only the open quest belongs in Priorities")
  need(expected?.short && entries[0].statusText.endsWith(expected.short),
    `Priorities should show the board estimate ${expected?.short}, got ${entries[0].statusText}`)
  const foreignHistory = history.map(q => ({ ...q, project: "elsewhere" }))
  need(!importantQuests(project, [...foreignHistory, working], tasks, NOW)[0]?.eta?.known, "Priorities used another workspace's history")
  need(!importantQuests({ ...project, archived: NOW }, board, tasks, NOW)[0]?.eta, "Archived priorities must hide estimates")

  const pushLive = renderCard("push_ask")
  need(
    pushLive.includes('data-golive-card="true"') &&
    pushLive.includes(">Go live<") &&
    pushLive.includes(">Change something<") &&
    pushLive.includes(">Stop<") &&
    !pushLive.includes('data-proof="true"'),
    "push? (live): missing GoLiveCard, Go live / Change something / Stop, or unexpected green proof block",
  )

  const pushNoLive = renderCard("push_ask", { project: { ...project, live: undefined } })
  need(pushNoLive.includes('data-golive-card="true"') && pushNoLive.includes(">Update repository<"), "push? (no live): missing Update repository")

  const stuckHtml = renderCard("stuck_rounds")
  need(stuckHtml.includes(">Try again<") && stuckHtml.includes(">Change something<") && stuckHtml.includes(">Stop<"), "stuck: missing actions")

  const pausedHtml = renderCard("paused_working")
  need(pausedHtml.includes(">Resume<") && pausedHtml.includes(">Add something<") && pausedHtml.includes(">Stop<"), "paused: missing actions")

  const stoppedHtml = renderCard("stopped")
  need(stoppedHtml.includes(">Try again<") && countMatches(stoppedHtml, /data-main-button=""/g) === 0, "stopped: wrong actions")

  const behindHtml = renderCard("working_behind")
  need(behindHtml.includes(">This one first<") && !behindHtml.includes(">Start anyway<") && behindHtml.includes(">Pause<"), "working_behind: expected This one first and Pause, and no Start anyway on board card")

  const wantsHtml = renderCard("working_wants")
  need(wantsHtml.includes(">Use Anvil<") && wantsHtml.includes("Other models") && wantsHtml.includes("mp-limit-trigger"), "working_wants: missing model choice UI")

  const delivHtml = renderCard("delivered")
  need(hasText(delivHtml, byKey.delivered!.built!) && !delivHtml.includes("T3 Code"), "delivered: missing what was built, or a link out of Ichor")
}

// Verify chains, plain-word developer telemetry, Today's wins, Older done fold, Suggestions & Guest board
{
  const chainedQuests: Quest[] = Array.from({ length: 8 }, (_, i) => ({
    id: `q-ch-${i}`,
    n: 100 + i,
    project: project.id,
    title: `Chained feature ${i + 1}`,
    goal: `Goal ${i + 1}`,
    state: "working",
    behind: [11, 14, 15],
    round: 1,
    at: NOW - (30 - i) * 60_000,
    events: [{ at: NOW - (30 - i) * 60_000, what: "posted" }, { at: NOW - (29 - i) * 60_000, what: "waits", cause: "quest" }],
  }))
  const todayWin: Quest = {
    ...byKey.delivered!,
    id: "q-win-today",
    n: 99,
    title: "Shipped today win",
    at: NOW - 40 * 60_000,
    ended: NOW - 10 * 60_000,
    events: undefined,
  }
  const allBoardQuests = [...quests, ...chainedQuests, todayWin]

  const chains = buildChainGroups(chainedQuests, allBoardQuests)
  need(chains.length === 1 && chains[0]!.kind === "chain" && chains[0]!.blockerN === 11 && chains[0]!.quests.length === 8,
    "Expected 1 chain of 8 behind Quest 11")

  const tasksByQ = new Map<string, Task[]>()
  for (const t of tasks) {
    const arr = tasksByQ.get(t.quest) ?? []
    arr.push(t)
    tasksByQ.set(t.quest, arr)
  }
  const telem = computeBoardTelemetry({
    quests: allBoardQuests,
    tasksByQuest: tasksByQ,
    servers: sampleServers,
    project,
    notes: [],
    usualMap: usualAll,
    now: NOW,
  })
  const telemText = telem.items.map(i => i.text).join(" | ")
  need(telemText.includes("agents on") && telemText.includes("first try") && telemText.includes("usually "),
    `Expected plain-word developer telemetry, got: ${telemText}`)
  need(!telemText.includes("srv") && !telemText.includes("MEDIAN") && !telemText.includes("1ST TRY"),
    `Telemetry must use plain words, not jargon: ${telemText}`)

  const openSuggestion: Message = {
    id: "m-sug-1",
    project: project.id,
    from: "god",
    text: "Use a stronger model for Judge.",
    at: NOW - 12 * 60_000,
    suggest: {
      key: "sug-judge",
      kind: "model",
      tier: "judge",
      was: "atelier/spark:medium",
      model: "atelier/quill:high",
      why: "Fewer round-2 retries.",
      state: "open",
    },
  }
  const openNote: Message = {
    id: "m-note-1",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Check print layout on mobile.",
    at: NOW - 5 * 60_000,
    note: "open",
  }

  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: allBoardQuests,
    tasks,
    leaders,
    servers: sampleServers,
    project,
    notes: [openNote],
    suggestions: [openSuggestion],
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))

  need(boardHtml.includes("gb-dev-line"), "owner board missing quiet unframed developer line")
  need(boardHtml.includes("wait for Quest 11") && boardHtml.includes("Show all 8"), "owner board missing collapsed chain")
  need(boardHtml.includes("Live today") && boardHtml.includes("Shipped today win"), "owner board missing Live today row")
  need(boardHtml.includes('data-group="done" aria-expanded="false"'), "Older done must stay folded by default")
  need(boardHtml.includes("Model of the Angel") && boardHtml.includes(">Do it<"), "owner board missing open suggestion")
  need(boardHtml.includes('aria-label="Suggestions"') && boardHtml.includes(">Suggestions<"), "owner board must keep suggestions in their own Suggestions section, not in Needs you")
  need(boardHtml.includes("Check print layout on mobile."), "owner board missing open note")
  need(boardHtml.includes("board-history") && boardHtml.includes(">History<"), "owner board missing History")
  need(boardHtml.includes("data-being="), "running quests must render Leader being art")

  // Guest board redaction
  const guestBoardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: allBoardQuests,
    tasks,
    leaders,
    servers: sampleServers,
    project,
    notes: [],
    suggestions: [openSuggestion],
    chosen: "",
    guest: true,
    now: NOW,
    tell: noopTell,
  }))
  need(!guestBoardHtml.includes("gb-dev-line"), "guest board must NOT show developer telemetry")
  need(!guestBoardHtml.includes("data-being="), "guest board must NOT show Leader beings")
  need(!guestBoardHtml.includes("Model of the Angel"), "guest board must NOT show owner suggestions")
  need(!guestBoardHtml.includes("Filter by Leader"), "guest board must NOT show Leader filter")
  need(guestBoardHtml.includes("Waits for the owner"), "guest board must read Waits for the owner")
  need(!guestBoardHtml.includes("board-history"), "guest board must NOT show History")

  // SuggestionCardView offline & done
  const wishSug: Message = {
    id: "m-sug-2",
    project: project.id,
    from: "god",
    text: "",
    at: NOW,
    suggest: { key: "w1", kind: "wish", target: "Ichor", text: "Add voice cues", why: "Helps hands-free.", state: "open" },
  }
  const srvSug: Message = {
    id: "m-sug-3",
    project: project.id,
    from: "god",
    text: "",
    at: NOW,
    suggest: { key: "s1", kind: "servers", rule: "only", servers: ["north"], wasRule: "any", wasServers: [], why: "Faster local cache.", state: "done", result: "Applied." },
  }
  need(renderToStaticMarkup(createElement(SuggestionCardView, { m: wishSug, project, connected: false })).includes("Waiting for connection"),
    "offline suggestion missing waiting notice")
  need(renderToStaticMarkup(createElement(SuggestionCardView, { m: srvSug, project, connected: true })).includes("Applied."),
    "done server suggestion missing outcome")

  // Empty board
  const emptyHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [],
    tasks: [],
    leaders: [],
    servers: sampleServers,
    project,
    notes: [],
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
  need(emptyHtml.includes("The board is empty") && emptyHtml.includes(">History<"), "empty board missing empty state or History")
}

  // Focused offline-warning regression: offline workers must stay out of issues and load telemetry.
  {
    const onlineServer = (id: string, load1: number, cores = 8): Server => ({
      id,
      ssh: null,
      on: true,
      load: { at: NOW, online: true, cores, load1, freeGb: 16, totalGb: 32, diskGb: 160, turns: 1 },
    })
    const offlineServer = (id: string, error = "SSH connection timed out"): Server => ({
      id,
      ssh: `${id}.internal`,
      on: true,
      load: { at: NOW, online: false, cores: 8, load1: 7.1, freeGb: 0, totalGb: 32, diskGb: 160, turns: 0, error },
    })
    const quietQuests = [byKey.asking!, byKey.working_tasks!, byKey.delivered!]
    const issueQuests = [byKey.asking!, byKey.stuck_rounds!, byKey.working_wants!]
    const failedNote: Message = {
      id: "m-failed-regression",
      project: project.id,
      from: "you",
      by: "owner",
      text: "Retry the print layout export.",
      at: NOW - 5 * 60_000,
      note: "open",
      state: "failed",
    }
    const telemetryWith = (boardQuests: readonly Quest[], boardServers: readonly Server[], notes: readonly Message[] = []) => {
      const tasksByQ = new Map<string, Task[]>()
      for (const t of tasks) {
        if (!boardQuests.some(q => q.id === t.quest)) continue
        const arr = tasksByQ.get(t.quest) ?? []
        arr.push(t)
        tasksByQ.set(t.quest, arr)
      }
      return computeBoardTelemetry({
        quests: boardQuests,
        tasksByQuest: tasksByQ,
        servers: boardServers,
        project,
        notes,
        agents: [],
        runningQuests: [],
        now: NOW,
      })
    }
    const renderBoard = (boardQuests: readonly Quest[], boardServers: readonly Server[], notes: readonly Message[] = []) =>
      renderToStaticMarkup(createElement(QuestsView, {
        quests: [...boardQuests],
        tasks: tasks.filter(t => boardQuests.some(q => q.id === t.quest)),
        leaders,
        servers: [...boardServers],
        project,
        notes: [...notes],
        suggestions: [],
        chosen: "",
        guest: false,
        now: NOW,
        onHistory: () => {},
        tell: noopTell,
      }))
    const loadItem = (telem: ReturnType<typeof computeBoardTelemetry>) => {
      const item = telem.items.find(i => i.key === "load")
      need(item, "load telemetry item missing")
      return item
    }
    const loadButton = (html: string) => html.match(/<button[^>]*data-telem="load"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ""
    const issueKeys = (telem: ReturnType<typeof computeBoardTelemetry>) => Object.keys(telem.issues).sort().join(",")

    // 1. Offline-only: zero issues, empty summary, neutral load, no offline names/errors in the rendered board.
    const offlineTelem = telemetryWith(quietQuests, [offlineServer("moss-box")])
    need(offlineTelem.issues.total === 0 && offlineTelem.issues.stuck === 0 && offlineTelem.issues.modelLimits === 0 && offlineTelem.issues.failedNotes === 0,
      `offline-only must produce zero issues: ${JSON.stringify(offlineTelem.issues)}`)
    need(offlineTelem.issues.summary === "", `offline-only issue summary must be empty, got "${offlineTelem.issues.summary}"`)
    need(!("offlineServers" in offlineTelem.issues) && issueKeys(offlineTelem) === "failedNotes,modelLimits,stuck,summary,total",
      `offlineServers must be removed from issues: ${issueKeys(offlineTelem)}`)
    const offlineLoad = loadItem(offlineTelem)
    need(offlineLoad.text === "no servers" && offlineLoad.tip === "No servers reported." && offlineLoad.tone === "calm",
      `offline-only load must be neutral, got ${JSON.stringify(offlineLoad)}`)
    need(!offlineLoad.tip.includes("moss-box") && !/offline/i.test(offlineLoad.tip), `offline-only tooltip leaked offline details: ${offlineLoad.tip}`)
    const offlineHtml = renderBoard(quietQuests, [offlineServer("moss-box")])
    need(!offlineHtml.includes("gb-alert-inline"), "offline-only board must render no inline issue alert")
    const offlineLoadButton = loadButton(offlineHtml)
    need(offlineLoadButton.includes(">no servers<") && offlineLoadButton.includes('data-tone="calm"') && !/offline/i.test(offlineLoadButton),
      `offline-only board load must show neutral no servers: ${offlineLoadButton}`)
    need(!offlineHtml.includes("moss-box") && !offlineHtml.includes("SSH connection timed out") && !offlineHtml.includes("server offline"),
      "offline-only rendered board must not include offline names, errors or counts")

    // 2. Mixed online and offline: keep weighted online load and tooltip, exclude offline details and issue warnings.
    const mixedTelem = telemetryWith(quietQuests, [
      onlineServer("north", 1.6, 8),
      onlineServer("south", 8.8, 16),
      offlineServer("moss-box"),
    ])
    need(mixedTelem.issues.total === 0 && mixedTelem.issues.summary === "", `mixed healthy board must have no issues: ${JSON.stringify(mixedTelem.issues)}`)
    const mixedLoad = loadItem(mixedTelem)
    need(mixedLoad.text === "load 43%" && mixedLoad.tone === "calm", `mixed load must keep weighted online load: ${JSON.stringify(mixedLoad)}`)
    need(mixedLoad.tip.includes("north: 20%") && mixedLoad.tip.includes("south: 55%") && !mixedLoad.tip.includes("moss-box") && !mixedLoad.tip.includes("SSH connection timed out") && !/offline/i.test(mixedLoad.tip),
      `mixed tooltip must keep online servers and omit offline workers: ${mixedLoad.tip}`)
    const mixedHtml = renderBoard(quietQuests, [
      onlineServer("north", 1.6, 8),
      onlineServer("south", 8.8, 16),
      offlineServer("moss-box"),
    ])
    need(!mixedHtml.includes("gb-alert-inline"), "mixed healthy board must render no inline issue alert")
    const mixedLoadButton = loadButton(mixedHtml)
    need(mixedLoadButton.includes(">load 43%<") && mixedLoadButton.includes('data-tone="calm"'), `mixed board load missing weighted online text: ${mixedLoadButton}`)
    need(!mixedHtml.includes("moss-box") && !mixedHtml.includes("SSH connection timed out") && !mixedHtml.includes("server offline"),
      "mixed rendered board must exclude offline workers")

    // Enabled workers without readings remain eligible, with calm load and the enabled tooltip.
    const enabledTelem = telemetryWith(quietQuests, [{ id: "north", ssh: null, on: true }, offlineServer("moss-box")])
    const enabledLoad = loadItem(enabledTelem)
    need(enabledLoad.text === "1 servers up" && enabledLoad.tip === "north: enabled" && enabledLoad.tone === "calm",
      `enabled worker without readings must remain: ${JSON.stringify(enabledLoad)}`)

    // 3. High online load: warning stays from online load at 85% even with offline workers, without offline details.
    const highTelem = telemetryWith(quietQuests, [onlineServer("north", 6.8, 8), offlineServer("moss-box")])
    need(highTelem.issues.total === 0 && highTelem.issues.summary === "", `high load alone must not create quest issues: ${JSON.stringify(highTelem.issues)}`)
    const highLoad = loadItem(highTelem)
    need(highLoad.text === "load 85%" && highLoad.tone === "bad", `85% online load must warn: ${JSON.stringify(highLoad)}`)
    need(highLoad.tip.includes("north: 85%") && !highLoad.tip.includes("moss-box") && !highLoad.tip.includes("SSH connection timed out") && !/offline/i.test(highLoad.tip),
      `high-load tooltip must keep online load and omit offline workers: ${highLoad.tip}`)
    const highHtml = renderBoard(quietQuests, [onlineServer("north", 6.8, 8), offlineServer("moss-box")])
    need(!highHtml.includes("gb-alert-inline"), "high load alone must render no inline issue alert")
    const highLoadButton = loadButton(highHtml)
    need(highLoadButton.includes(">load 85%<") && highLoadButton.includes('data-tone="bad"'), `high board load missing warning tone: ${highLoadButton}`)
    need(!highHtml.includes("moss-box") && !highHtml.includes("SSH connection timed out"), "high-load rendered board must not include offline workers")

    // 4. Genuine quest issues beside offline workers retain exact counts, summary and issue action.
    const issueTelem = telemetryWith(issueQuests, [onlineServer("north", 2.4, 8), offlineServer("moss-box")], [failedNote])
    need(issueTelem.issues.stuck === 1 && issueTelem.issues.modelLimits === 1 && issueTelem.issues.failedNotes === 1 && issueTelem.issues.total === 3,
      `genuine issue counts must stay exact: ${JSON.stringify(issueTelem.issues)}`)
    need(issueTelem.issues.summary === "1 stuck, 1 at model limit, 1 note unanswered",
      `genuine issue summary must exclude servers: "${issueTelem.issues.summary}"`)
    need(!("offlineServers" in issueTelem.issues) && issueKeys(issueTelem) === "failedNotes,modelLimits,stuck,summary,total",
      `genuine issues must not regain offlineServers: ${issueKeys(issueTelem)}`)
    const issueLoad = loadItem(issueTelem)
    need(issueLoad.text === "load 30%" && issueLoad.tone === "calm", `issue board load must still ignore offline workers: ${JSON.stringify(issueLoad)}`)
    const issueHtml = renderBoard(issueQuests, [onlineServer("north", 2.4, 8), offlineServer("moss-box")], [failedNote])
    const issueAlert = issueHtml.match(/<button[^>]*class="gb-alert-inline"[^>]*>[\s\S]*?<span>([\s\S]*?)<\/span>/)?.[1] ?? ""
    need(issueAlert === "1 stuck, 1 at model limit, 1 note unanswered", `rendered issue action missing exact summary: "${issueAlert}"`)
    need(!issueHtml.includes("server offline") && !issueHtml.includes("moss-box") && !issueHtml.includes("SSH connection timed out"),
      "genuine issue board must not show offline server details")
    need(hasText(issueHtml, "Retry the print layout export."), "failed note must remain visible on the board")
    const issueLoadButton = loadButton(issueHtml)
    need(issueLoadButton.includes(">load 30%<") && issueLoadButton.includes('data-tone="calm"'), `issue board load must only show online load: ${issueLoadButton}`)
  }

console.log("SSR checks passed (all states, guest redaction, chains, today wins, plain telemetry, art, suggestions).")

// ==========================================================================
// PART 2: REAL HEADLESS CHROMIUM TESTS
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in game-board.ts.")
  process.exit(0)
}

const REPO = resolve(import.meta.dir, "../..")
const SHOTS_DIR = process.env.ICHOR_BOARD_SHOTS?.trim()
if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true })

const tmp = mkdtempSync("/tmp/ichor-game-board-")
const procs: Bun.Subprocess[] = []

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once("error", rej)
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const p = typeof a === "object" && a ? a.port : 0
      s.close(() => res(p))
    })
  })
}

symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
const harnessEntry = join(tmp, "harness.tsx")
writeFileSync(harnessEntry, `
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { QuestsView } from ${JSON.stringify(join(REPO, "src/web/game/board.tsx"))}
import { KeysHelp, TipAnnouncer } from ${JSON.stringify(join(REPO, "src/web/game/kit.tsx"))}
import { byKey, leaders, NOW, project, tasks as baseTasks } from ${JSON.stringify(join(REPO, "deploy/made-up.ts"))}

const M = 60_000

function makeRealTodayDataset() {
  // Faithful snapshot of today's real Ichor board (bun deploy/ichor.ts state):
  // 15 actively running/judging/planning, 11 waiting in chains behind Q14/Q15, 10 done today!
  const runningSpecs: [number, string, "working" | "judging" | "planning", number, number, string, string][] = [
    [14, "Every question comes to the God, and the owner answers it there", "working", 0, 5, "lead-sable", "gamma"],
    [15, "Show everything inside Ichor: agents' work and changes, no links to T3 Code", "working", 6, 8, "lead-kestrel", "gamma"],
    [16, "A button that resets the God and starts fresh", "judging", 4, 4, "lead-bramble", "delta"],
    [18, "Great speech to text, through the owner's STT proxy", "working", 4, 6, "lead-vesper", "gamma"],
    [19, "Pictures and videos that work, and drawing on them", "planning", 0, 0, "lead-sable", "delta"],
    [20, "Easier to follow: reply and copy, urgent Gods first, new since your last visit", "working", 3, 7, "lead-kestrel", "gamma"],
    [21, "Choose models from a list, also for the God, with an example text", "working", 7, 8, "lead-bramble", "delta"],
    [28, "Ichor looks after itself when it goes live", "working", 2, 4, "lead-vesper", "gamma"],
    [29, "A phone test that every change has to pass", "judging", 3, 3, "lead-sable", "delta"],
    [30, "Notify only when something is really needed from the owner", "working", 4, 5, "lead-kestrel", "gamma"],
    [31, "The Blood Atlas becomes the start page of a God", "working", 4, 5, "lead-bramble", "delta"],
    [32, "Proof of work, made by Ichor itself, in every workspace", "working", 1, 3, "lead-vesper", "gamma"],
    [33, "Quota inside Ichor, as a dialog", "judging", 4, 4, "lead-sable", "delta"],
    [36, "Any file can be sent to the God", "working", 2, 7, "lead-kestrel", "gamma"],
    [39, "Adding a workspace is a dialog, and easy", "judging", 3, 3, "lead-bramble", "delta"],
  ]
  const qs: any[] = []
  const ts: any[] = []
  for (const [n, title, state, doneN, totalN, hero, srv] of runningSpecs) {
    const id = "rq-" + n
    qs.push({
      id, n, project: project.id, title, goal: title, state, hero, round: 1, at: NOW - (45 - (n % 20)) * M,
      ...(state === "planning" ? { leader: { server: srv, thread: "th-" + n, link: "", model: "atelier/quill:high", started: NOW - 4 * M } } : {}),
      ...(state === "judging" ? { judge: { server: srv, thread: "thj-" + n, link: "", model: "atelier/quill:high", started: NOW - 5 * M } } : {}),
    })
    for (let i = 1; i <= totalN; i++) {
      const tState = i <= doneN ? "done" : i === doneN + 1 && state === "working" ? "running" : "waiting"
      ts.push({
        id: id + "-t" + i, quest: id, n: i, title: "Part " + i, brief: "Part " + i, role: "builder", after: [], state: tState, tries: 1,
        ...(tState === "running" ? { run: { server: srv, thread: "tht-" + n + "-" + i, link: "", model: "atelier/spark:medium", started: NOW - 8 * M } } : {}),
      })
    }
  }
  const waitingSpecs: [number, string, number[]][] = [
    [17, "An inbox where the owner answers everything that waits", [14, 15, 16]],
    [25, "Ask the God for a review, and get the full report in the chat", [14, 15, 16, 17, 18, 19, 20, 21]],
    [27, "The God's own to-do list, always up to date and clean", [14, 15, 16, 17, 18, 19, 20, 21, 25]],
    [34, "An honest time estimate made from the history", [15]],
    [35, "New settings: full width, tabs, search and a tooltip for everything", [14, 15, 16, 17, 18, 19, 20, 21, 25, 27]],
    [37, "Cite a passage in a message to the God", [14, 15, 16, 17, 18, 19, 20, 21, 25, 27]],
    [38, "Voice messages, sent as sound where the model understands it", [14, 15, 16, 17, 18, 19, 20, 21]],
    [41, "Urgent: quests must not all stand in one line", [14]],
    [42, "Schedules the owner can see and change, and threads that clear themselves away", [14, 15, 16, 17, 18, 19, 20]],
    [43, "The same skills on every server, and a small Ichor agent on each machine", [14, 15, 16, 17, 18, 19]],
    [44, "One plain sentence from Leaders and the Angel, and a picture for each quest", [14, 15, 17, 25]],
  ]
  for (const [n, title, behind] of waitingSpecs) {
    qs.push({
      id: "rq-" + n, n, project: project.id, title, goal: title, state: "working", behind, round: 1, at: NOW - 20 * M,
      events: [{ at: NOW - 20 * M, what: "posted" }, { at: NOW - 19 * M, what: "waits", cause: "quest" }],
    })
  }
  const doneTitles = [
    "Ask for proof of work instead of summaries",
    "Keep search scoped cleanly per workspace",
    "Show workspace logo contrast plates in light mode",
    "Speed up initial board paint on phone",
    "Protect secrets before sending orders",
    "Remember collapsed groups per device",
    "Fix touch targets on habit schedules",
    "Add copy button to every God reply",
    "Show real server free memory and core load",
    "Clean up old worktrees automatically",
  ]
  for (let i = 0; i < 10; i++) {
    qs.push({
      ...byKey.delivered!,
      id: "rq-done-" + i,
      n: 4 + i,
      title: doneTitles[i]!,
      hero: leaders[i % leaders.length]!.id,
      at: NOW - (260 - i * 20) * M,
      ended: NOW - (230 - i * 20) * M,
      pushed: NOW - (233 - i * 20) * M,
      events: undefined,
    })
  }
  // Include 6 full-event delivered quests so calibrated ETA works
  qs.push(byKey.delivered_1!, byKey.delivered_2!, byKey.delivered_3!, byKey.delivered_4!, byKey.delivered_5!, byKey.delivered!)
  return {
    quests: qs,
    tasks: [...ts, ...baseTasks],
    notes: [],
    suggestions: [],
    servers: [
      { id: "gamma", ssh: "gamma.internal", on: true, load: { at: NOW, online: true, cores: 46, load1: 31.9, freeGb: 27, totalGb: 64, diskGb: 240, turns: 8 } },
      { id: "delta", ssh: "delta.internal", on: true, load: { at: NOW, online: true, cores: 16, load1: 11.8, freeGb: 20, totalGb: 32, diskGb: 180, turns: 9 } },
    ],
  }
}

type FixtureMode = "small" | "busy60" | "today" | "empty" | "quiet" | "blocked" | "filters"

function makeDataset(mode: FixtureMode) {
  const defaultServers = [
    { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 8, load1: 2.2, freeGb: 19, totalGb: 32, diskGb: 160, turns: 3 } },
    { id: "south", ssh: "south.internal", on: true, load: { at: NOW, online: true, cores: 8, load1: 1.5, freeGb: 24, totalGb: 32, diskGb: 210, turns: 2 } },
  ]
  if (mode === "today") return makeRealTodayDataset()
  if (mode === "empty") return { quests: [], tasks: [], notes: [], suggestions: [], servers: defaultServers }
  if (mode === "quiet") {
    const qs = [
      byKey.asking!,
      byKey.working_tasks!,
      { ...byKey.delivered!, id: "q-quiet-done", n: 91, title: "Quiet reading list", at: NOW - 50 * M, ended: NOW - 18 * M, events: undefined },
    ]
    const ids = new Set(qs.map(q => q.id))
    return {
      quests: qs,
      tasks: baseTasks.filter(t => ids.has(t.quest)),
      notes: [],
      suggestions: [],
      servers: [
        { id: "moss-box", ssh: "moss-box.internal", on: true, load: { at: NOW, online: false, cores: 8, load1: 6.9, freeGb: 2, totalGb: 32, diskGb: 160, turns: 0, error: "SSH connection timed out" } },
      ],
    }
  }
  if (mode === "blocked") {
    const qs = [byKey.asking!, byKey.stuck_rounds!, byKey.working_wants!]
    const ids = new Set(qs.map(q => q.id))
    const failed = { id: "m-failed-note", project: project.id, from: "you" as const, by: "owner", text: "Retry the print layout export.", at: NOW - 7 * M, note: "open" as const, state: "failed" as const }
    return {
      quests: qs,
      tasks: baseTasks.filter(t => ids.has(t.quest)),
      notes: [failed],
      suggestions: [],
      servers: [
        { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 8, load1: 2.4, freeGb: 20, totalGb: 32, diskGb: 180, turns: 4 } },
        { id: "moss-box", ssh: "moss-box.internal", on: true, load: { at: NOW, online: false, cores: 8, load1: 7.1, freeGb: 0, totalGb: 32, diskGb: 160, turns: 0, error: "SSH connection timed out" } },
      ],
    }
  }
  if (mode === "small") {
    const qs = [
      byKey.asking!,
      byKey.working_tasks!,
      { ...byKey.delivered!, id: "q-today-s1", n: 90, title: "Clean mobile reading header", at: NOW - 45 * M, ended: NOW - 15 * M, events: undefined },
    ]
    const ids = new Set(qs.map(q => q.id))
    return { quests: qs, tasks: baseTasks.filter(t => ids.has(t.quest)), notes: [], suggestions: [], servers: defaultServers }
  }
  // busy60: 2 needs-you quests + 1 separate suggestion + 5 running + 10 chained + 3 other waits + 3 today wins + 37 older done
  const openPick = [
    byKey.asking!,
    byKey.push_ask!,
    byKey.working_tasks!,
    byKey.working_checks_only!,
    byKey.judging_round2!,
    byKey.planning!,
    byKey.going!,
    byKey.posted_wait_room!,
    byKey.planning_wait_limit!,
    byKey.paused_working!,
  ]
  const chains = Array.from({ length: 10 }, (_, i) => ({
    id: "q-chain-11-" + i,
    n: 40 + i,
    project: project.id,
    title: [
      "Group bookmarks by tag and reading time",
      "Sync highlight colors across devices",
      "Export annotated quotes to markdown",
      "Remember sort order per reading folder",
      "Add keyboard shortcut for quick archive",
      "Show estimated reading minutes on cards",
      "Pin favorite study lists to the top",
      "Compact print stylesheet for study notes",
      "Warn before deleting a folder with notes",
      "Auto-save draft annotations offline",
    ][i]!,
    goal: "Follow-up improvement after quest 11.",
    state: "working" as const,
    behind: i < 8 ? [11, 14, 15] : [14],
    round: 1,
    at: NOW - (35 - i) * M,
    events: [{ at: NOW - (35 - i) * M, what: "posted" as const }, { at: NOW - (34 - i) * M, what: "waits" as const, cause: "quest" as const }],
  }))
  const todayWins = [
    { ...byKey.delivered!, id: "q-today-1", n: 35, title: "Offline draft autosave for notes", at: NOW - 180 * M, ended: NOW - 150 * M, events: undefined, pushed: NOW - 153 * M },
    { ...byKey.delivered!, id: "q-today-2", n: 36, title: "Quick keyboard search jump", at: NOW - 130 * M, ended: NOW - 95 * M, events: undefined, pushed: NOW - 98 * M },
    { ...byKey.delivered!, id: "q-today-3", n: 37, title: "Dark contrast pass on tabs", at: NOW - 75 * M, ended: NOW - 40 * M, events: undefined, pushed: NOW - 43 * M },
  ]
  const olderDone = [
    byKey.delivered_1!,
    byKey.delivered_2!,
    byKey.delivered_3!,
    byKey.delivered_4!,
    byKey.delivered_5!,
    byKey.delivered!,
    byKey.stopped!,
    ...Array.from({ length: 30 }, (_, i) => ({
      ...byKey.delivered!,
      id: "q-old-" + i,
      n: 100 + i,
      title: "Earlier shipped polish #" + (100 + i),
      hero: leaders[i % leaders.length]!.id,
      at: NOW - (1500 + i * 90) * M,
      ended: NOW - (1465 + i * 90) * M,
      events: undefined,
      pushed: NOW - (1468 + i * 90) * M,
    })),
  ]
  const allQ = [...openPick, ...chains, ...todayWins, ...olderDone]
  const notes = [
    { id: "m-n1", project: project.id, from: "you" as const, by: "owner", text: "Add weekly CSV export for study logs.", at: NOW - 6 * M, note: "open" as const },
  ]
  const suggestions = [
    {
      id: "m-s1",
      project: project.id,
      from: "god" as const,
      text: "",
      at: NOW - 14 * M,
      suggest: {
        key: "s-judge",
        kind: "model" as const,
        tier: "judge" as const,
        was: "atelier/spark:medium",
        model: "atelier/quill:high",
        why: "Cuts round-2 Angel retries on UI quests.",
        state: "open" as const,
      },
    },
  ]
  if (mode === "filters") {
    const qs = [byKey.asking!, byKey.working_tasks!, { ...byKey.posted!, title: "Marigold bookmarks" }, todayWins[0]!]
    return { quests: qs, tasks: baseTasks.filter(t => qs.some(q => q.id === t.quest)), notes: [], suggestions, servers: defaultServers }
  }
  return { quests: allQ, tasks: baseTasks, notes, suggestions, servers: defaultServers }
}

function Harness() {
  const [mode, setMode] = useState<FixtureMode>("busy60")
  const [guest, setGuest] = useState(false)
  const [data, setData] = useState(() => makeDataset("busy60"))
  const [opened, setOpened] = useState<string[]>([])
  const [orders, setOrders] = useState<string[]>([])

  useEffect(() => {
    ;(window as any).__boardTest = {
      setMode: (m: FixtureMode, asGuest = false) => {
        setMode(m)
        setGuest(asGuest)
        setData(makeDataset(m))
      },
      mutateQuest: (id: string, nextState: string) => {
        setData(cur => ({
          ...cur,
          quests: cur.quests.map(q =>
            q.id === id
              ? {
                  ...q,
                  state: nextState as any,
                  round: q.round + 1,
                  ...(nextState === "delivered" ? { ended: NOW - 10_000 } : {}),
                }
              : q,
          ),
        }))
      },
      finishTask: (questId: string) => {
        setData(cur => ({
          ...cur,
          tasks: cur.tasks.map(t => (t.quest === questId && t.state === "running" ? { ...t, state: "done" as const } : t)),
        }))
      },
      getOpened: () => opened,
      getOrders: () => orders,
    }
  }, [opened, orders])

  return (
    <div className="gb-shell" style={{ height: "100dvh" }}>
      <header className="gb-topbar bar-top">
        <h2 className="gb-topbar-title">{mode === "today" ? "Ichor — Quests (live today)" : "Lantern — Quests"}{guest ? " (guest)" : ""}</h2>
      </header>
      <div className="gb-panel panel">
        <QuestsView
          quests={data.quests}
          tasks={data.tasks}
          leaders={leaders}
          servers={data.servers}
          project={project}
          messages={mode === "filters" ? [
            { id: "m-cover", project: project.id, from: "god", text: "Keep the indigo cover?", asks: true, at: NOW - M },
          ] : undefined}
          notes={data.notes}
          suggestions={data.suggestions}
          chosen=""
          guest={guest}
          now={NOW}
          onHistory={() => setOrders(o => [...o, "history"])}
          onOpenQuest={q => setOpened(o => [...o, q.id])}
          onSuggest={(id, what) => { setOrders(o => [...o, "suggest:" + id + ":" + what]); return true }}
          tell={(id, what) => { setOrders(o => [...o, id + ":" + what]); return true }}
        />
      </div>
      <TipAnnouncer />
      <KeysHelp />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`)

const built = await Bun.build({
  entrypoints: [harnessEntry],
  outdir: join(tmp, "dist"),
  target: "browser",
  format: "esm",
  publicPath: "/assets/",
})
need(built.success, `Failed to build browser harness: ${built.logs.map(l => l.message).join("\n")}`)

const distDir = join(tmp, "dist")
const tokensCss = readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8")
const styleCss = readFileSync(join(REPO, "src/web/style.css"), "utf8")
const nowCss = readFileSync(join(REPO, "src/web/now.css"), "utf8")
const kitCss = readFileSync(join(REPO, "src/web/game/kit.css"), "utf8")
const goliveCss = readFileSync(join(REPO, "src/web/game/golive.css"), "utf8")
const boardCss = readFileSync(join(REPO, "src/web/game/board.css"), "utf8")
const htmlPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Board Test</title><style>${tokensCss}\n${styleCss}\n${nowCss}\n${kitCss}\n${goliveCss}\n${boardCss}</style></head><body><div id="app"></div><script type="module" src="/assets/harness.js"></script></body></html>`

const port = await freePort()
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const p = new URL(req.url).pathname
    if (p.startsWith("/assets/")) return new Response(Bun.file(join(distDir, p.slice("/assets/".length))))
    return new Response(htmlPage, { headers: { "content-type": "text/html; charset=utf-8" } })
  },
})

async function cleanup() {
  srv.stop(true)
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })
  procs.push(chrome)

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP timeout")), 15_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); return }
      }
      clearTimeout(timer); rej(new Error(`Chrome exited: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  const pageErrors: string[] = []
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (m.method === "Runtime.exceptionThrown") {
      pageErrors.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "exception")
    }
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const waitFor = async (expr: string, label: string, ms = 10_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(35)
    }
    throw new Error(`Timeout waiting for ${label}${pageErrors.length ? `; pageErrors=${pageErrors.join(" | ")}` : ""}`)
  }
  const setViewport = async (w: number, h: number, mobile: boolean, theme: "dark" | "light") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
    await evalPage(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    await Bun.sleep(160)
    await evalPage(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
  }
  const pressKey = async (key: string, code = key) => {
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, text: key.length === 1 ? key : "" })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code })
    await Bun.sleep(40)
  }
  const maybeShot = async (name: string) => {
    if (!SHOTS_DIR) return
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(SHOTS_DIR, name), Buffer.from(data, "base64"))
  }

  await setViewport(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/` })
  await waitFor(`document.querySelector(".gb-root")`, "board root")
  await Bun.sleep(120)

  // A. Check 360, 390, 1440 in dark & light:
  //    - zero horizontal overflow, >= 16px inputs, >= 44px phone targets
  //    - above-the-fold proof: 1440 sees ALL 3 needing + ALL 5 running; 390 sees ALL 3 needing + >= 2 running!
  for (const [w, h, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(w, h, mobile, theme)
      const audit = await evalPage<{
        overflow: string[]
        smallInputs: string[]
        smallTargets: string[]
        youVisible: number
        suggestVisible: number
        runVisible: number
        beingsCount: number
        headHasNoGold: boolean
        chainVisible: boolean
      }>(`(() => {
        const overflow = [];
        for (const el of [document.documentElement, document.body, document.querySelector(".gb-shell"), document.querySelector(".gb-panel"), document.querySelector(".gb-root")]) {
          if (!el) continue;
          if (el.scrollWidth > el.clientWidth + 1) {
            const culprits = [...el.querySelectorAll("*")].filter(c => c.getBoundingClientRect().right > el.getBoundingClientRect().right + 1).slice(0, 4).map(c => c.tagName + "." + c.className + "(" + Math.round(c.getBoundingClientRect().right) + ")");
            overflow.push(el.className + "(" + el.scrollWidth + ">" + el.clientWidth + "; " + culprits.join(",") + ")");
          }
        }
        const smallInputs = [];
        for (const el of document.querySelectorAll("input, select, textarea")) {
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (fs < 16) smallInputs.push(el.tagName + ":" + fs);
        }
        const smallTargets = [];
        if (${mobile}) {
          const filters = document.querySelector(".gb-state-tabs");
          const done = filters?.querySelector('[data-group="done"]');
          if (!done || filters.scrollWidth > filters.clientWidth + 1) overflow.push("Done filter needs sideways scrolling");
          for (const el of document.querySelectorAll(".gb-search, .gb-select, .gb-ftab, .gb-done-toggle, .gb-row [data-main-button]")) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.height < 43.5) smallTargets.push(el.className + ":" + Math.round(r.height));
          }
        }
        const inView = sel => [...document.querySelectorAll(sel)].filter(el => {
          const r = el.getBoundingClientRect();
          return r.height > 0 && r.top >= 0 && r.bottom <= ${h} + 2;
        }).length;
        const head = document.querySelector(".gb-head");
        const headStyle = head ? getComputedStyle(head) : null;
        return {
          overflow,
          smallInputs,
          smallTargets,
          youVisible: inView('.gb-row[data-row="you"]'),
          suggestVisible: inView('.suggest-card'),
          runVisible: inView('.gb-row[data-row="run"]'),
          beingsCount: document.querySelectorAll('.gb-row[data-row="run"] [data-being]').length,
          headHasNoGold: !head?.getAttribute("data-tone") && (!headStyle || headStyle.borderTopWidth === "0px"),
          chainVisible: document.body.textContent.includes("wait for Quest 11"),
        };
      })()`)
      need(!audit.overflow.length, `${w}x${h} ${theme}: horizontal overflow: ${audit.overflow.join(", ")}`)
      need(!audit.smallInputs.length, `${w}x${h} ${theme}: inputs < 16px: ${audit.smallInputs.join(", ")}`)
      need(!audit.smallTargets.length, `${w}x${h} ${theme}: phone targets < 44px: ${audit.smallTargets.join(", ")}`)
      need(audit.headHasNoGold, `${w}x${h} ${theme}: page head must have no frame/gold`)
      need(audit.beingsCount >= 5, `${w}x${h} ${theme}: expected Leader beings on all 5 running quests, got ${audit.beingsCount}`)
      need(audit.chainVisible, `${w}x${h} ${theme}: chain 'wait for Quest 11' missing`)
      if (w === 1440) {
        need(audit.youVisible >= 2 && audit.suggestVisible >= 1 && audit.runVisible >= 5,
          `1440x900 ${theme}: expected ALL 2 needing (${audit.youVisible}), 1 suggestion (${audit.suggestVisible}) and ALL 5 running (${audit.runVisible}) visible without scrolling`)
      }
      if (w === 390) {
        need(audit.youVisible >= 2 && audit.suggestVisible >= 1 && audit.runVisible >= 2,
          `390x844 ${theme}: expected ALL 2 needing (${audit.youVisible}), 1 suggestion (${audit.suggestVisible}) and >= 2 running (${audit.runVisible}) visible without scrolling`)
      }

      if (w === 390 || w === 1440) {
        await maybeShot(`after-60-${w}-${theme}.png`)
      }
    }
  }

  // B. Unfold-in-place test on 390px phone: clicking a row unfolds steps (>=12px), GoLiveCard, Change, Stop, Details
  {
    await setViewport(390, 844, true, "dark")
    await evalPage(`document.querySelector('.gb-row[data-quest="q-push-ask"] .gb-row-main').click()`)
    await Bun.sleep(100)
    const unfolded = await evalPage<{ open: boolean; hasGoLive: boolean; hasChange: boolean; stepFontPx: number }>(`(() => {
      const row = document.querySelector('.gb-row[data-quest="q-push-ask"]');
      const lbl = row?.querySelector(".gb-step-label");
      return {
        open: row?.getAttribute("data-expanded") === "true",
        hasGoLive: Boolean(row?.querySelector('[data-golive-card="true"]')) && row?.querySelectorAll(".gl-row").length === 3,
        hasChange: row?.textContent?.includes("Change something") ?? false,
        stepFontPx: lbl ? parseFloat(getComputedStyle(lbl).fontSize) : 0,
      };
    })()`)
    need(unfolded.open && unfolded.hasGoLive && unfolded.hasChange && unfolded.stepFontPx >= 12,
      `Unfold-in-place failed: ${JSON.stringify(unfolded)}`)
    await maybeShot("after-unfolded-390-dark.png")
    // Collapse back
    await evalPage(`document.querySelector('.gb-row[data-quest="q-push-ask"] .gb-row-main').click()`)
    await Bun.sleep(60)
  }

  // C. Real board of today (15 running, 11 waiting in chains behind Q14/Q15, 10 live today)
  {
    await evalPage(`window.__boardTest.setMode("today", false)`)
    await Bun.sleep(120)
    for (const [w, h, mobile] of [[390, 844, true], [1440, 900, false]] as const) {
      await setViewport(w, h, mobile, "dark")
      const realAudit = await evalPage<{ overflow: boolean; chain14: boolean; runVisible: number; liveTodayCount: number }>(`(() => ({
        overflow: document.querySelector(".gb-root").scrollWidth > document.querySelector(".gb-root").clientWidth + 1,
        chain14: document.body.textContent.includes("wait for Quest 14"),
        runVisible: [...document.querySelectorAll('.gb-row[data-row="run"]')].filter(e => e.getBoundingClientRect().bottom <= ${h} + 2).length,
        liveTodayCount: document.querySelectorAll(".gb-win-item").length,
      }))()`)
      need(!realAudit.overflow && realAudit.chain14 && realAudit.runVisible >= (mobile ? 4 : 8) && realAudit.liveTodayCount === 10,
        `Real today board audit failed at ${w}px: ${JSON.stringify(realAudit)}`)
      await maybeShot(`after-real-${w}-dark.png`)
    }
  }

  // C2. Quiet (offline-only servers) and blocked (genuine issues beside offline workers) boards at 360, 390 and 1440 px
  for (const [mode, w, h, mobile] of [
    ["quiet", 360, 800, true],
    ["quiet", 390, 844, true],
    ["quiet", 1440, 900, false],
    ["blocked", 360, 800, true],
    ["blocked", 390, 844, true],
    ["blocked", 1440, 900, false],
  ] as const) {
    await evalPage(`window.__boardTest.setMode(${JSON.stringify(mode)}, false)`)
    await Bun.sleep(100)
    await setViewport(w, h, mobile, "dark")
    await evalPage(`(() => {
      const panel = document.querySelector(".gb-panel");
      if (panel) panel.scrollTop = 0;
      document.querySelector('[data-group="all"]')?.click();
    })()`)
    await Bun.sleep(80)
    const audit = await evalPage<{
      overflow: string[]
      clipped: string[]
      smallTargets: string[]
      hasAlert: boolean
      alertText: string
      alertVisible: boolean
      loadText: string
      loadTone: string
      loadVisible: boolean
      hasOfflineDetails: boolean
    }>(`(() => {
      const overflow = [];
      for (const el of [document.documentElement, document.body, document.querySelector(".gb-shell"), document.querySelector(".gb-panel"), document.querySelector(".gb-root"), document.querySelector(".gb-head")]) {
        if (!el) continue;
        if (el.scrollWidth > el.clientWidth + 1) overflow.push((el.className || el.tagName) + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
      }
      const clipped = [];
      for (const el of document.querySelectorAll(".gb-summary-row, .gb-summary-line, .gb-alert-inline, .gb-dev-line, .gb-dev-item, .gb-state-tabs, .gb-ftab")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && (r.left < -1 || r.right > innerWidth + 1 || r.top < -1)) clipped.push((el.className || el.tagName) + ":" + Math.round(r.left) + "," + Math.round(r.right));
      }
      const smallTargets = [];
      if (${mobile ? "true" : "false"}) {
        for (const el of document.querySelectorAll(".gb-dev-item, .gb-ftab, .gb-history-link, .gb-alert-inline, .gb-row [data-main-button]")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.height < 43.5) smallTargets.push(el.className + ":" + Math.round(r.height));
        }
      }
      const alert = document.querySelector(".gb-alert-inline");
      const alertRect = alert?.getBoundingClientRect();
      const load = document.querySelector('[data-telem="load"]');
      const loadRect = load?.getBoundingClientRect();
      const text = document.body.textContent || "";
      return {
        overflow,
        clipped,
        smallTargets,
        hasAlert: Boolean(alert),
        alertText: alert?.textContent?.trim() ?? "",
        alertVisible: !!alertRect && alertRect.top >= 0 && alertRect.bottom <= ${h} + 2 && alertRect.left >= -1 && alertRect.right <= innerWidth + 1,
        loadText: load?.textContent?.trim() ?? "",
        loadTone: load?.getAttribute("data-tone") ?? "",
        loadVisible: !!loadRect && loadRect.top >= 0 && loadRect.bottom <= ${h} + 2 && loadRect.left >= -1 && loadRect.right <= innerWidth + 1,
        hasOfflineDetails: /moss-box|SSH connection timed out|server offline|[0-9]+ offline/i.test(text),
      };
    })()`)
    const tag = `${mode} board at ${w}x${h}`
    need(await evalPage(`!document.querySelector(".gb-summary-line, .gb-summary-row:not(:has(.gb-alert-inline))")`),
      `${tag}: no forecast should leave only the issue action, if present`)
    need(!audit.overflow.length, `${tag}: horizontal overflow: ${audit.overflow.join(", ")}`)
    need(!audit.clipped.length, `${tag}: clipped header content: ${audit.clipped.join(", ")}`)
    need(!audit.smallTargets.length, `${tag}: phone targets < 44px: ${audit.smallTargets.join(", ")}`)
    need(audit.loadVisible && audit.loadText, `${tag}: load telemetry must be visible`)
    need(!audit.hasOfflineDetails, `${tag}: offline server details leaked into board text`)
    if (mode === "quiet") {
      need(!audit.hasAlert, `${tag}: offline-only quiet board must have no issue alert`)
      need(audit.loadText === "no servers" && audit.loadTone === "calm", `${tag}: quiet load must be neutral, got ${audit.loadText} (${audit.loadTone})`)
      await evalPage(`document.querySelector('[data-telem="load"]')?.focus()`)
      let tip = ""
      for (let i = 0; i < 20 && !tip; i++) {
        await Bun.sleep(25)
        tip = await evalPage<string>(`document.querySelector(".gk-tip-pop")?.textContent ?? ""`)
      }
      await evalPage(`document.querySelector('[data-telem="load"]')?.blur()`)
      need(tip.includes("No servers reported.") && !tip.includes("moss-box") && !tip.includes("SSH connection timed out") && !/offline/i.test(tip),
        `${tag}: quiet load tooltip must be neutral: ${tip}`)
    } else {
      need(audit.hasAlert && audit.alertVisible, `${tag}: blocked board must show visible issue alert`)
      need(audit.alertText === "1 stuck, 1 at model limit, 1 note unanswered", `${tag}: wrong issue summary: ${audit.alertText}`)
      need(audit.loadText === "load 30%" && audit.loadTone === "calm", `${tag}: blocked board must show online load only, got ${audit.loadText} (${audit.loadTone})`)
      await evalPage(`document.querySelector('[data-telem="load"]')?.focus()`)
      let tip = ""
      for (let i = 0; i < 20 && !tip; i++) {
        await Bun.sleep(25)
        tip = await evalPage<string>(`document.querySelector(".gk-tip-pop")?.textContent ?? ""`)
      }
      await evalPage(`document.querySelector('[data-telem="load"]')?.blur()`)
      need(tip.includes("north: 30%") && !tip.includes("moss-box") && !tip.includes("SSH connection timed out") && !/offline/i.test(tip),
        `${tag}: blocked load tooltip must keep online load only: ${tip}`)
      await evalPage(`document.querySelector(".gb-alert-inline")?.click()`)
      let pressed = false
      for (let i = 0; i < 30 && !pressed; i++) {
        await Bun.sleep(30)
        pressed = await evalPage<boolean>(`document.querySelector('[data-group="you"]')?.getAttribute("aria-pressed") === "true"`)
      }
      need(pressed, `${tag}: issue action must filter the board to Needs you`)
      const afterIssue = await evalPage<{ rows: number; alert: boolean }>(`(() => ({
        rows: document.querySelectorAll('.gb-row[data-row="you"]').length,
        alert: Boolean(document.querySelector(".gb-alert-inline")),
      }))()`)
      need(afterIssue.rows >= 1 && afterIssue.alert, `${tag}: issue action must keep genuine problems visible: ${JSON.stringify(afterIssue)}`)
    }
    await evalPage(`document.querySelector('[data-group="all"]')?.click()`)
    await Bun.sleep(60)
  }

  // D. Guest mode in browser
  await evalPage(`window.__boardTest.setMode("busy60", true)`)
  await setViewport(390, 844, true, "dark")
  await Bun.sleep(100)
  const guestAudit = await evalPage<{ hasDevLine: boolean; beings: number; cardBtns: number; hasForOwner: boolean }>(`(() => ({
    hasDevLine: Boolean(document.querySelector(".gb-dev-line")),
    beings: document.querySelectorAll("[data-being]").length,
    cardBtns: document.querySelectorAll(".gb-row button").length,
    hasForOwner: document.body.textContent.includes("Waits for the owner"),
  }))()`)
  need(!guestAudit.hasDevLine && guestAudit.beings === 0 && guestAudit.cardBtns === 0 && guestAudit.hasForOwner,
    `Guest browser audit failed: ${JSON.stringify(guestAudit)}`)
  await maybeShot("after-guest-390-dark.png")

  // Each filter keeps workspace totals while search and live changes narrow its rows.
  for (const guest of [true, false]) {
    await evalPage(`window.__boardTest.setMode("filters", ${guest})`)
    const groups = ["all", "you", "run", "wait", "done"]
    const labels = ["All", guest ? "For owner" : "Needs you", "Running", "Waiting", "Done"]
    const needs = guest ? ["q-asking"] : ["q-asking", "ask:m-cover"]
    const all = [...needs, "q-working", "q-posted", "q-today-1"]
    const initial = [all.length, needs.length, 1, 1, 1]
    const snapshot = `(() => {
      const buttons = [...document.querySelectorAll(".gb-state-tabs button")];
      return {
        groups: buttons.map(b => b.dataset.group),
        labels: buttons.map(b => b.firstElementChild.textContent),
        totals: buttons.map(b => Number(b.querySelector(".gb-ftab-n")?.textContent ?? 0)),
        active: buttons.filter(b => b.getAttribute("aria-pressed") === "true").map(b => b.dataset.group),
        rows: [...document.querySelectorAll(".gb-deck .gb-row[data-quest], .gb-deck .gb-need-item, .gb-deck .gb-win-item")].map(r => r.dataset.quest ?? r.dataset.need).sort(),
        suggestions: document.querySelectorAll(".gb-deck .suggest-card").length,
        query: document.querySelector(".gb-search").value,
        summary: !!document.querySelector(".gb-summary-line, .gb-summary-row"),
      };
    })()`
    const expectBoard = async (group: string, rows: string[], totals = initial, query = "") => {
      const expected = { groups, labels, totals, active: [group], rows: [...rows].sort(),
        suggestions: !guest && group === "all" && !query ? 1 : 0, query, summary: false }
      // Wait for React transitions and animated CountUp badges to settle.
      const json = JSON.stringify(expected)
      await waitFor(`JSON.stringify(${snapshot}) === ${JSON.stringify(json)}`, json).catch(async error => {
        throw new Error(`${error}; actual board: ${JSON.stringify(await evalPage(snapshot))}`)
      })
    }
    const select = (group: string) => evalPage(`document.querySelector('.gb-ftab[data-group="${group}"]').click()`)
    await expectBoard("all", all)
    await select("you")
    await expectBoard("you", needs)
    await select("done")
    await expectBoard("done", ["q-today-1"])
    await select("run")
    await expectBoard("run", ["q-working"])
    await select("wait")
    await expectBoard("wait", ["q-posted"])
    await evalPage(`(() => {
      const input = document.querySelector(".gb-search");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "marigold");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await expectBoard("wait", ["q-posted"], initial, "marigold")
    const mutate = (state: string) => evalPage(`window.__boardTest.mutateQuest("q-posted", "${state}")`)
    const running = [all.length, needs.length, 2, 0, 1]
    await mutate("planning")
    await expectBoard("wait", [], running, "marigold")
    await select("run")
    await expectBoard("run", ["q-posted"], running, "marigold")
    await evalPage(`document.querySelector(".gb-search-clear").click()`)
    await expectBoard("run", ["q-working", "q-posted"], running)
    await mutate("posted")
    await expectBoard("run", ["q-working"])
    await select("wait")
    await expectBoard("wait", ["q-posted"])
    await mutate("planning")
    await expectBoard("wait", [], running)
    await select("done")
    await expectBoard("done", ["q-today-1"], running)
    await mutate("delivered")
    const delivered = [all.length, needs.length, 1, 0, 2]
    await expectBoard("done", ["q-today-1", "q-posted"], delivered)
    await select("all")
    await expectBoard("all", all, delivered)
  }

  // Restore busy60 owner mode at 1440 dark
  await evalPage(`window.__boardTest.setMode("busy60", false)`)
  await setViewport(1440, 900, false, "dark")
  await Bun.sleep(100)

  // E. Filter by typing, state tabs, Leader select
  {
    const search = (query: string) => evalPage(`(() => {
      const inp = document.querySelector(".gb-search");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(inp, ${JSON.stringify(query)});
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await search("no-such-quest")
    const canRecover = await evalPage<boolean>(`(() => {
      const reset = [...document.querySelectorAll(".gb-root button")].find(b => b.textContent.includes("Show all quests"));
      if (!reset || !document.body.innerText.includes("No quests match this filter")) return false;
      reset.click();
      return true;
    })()`)
    need(canRecover, "A hidden suggestion must not suppress the empty search message and Show all quests")
    let restored = false
    for (let i = 0; i < 30 && !restored; i++) {
      await Bun.sleep(30)
      restored = await evalPage<boolean>(`!document.querySelector(".gb-search").value && !!document.querySelector(".gb-deck .suggest-card")`)
    }
    need(restored, "Show all quests must clear the search and restore suggestions")

    await search("chime")
    await Bun.sleep(80)
    const searchCount = await evalPage<number>(`document.querySelectorAll(".gb-deck [data-quest]:not([data-motion-caption])").length`)
    need(searchCount === 1, `Search for 'chime' expected 1 quest, got ${searchCount}`)
    await evalPage(`document.querySelector(".gb-search-clear").click()`)
    await Bun.sleep(60)

    await evalPage(`(() => {
      const sel = document.querySelector(".gb-select");
      sel.value = "lead-kestrel";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(80)
    const kestrelCount = await evalPage<number>(`document.querySelectorAll(".gb-deck [data-quest]:not([data-motion-caption])").length`)
    need(kestrelCount >= 1 && kestrelCount < 20, `Leader filter Kestrel expected subset, got ${kestrelCount}`)
    await evalPage(`(() => {
      const sel = document.querySelector(".gb-select");
      sel.value = "all";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(60)
  }

  // F. Keyboard navigation: j inside search does not steal; blur then j, k, Enter, ?
  {
    const selBeforeType = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    await evalPage(`document.querySelector(".gb-search").focus()`)
    await pressKey("j", "KeyJ")
    const selWhileTyping = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(selWhileTyping === selBeforeType, "Typing j inside search must not change selection")
    await evalPage(`document.activeElement?.blur()`)
    await Bun.sleep(40)

    await pressKey("j", "KeyJ")
    const sel1 = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(!!sel1, "Pressing j must select first quest")
    await pressKey("j", "KeyJ")
    const sel2 = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(!!sel2 && sel2 !== sel1, `Pressing j again must advance selection (${sel1} -> ${sel2})`)
    await pressKey("k", "KeyK")
    const selBack = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(selBack === sel1, `Pressing k must return to ${sel1}, got ${selBack}`)
    await pressKey("Enter", "Enter")
    const opened = await evalPage<string[]>(`window.__boardTest.getOpened()`)
    need(opened.includes(sel1!), `Pressing Enter must open ${sel1}`)

    await pressKey("?", "Slash")
    await Bun.sleep(80)
    need(await evalPage<boolean>(`Boolean(document.querySelector(".gk-sheet"))`), "Pressing ? must open KeysHelp")
    await pressKey("Escape", "Escape")
    await Bun.sleep(80)
    need(await evalPage<boolean>(`!document.querySelector(".gk-sheet")`), "Pressing Escape must close KeysHelp")
  }

  // G. Real-event moments: part-done fill + quest going live lights up in Live today!
  {
    const beforeScroll = await evalPage<number>(`document.querySelector(".gb-panel").scrollTop`)
    await evalPage(`window.__boardTest.finishTask("q-working")`)
    // Wait for the mark itself: a fixed pause is too short when the other check parts load the machine.
    for (let i = 0; i < 100 && !await evalPage<boolean>(`Boolean(document.querySelector('[data-quest="q-working"][data-part-done="true"]'))`); i++) await Bun.sleep(30)
    const partDone = await evalPage<{ ids: string[]; scroll: number }>(`(() => ({
      ids: [...document.querySelectorAll('[data-quest][data-part-done="true"]')].map(e => e.getAttribute("data-quest")),
      scroll: document.querySelector(".gb-panel").scrollTop,
    }))()`)
    need(partDone.ids.includes("q-working"), `Expected q-working to mark part-done, got ${JSON.stringify(partDone.ids)}`)
    need(Math.abs(partDone.scroll - beforeScroll) <= 2, "Scroll jumped on part-done update")

    // Now quest goes live -> moves to Live today and lights up with data-just-live="true"!
    await evalPage(`window.__boardTest.mutateQuest("q-working", "delivered")`)
    let liveMoment = false
    for (let i = 0; i < 100 && !liveMoment; i++) {
      await Bun.sleep(30)
      liveMoment = await evalPage<boolean>(`Boolean(document.querySelector('.gb-win-item[data-quest="q-working"][data-just-live="true"]'))`)
    }
    need(liveMoment, "Quest transitioning to delivered must move to Live today and light up with data-just-live=true")
  }

  // H. 60 quests smoothness under 4x CPU throttling
  {
    await evalPage(`window.__boardTest.setMode("busy60", false)`)
    await setViewport(390, 844, true, "dark")
    await cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
    const perf = await evalPage<{ frames: number; medianMs: number; p90Ms: number; maxMs: number }>(`new Promise(resolve => {
      const panel = document.querySelector(".gb-panel");
      const deltas = [];
      let last = performance.now();
      let step = 0;
      function tick(now) {
        deltas.push(now - last);
        last = now;
        panel.scrollTop = (step % 2 === 0 ? 180 : 360) + step * 12;
        step++;
        if (step < 24) requestAnimationFrame(tick);
        else {
          deltas.shift();
          deltas.sort((a, b) => a - b);
          resolve({
            frames: deltas.length,
            medianMs: Math.round(deltas[Math.floor(deltas.length * 0.5)] * 10) / 10,
            p90Ms: Math.round(deltas[Math.floor(deltas.length * 0.9)] * 10) / 10,
            maxMs: Math.round(deltas[deltas.length - 1] * 10) / 10,
          });
        }
      }
      requestAnimationFrame(tick);
    })`)
    await cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
    console.log(`60-quest 4x CPU scroll perf: median=${perf.medianMs}ms p90=${perf.p90Ms}ms max=${perf.maxMs}ms (${perf.frames} frames)`)
    need(perf.medianMs < 40, `60-quest scroll under 4x CPU too slow: median=${perf.medianMs}ms`)
  }

  console.log("Browser checks passed (360/390/1440 dark & light, above-the-fold, unfold-in-place, real today board, live moment, 60q @ 4x CPU).")
} finally {
  await cleanup()
}
