/**
 * Tests for moving Tavern notes into Quest details and History ("Notes without a quest"):
 * - Checks old-link parsing and Board tabs first (before importing new modules) so it fails
 *   for those exact reasons on the old code rather than for a missing file.
 * - Covers: quest without notes, quest with only notes, quest with 110 notes (newest first,
 *   20 at a time, all 110 reachable, link to oldest), running/stopped/live quests,
 *   History notes without a quest and with a missing quest, empty workspace History,
 *   archived workspace, guest isolation, no-note-lost partition invariant, every old link form.
 * - Where Chromium is installed, opens real old links at 390 px and checks visibility,
 *   110-note pagination, unsent draft persistence, and non-looping Back navigation, plus
 *   checks at 390x844, 360x740 and 1440x900 that old History note links keep
 *   document.body.scrollTop at 0, keep .app and the phone tab bar aligned to innerHeight,
 *   and still scroll the notes fold or linked note into view inside .hist-page.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Leader, Project, Quest, Task, Tavern, User } from "../../src/types.ts"
import { resolveView } from "../../src/web/workspace-view.ts"
import * as boardMod from "../../src/web/game/board.tsx"
import { HistoryPage } from "../../src/web/game/history.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import * as searchMod from "../../src/web/game/search.tsx"
import { canSee, parseRoute, resolveRouteName, routes } from "../../src/web/routes.ts"
import { fakeTs } from "../fake-ts.ts"
import { findChromium } from "../logo-shots.ts"
import { started } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")

// ==========================================================================
// 1. OLD-CODE-FIRST CHECKS (missing Tavern tab, removed route, old links, Search label)
//    Runs before importing src/web/game/notes.tsx so old code fails for behavior, not missing file.
// ==========================================================================

{
  // 1a. workspace-tavern must be removed from the route table
  need(
    !routes.some(r => (r.name as string) === "workspace-tavern"),
    "workspace-tavern must be removed from src/web/routes.ts",
  )

  // 1b. Board tabs must be Quests, To-do, Heroes, Trophies (no Tavern)
  const boardTabs = (boardMod as { BOARD_TABS?: readonly { id: string; label: string }[] }).BOARD_TABS
  if (boardTabs) {
    const ids = boardTabs.map(t => t.id)
    const labels = boardTabs.map(t => t.label)
    need(
      ids.join(",") === "board,todo,leaders,trophies" && labels.join(",") === "Quests,To-do,Heroes,Trophies",
      `Expected BOARD_TABS to be Quests, To-do, Heroes, Trophies, got ${JSON.stringify(boardTabs)}`,
    )
  } else {
    const src = readFileSync(join(REPO, "src/web/game/board.tsx"), "utf8")
    need(!src.includes('id: "tavern"') && !src.includes('label: "Tavern"'), "Tavern tab still present in src/web/game/board.tsx")
  }

  // 1c. Old Tavern links parse as workspace-history with note id (or "notes")
  const rTavern = parseRoute("#w/lantern/tavern")
  need(
    rTavern.name === "workspace-history" && rTavern.view === "history" && rTavern.quest === "notes" && rTavern.matched,
    `#w/lantern/tavern must parse as workspace-history with quest="notes", got ${JSON.stringify(rTavern)}`,
  )
  const rTavernNote = parseRoute("#w/lantern/tavern/tv-42")
  need(
    rTavernNote.name === "workspace-history" && rTavernNote.view === "history" && rTavernNote.quest === "tv-42" && rTavernNote.matched,
    `#w/lantern/tavern/tv-42 must parse as workspace-history with quest="tv-42", got ${JSON.stringify(rTavernNote)}`,
  )
  const rHistNotes = parseRoute("#w/lantern/history/notes")
  need(
    rHistNotes.name === "workspace-history" && rHistNotes.view === "history" && rHistNotes.quest === "notes" && rHistNotes.matched,
    `#w/lantern/history/notes must parse as workspace-history with quest="notes", got ${JSON.stringify(rHistNotes)}`,
  )
  const rHistNote = parseRoute("#w/lantern/history/tv-99")
  need(
    rHistNote.name === "workspace-history" && rHistNote.view === "history" && rHistNote.quest === "tv-99" && rHistNote.matched,
    `#w/lantern/history/tv-99 must parse as workspace-history with quest="tv-99", got ${JSON.stringify(rHistNote)}`,
  )

  // 1d. Search group label must be "Notes", never "Tavern"
  const groupLabels = (searchMod as { GROUP_LABELS?: Record<string, string> }).GROUP_LABELS
  if (groupLabels) {
    need(groupLabels.tavern === "Notes", `Search group label for tavern must be "Notes", got ${JSON.stringify(groupLabels.tavern)}`)
  } else {
    const src = readFileSync(join(REPO, "src/web/game/search.tsx"), "utf8")
    need(!src.includes('tavern: "Tavern"'), 'Search still labels tavern hits as "Tavern"')
  }

  // 1e. Guests get nothing from old Tavern or History note links
  need(!canSee("workspace-history", true), "Guest must never see workspace-history")
  need(resolveRouteName(rTavern, true, { project: true }) === "home", "Guest on #w/ID/tavern must fall back to home")
  need(resolveRouteName(rTavernNote, true, { project: true }) === "home", "Guest on #w/ID/tavern/NOTE must fall back to home")
  need(resolveRouteName(rHistNotes, true, { project: true }) === "home", "Guest on #w/ID/history/notes must fall back to home")
}

// ==========================================================================
// 2. DYNAMIC IMPORT OF NEW MODULE + PURE LOGIC & SSR CHECKS
// ==========================================================================

const {
  historyNotes,
  NOTES_PAGE,
  NotesList,
  questNotes,
  resolveNoteRoute,
} = await import("../../src/web/game/notes.tsx")

const NOW = 1_760_000_000_000
const ago = (mins: number) => NOW - mins * 60_000

const models: Project["models"] = {
  god: "atelier/spark:medium",
  leader: "atelier/spark:high",
  party: "atelier/spark:medium",
  judge: "atelier/spark:high",
  helper: "atelier/spark:low",
}

const project: Project = {
  id: "lantern",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
}

const otherProject: Project = {
  ...project,
  id: "cinder",
  name: "Cinder",
}

const owner: User = { id: "u-owner", name: "Mario", email: "mario@example.invalid", role: "owner", at: ago(10_000) }

const leaders: Leader[] = [
  {
    id: "lead-sable",
    project: project.id,
    name: "Sable",
    field: "Frontend",
    avatar: 2,
    xp: 420,
    level: 5,
    delivered: 9,
    quest: "q-110",
    memory: [],
    skills: [],
    at: ago(9000),
  },
  {
    id: "lead-kestrel",
    project: project.id,
    name: "Kestrel",
    field: "Engine",
    avatar: 7,
    xp: 220,
    level: 3,
    delivered: 5,
    memory: [],
    skills: [],
    at: ago(8000),
  },
]

const qNone: Quest = {
  id: "q-none",
  n: 1,
  project: project.id,
  title: "Quest without notes",
  goal: "A clean quest that has zero notes.",
  state: "working",
  round: 1,
  at: ago(200),
  leader: { server: "north", thread: "th-1", link: "", model: "atelier/spark:medium", started: ago(190), ended: ago(185) },
}

const qOnlyNotes: Quest = {
  id: "q-only-notes",
  n: 2,
  project: project.id,
  title: "Quest with only notes",
  goal: "Has notes and no other developer details.",
  state: "posted",
  round: 0,
  at: ago(180),
}

const qMany: Quest = {
  id: "q-110",
  n: 3,
  project: project.id,
  title: "Quest with 110 notes",
  goal: "Verify folding, newest first, pagination, and deep links to the oldest note.",
  state: "working",
  hero: "lead-sable",
  round: 1,
  at: ago(300),
  leader: { server: "north", thread: "th-3", link: "", model: "atelier/spark:high", started: ago(290), ended: ago(280) },
}

const qStopped: Quest = {
  id: "q-stopped",
  n: 4,
  project: project.id,
  title: "Stopped quest with note",
  goal: "Stopped mid-way.",
  state: "stopped",
  round: 1,
  at: ago(500),
  ended: ago(450),
}

const qLive: Quest = {
  id: "q-live",
  n: 5,
  project: project.id,
  title: "Live quest with note",
  goal: "Already delivered and live.",
  built: "Shipped clean notes fold inside Developer details.",
  state: "delivered",
  round: 1,
  at: ago(600),
  ended: ago(520),
}

const allQuests: Quest[] = [qNone, qOnlyNotes, qMany, qStopped, qLive]
const allTasks: Task[] = [
  {
    id: "t-many-1",
    quest: qMany.id,
    n: 1,
    title: "Keep layout tidy",
    brief: "Check phone width.",
    after: [],
    state: "running",
    tries: 1,
    run: { server: "north", thread: "th-t1", link: "", model: "atelier/spark:medium", started: ago(20) },
  },
]

const manyNotes: Tavern[] = Array.from({ length: 110 }, (_, i) => ({
  id: `tv-many-${String(i).padStart(3, "0")}`,
  project: project.id,
  quest: qMany.id,
  from: i % 3 === 0 ? "lead-sable" : i % 3 === 1 ? "u-owner" : "ichor",
  kind: i % 3 === 0 ? "leader" : i % 3 === 1 ? "you" : "ichor",
  text: `Quest 110 note number ${i}`,
  at: ago(2000 - i * 5), // i=0 is oldest, i=109 is newest
}))

const storedNotes: Tavern[] = [
  ...manyNotes,
  { id: "tv-only-1", project: project.id, quest: qOnlyNotes.id, from: "lead-kestrel", kind: "leader", text: "Sole detail on this quest.", at: ago(170) },
  { id: "tv-stopped-1", project: project.id, quest: qStopped.id, from: "ichor", kind: "ichor", text: "Note on stopped quest.", at: ago(460) },
  { id: "tv-live-1", project: project.id, quest: qLive.id, from: "lead-sable", kind: "leader", text: "Note on live quest.", at: ago(530) },
  { id: "tv-loose-old", project: project.id, from: "u-owner", kind: "you", text: "General loose note (older).", at: ago(900) },
  { id: "tv-loose-new", project: project.id, from: "lead-sable", kind: "leader", text: "General loose note (newer).", at: ago(40) },
  { id: "tv-missing-q", project: project.id, quest: "q-deleted-999", from: "lead-kestrel", kind: "leader", text: "Orphan note whose quest is gone.", at: ago(120) },
  { id: "tv-other-proj", project: otherProject.id, from: "u-owner", kind: "you", text: "Note from another workspace.", at: ago(10) },
]

// 2a. Partition invariant: quest notes + history notes == ALL stored notes for project (none lost, none duplicated)
{
  const lanternStored = storedNotes.filter(t => t.project === project.id)
  const seen = new Set<string>()
  let count = 0
  for (const q of allQuests) {
    const qn = questNotes(storedNotes, project.id, q.id)
    for (const n of qn) {
      need(!seen.has(n.id), `Duplicate note ${n.id} across quests`)
      seen.add(n.id)
      count++
    }
  }
  const hn = historyNotes(storedNotes, project.id, allQuests)
  for (const n of hn) {
    need(!seen.has(n.id), `Note ${n.id} appeared in both a quest and History`)
    seen.add(n.id)
    count++
  }
  need(count === lanternStored.length, `Lost or extra notes: partitioned=${count}, stored=${lanternStored.length}`)
  for (const t of lanternStored) {
    need(seen.has(t.id), `Stored note ${t.id} was lost!`)
  }
  need(!seen.has("tv-other-proj"), "Other project's note leaked into lantern partition")
  need(hn.map(n => n.id).join(",") === "tv-loose-new,tv-missing-q,tv-loose-old", `History notes must be newest first and include missing-quest note, got ${hn.map(n => n.id).join(",")}`)
}

// 2b. Every form of old link resolved via pure resolveNoteRoute
{
  const res = (noteId?: string, questId?: string) =>
    resolveNoteRoute({ projectId: project.id, noteId, questId, entries: storedNotes, quests: allQuests })

  need(res(undefined) === "w/lantern/history/notes", `w/ID/tavern -> ${res(undefined)}`)
  need(res("notes") === "w/lantern/history/notes", `w/ID/history/notes -> ${res("notes")}`)
  need(res("tv-many-000") === "w/lantern/quest/q-110/note/tv-many-000", `quest note -> ${res("tv-many-000")}`)
  need(res("tv-live-1") === "w/lantern/quest/q-live/note/tv-live-1", `live quest note -> ${res("tv-live-1")}`)
  need(res("tv-stopped-1") === "w/lantern/quest/q-stopped/note/tv-stopped-1", `stopped quest note -> ${res("tv-stopped-1")}`)
  need(res("tv-loose-new") === "w/lantern/history/tv-loose-new", `loose note -> ${res("tv-loose-new")}`)
  need(res("tv-missing-q") === "w/lantern/history/tv-missing-q", `missing-quest note -> ${res("tv-missing-q")}`)
  need(res("tv-does-not-exist") === "w/lantern/history/notes", `unknown note -> ${res("tv-does-not-exist")}`)

  // resolveView on old tavern link goes to History page
  const lastViews = new Map<string, string>()
  const vOld = resolveView({ route: parseRoute("#w/lantern/tavern"), seen: true, guest: false, project, lastViews })
  need(vOld.page === "history" && vOld.view === "page" && !vOld.showBoard, `Expected history view for #w/lantern/tavern, got ${JSON.stringify(vOld)}`)
}

// 2c. Quest page SSR checks: no notes, only notes, 110 notes (closed/open/oldest), stopped, live, guest
{
  const renderQ = (q: Quest, extra: Partial<Parameters<typeof QuestPageView>[0]> = {}) =>
    renderToStaticMarkup(createElement(QuestPageView, {
      q,
      tasks: allTasks.filter(t => t.quest === q.id),
      quests: allQuests,
      project,
      leaders,
      users: [owner],
      media: [],
      notes: storedNotes,
      me: owner,
      backTo: `w/${project.id}/board`,
      backLabel: "Back to the quest board",
      backShort: "Board",
      now: NOW,
      tell: () => true,
      ...extra,
    }))

  // Quest without notes: no Notes row and no empty notes box even when Developer details is open
  const noNotesHtml = renderQ(qNone, { target: "details" })
  need(noNotesHtml.includes("Developer details"), "qNone should still show Developer details for its leader run")
  need(!noNotesHtml.includes('data-target="notes"') && !noNotesHtml.includes("No notes yet"), "Quest without notes must not render a Notes row or empty box")

  // Quest with ONLY notes and no other developer details still shows Developer details
  const onlyClosedHtml = renderQ(qOnlyNotes)
  need(onlyClosedHtml.includes("Developer details"), "Quest with only notes must show Developer details")
  need(!onlyClosedHtml.includes("Sole detail on this quest."), "Closed Developer details must not render notes list")

  const onlyDetailsOpenHtml = renderQ(qOnlyNotes, { target: "details" })
  need(onlyDetailsOpenHtml.includes('data-target="notes"') && onlyDetailsOpenHtml.includes(">1<"), "Open Developer details must show closed Notes fold with count 1")
  need(!onlyDetailsOpenHtml.includes("Sole detail on this quest."), "Closed Notes fold must not render the notes list")

  const onlyNoteTargetHtml = renderQ(qOnlyNotes, { target: "note/tv-only-1" })
  need(onlyNoteTargetHtml.includes("Sole detail on this quest."), "note/tv-only-1 target must open folds and render the note")
  need(!onlyNoteTargetHtml.includes("gn-topic-link"), "Quest link must be left out inside its own quest")

  // Quest with 110 notes: closed by default, 20 shown newest first when opened, oldest reachable via target
  const manyDetailsOnly = renderQ(qMany, { target: "details" })
  need(manyDetailsOnly.includes('data-target="notes"') && manyDetailsOnly.includes(">110<"), "110-note quest must show count 110 on closed Notes fold")
  need(!manyDetailsOnly.includes("Quest 110 note number 109"), "110-note list must not render while Notes fold is closed")

  const manyOpen = renderQ(qMany, { target: "notes" })
  const idx109 = manyOpen.indexOf("Quest 110 note number 109")
  const idx90 = manyOpen.indexOf("Quest 110 note number 90")
  need(idx109 > 0 && idx90 > idx109, "110-note quest must render newest first (109 before 90)")
  need(!manyOpen.includes("Quest 110 note number 89"), `Initially only ${NOTES_PAGE} notes should render`)
  need(manyOpen.includes("Show older (20 of 90 left)"), "110-note quest must offer Show older button")
  need(!manyOpen.includes("gn-topic-link"), "Quest link must be left out inside its own quest")

  const manyOldest = renderQ(qMany, { target: "note/tv-many-000" })
  need(manyOldest.includes("Quest 110 note number 0"), "Link to oldest note (tv-many-000) must include and render it")

  // Stopped and Live (delivered) quests
  need(renderQ(qStopped, { target: "note/tv-stopped-1" }).includes("Note on stopped quest."), "Stopped quest must show its notes")
  need(renderQ(qLive, { target: "note/tv-live-1" }).includes("Note on live quest."), "Live quest must open Victory details & Notes fold and show its notes")

  // Guest gets NO notes even if passed
  const guestHtml = renderQ(qMany, { guest: true, target: "note/tv-many-109" })
  need(!guestHtml.includes("Quest 110 note number") && !guestHtml.includes('data-target="notes"') && !guestHtml.includes("Developer details"), "Guest must never see quest notes or details")
  need(!manyOpen.toLowerCase().includes("tavern"), "Quest page must not show the word Tavern")
}

// 2d. History SSR checks: fold above Single quests, empty workspace, loose + missing-quest notes, archived, guest
{
  const histClosed = renderToStaticMarkup(createElement(HistoryPage, {
    project,
    quests: allQuests,
    tasks: allTasks,
    notes: storedNotes,
    leaders,
    me: owner,
    now: NOW,
  }))
  const idxNotes = histClosed.indexOf("Notes without a quest")
  const idxSingle = histClosed.indexOf("Single quests")
  need(idxNotes > 0 && idxSingle > idxNotes, "History must place 'Notes without a quest' directly above 'Single quests'")
  need(histClosed.includes(">3<"), "History Notes fold must show count 3 (2 loose + 1 missing quest)")
  need(!histClosed.includes("General loose note (newer)"), "History Notes list must not render while fold is closed")
  need(!histClosed.toLowerCase().includes("tavern"), "History page must not show the word Tavern")

  const histOpen = renderToStaticMarkup(createElement(HistoryPage, {
    project,
    quests: allQuests,
    tasks: allTasks,
    notes: storedNotes,
    leaders,
    me: owner,
    noteTarget: "notes",
    now: NOW,
  }))
  const idxNew = histOpen.indexOf("General loose note (newer).")
  const idxOrphan = histOpen.indexOf("Orphan note whose quest is gone.")
  const idxOld = histOpen.indexOf("General loose note (older).")
  need(idxNew > 0 && idxOrphan > idxNew && idxOld > idxOrphan, "History notes must be newest first and include missing-quest note")
  need(!histOpen.includes("Quest 110 note number 109"), "History must not repeat notes that belong to an existing quest")
  need(histOpen.includes('aria-label="Write to the Leaders"'), "Open History notes fold must include write field")

  // Empty workspace (no quests, no notes): still shows fold and write field when opened
  const histEmpty = renderToStaticMarkup(createElement(HistoryPage, {
    project,
    quests: [],
    tasks: [],
    notes: [],
    leaders: [],
    me: owner,
    noteTarget: "notes",
    now: NOW,
  }))
  need(histEmpty.includes("Notes without a quest") && histEmpty.indexOf("Notes without a quest") < histEmpty.indexOf("Single quests"), "Empty workspace History must still show Notes fold above Single quests")
  need(histEmpty.includes('aria-label="Write to the Leaders"'), "Empty workspace History notes fold must still offer write field")

  // Archived workspace: hides write field, keeps notes readable
  const histArch = renderToStaticMarkup(createElement(HistoryPage, {
    project: { ...project, archived: ago(10) },
    quests: allQuests,
    tasks: allTasks,
    notes: storedNotes,
    leaders,
    me: owner,
    noteTarget: "notes",
    now: NOW,
  }))
  need(histArch.includes("General loose note (newer)."), "Archived History must keep notes readable")
  need(!histArch.includes('aria-label="Write to the Leaders"'), "Archived History must hide write field")

  // Guest: sees nothing
  const histGuest = renderToStaticMarkup(createElement(HistoryPage, {
    project,
    quests: allQuests,
    tasks: allTasks,
    notes: storedNotes,
    leaders,
    me: owner,
    noteTarget: "notes",
    guest: true,
    now: NOW,
  }))
  need(!histGuest.includes("Notes without a quest") && !histGuest.includes("General loose note") && !histGuest.includes('aria-label="Write to the Leaders"'), "Guest must see no History notes or composer")

  // NotesList direct SSR check: oldest note included when chosen
  const directHtml = renderToStaticMarkup(createElement(NotesList, {
    entries: manyNotes,
    leaders,
    quests: allQuests,
    me: owner,
    chosen: "tv-many-000",
  }))
  need(directHtml.includes("Quest 110 note number 0") && directHtml.includes("Quest 110 note number 109"), "NotesList with chosen oldest must include both newest and oldest")
}

console.log("SSR & pure logic checks passed (tabs, old links, partition invariant, quest notes, history notes, guest, archived).")

// ==========================================================================
// 3. REAL CHROMIUM BROWSER CHECKS AT 390 PX (when Chromium is installed)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping live browser checks in game-notes.ts.")
  process.exit(0)
}

const tmp = mkdtempSync("/tmp/ichor-game-notes-")
const procs: Bun.Subprocess[] = []
const ts = fakeTs()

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

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(150)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  ts.close()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  const homeDir = join(tmp, "ichor")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) => ts.seed(kind, doc)

  put("project", project)
  put("project", { ...otherProject, archived: ago(100) })
  put("user", owner)
  put("user", { id: "u-guest", name: "Clara", email: "clara@example.invalid", role: "guest", at: ago(5000) })
  for (const l of leaders) put("leader", l)
  for (const q of allQuests) put("quest", q)
  for (const t of allTasks) put("task", t)
  for (const n of storedNotes) put("tavern", n)
  put("tavern", { id: "tv-arch-1", project: otherProject.id, from: "u-owner", kind: "you", text: "Archived workspace note.", at: ago(300) })
  put("server", { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 4, load1: 0.4, freeGb: 8, totalGb: 16, diskGb: 40 } })

  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: owner.email,
      ICHOR_EMPTY: "1",
      ...ts.env,
    },
  })
  procs.push(app)
  let appStderr = ""
  ;(async () => {
    const dec = new TextDecoder()
    const reader = app.stderr.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        appStderr += dec.decode(value)
        if (appStderr.length > 4000) appStderr = appStderr.slice(-4000)
      }
    } catch {}
  })()
  await started(`${url}/health`, app.exited)
  const key = readFileSync(join(homeDir, "key"), "utf8").trim()

  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "ignore", stderr: "pipe" })
  procs.push(chrome)

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP timeout")), 30_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); while (!(await reader.read()).done) {} return }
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
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    } else if (m.method === "Runtime.exceptionThrown") {
      const ex = m.params?.exceptionDetails
      pageErrors.push(`exception: ${ex?.exception?.description ?? ex?.text ?? "unknown"}`)
    } else if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
      const msg = (m.params.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")
      pageErrors.push(`console.error: ${msg}`)
    }
  }
  ws.onclose = () => {
    for (const p of pending.values()) p.fail(new Error("CDP WebSocket closed"))
    pending.clear()
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const isNavTransient = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    return /Execution context was destroyed|Cannot find context|Inspected target navigated/i.test(msg)
  }
  const waitFor = async (expr: string, label: string, ms = 30_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        if (await evalPage<boolean>(`Boolean(${expr})`)) return
      } catch (e) {
        if (!isNavTransient(e)) throw e
      }
      await Bun.sleep(40)
    }
    const diag = await evalPage<string>(`JSON.stringify({ href: location.href, ready: document.readyState, body: (document.body?.innerText || "").slice(0, 160) })`).catch(() => "unavailable")
    const errs = pageErrors.length ? ` pageErrors=${JSON.stringify(pageErrors.slice(-5))}` : ""
    const srv = appStderr.trim() ? ` appStderr=${JSON.stringify(appStderr.trim().slice(-300))}` : ""
    throw new Error(`Timed out waiting for: ${label} (${diag}${errs}${srv})`)
  }
  // Start each old-link check from the public Board address. A synthetic hash
  // change on a quest note can race the route that opens the note.
  const boardReady = `location.pathname === "/lantern/board" && document.querySelectorAll(".gb-topbar-tabs [role=tab]").length === 4`
  const openBoard = async (label: string) => {
    await cdp("Page.navigate", { url: `${url}/lantern/board` })
    await waitFor(boardReady, label)
  }

  const openUrl = `${url}/open/${encodeURIComponent(key)}`
  await cdp("Page.navigate", { url: openUrl })
  // On a busy machine, initial navigation or bundle/socket startup can take >10s or lose a first navigation.
  await waitFor(`document.querySelector(".tabbar")`, "app shell loaded", 20_000).catch(async () => {
    await cdp("Page.navigate", { url: openUrl })
    await waitFor(`document.querySelector(".tabbar")`, "app shell loaded", 25_000)
  })

  // 3a. Board tabs at 390px: Quests, To-do, Heroes, Trophies only (no Tavern)
  await openBoard("4 board tabs")
  const tabLabels = await evalPage<string[]>(`[...document.querySelectorAll('.gb-topbar-tabs [role=tab]')].map(el => (el.textContent || "").trim())`)
  need(tabLabels.join(",") === "Quests,To-do,Heroes,Trophies", `Expected tabs Quests,To-do,Heroes,Trophies, got ${JSON.stringify(tabLabels)}`)

  // 3b. Open old link to the OLDEST of 110 notes on phone (390px): must redirect, show visible note (not desktop hidden copy), and Back must return to board without loop
  await evalPage(`location.hash = "#w/lantern/tavern/tv-many-000"`)
  await waitFor(`location.pathname === "/lantern/3/note/tv-many-000"`, "redirect to oldest quest note")
  await waitFor(`(() => {
    const els = [...document.querySelectorAll('[data-note="tv-many-000"]')];
    return els.some(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top >= -20 && r.bottom <= window.innerHeight + 20; });
  })()`, "visible oldest note scrolled into view on phone")
  const oldestCheck = await evalPage<{ inView: boolean; flashed: boolean; overflow: number }>(`(() => {
    const el = [...document.querySelectorAll('[data-note="tv-many-000"]')].find(e => e.getBoundingClientRect().height > 0);
    const r = el.getBoundingClientRect();
    return {
      inView: r.top >= -20 && r.bottom <= window.innerHeight + 20,
      flashed: el.getAttribute("data-flash") === "true",
      overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    };
  })()`)
  need(oldestCheck.inView, `Oldest linked note must be scrolled into view on 390px phone: ${JSON.stringify(oldestCheck)}`)
  need(oldestCheck.overflow <= 1, `Horizontal overflow on 390px phone quest note: ${oldestCheck.overflow}px`)

  // Browser Back must return cleanly to #w/lantern/board (no redirect loop!)
  await evalPage(`history.back()`)
  await waitFor(boardReady, "Back from replaced old quest-note link returns to board")
  await Bun.sleep(150)
  need(await evalPage<string>(`location.pathname`) === "/lantern/board", "Back must not loop back to the old Tavern link")

  // 3c. Paginate through all 110 notes on phone (newest first, 20 at a time, >=44px button)
  await evalPage(`location.hash = "#w/lantern/quest/q-110"`)
  await waitFor(`document.querySelector(".gq-page .gq-dev-details summary")`, "phone developer details summary")
  await evalPage(`document.querySelector(".gq-page .gq-dev-details summary").click()`)
  await waitFor(`document.querySelector(".gq-page .gq-notes-fold summary")`, "phone notes fold summary")
  await evalPage(`document.querySelector(".gq-page .gq-notes-fold summary").click()`)
  await waitFor(`document.querySelectorAll(".gq-page [data-note]").length === 20`, "first 20 notes loaded")

  const firstId = await evalPage<string>(`document.querySelector(".gq-page [data-note]").getAttribute("data-note")`)
  need(firstId === "tv-many-109", `Newest note tv-many-109 must be first, got ${firstId}`)
  const moreBtnH = await evalPage<number>(`document.querySelector(".gq-page .gn-more-btn").getBoundingClientRect().height`)
  need(moreBtnH >= 43.5, `Show older button must be >= 44px high, got ${moreBtnH}px`)

  for (let click = 0; click < 5; click++) {
    const want = Math.min(110, 20 * (click + 2))
    await evalPage(`document.querySelector(".gq-page .gn-more-btn")?.click()`)
    await waitFor(`document.querySelectorAll(".gq-page [data-note]").length >= ${want}`, `${want} notes loaded`)
  }
  const allLoaded = await evalPage<number>(`document.querySelectorAll(".gq-page [data-note]").length`)
  need(allLoaded === 110, `All 110 notes must be reachable via Show older, got ${allLoaded}`)

  // 3d. Old link to live quest note
  await evalPage(`location.hash = "#w/lantern/tavern/tv-live-1"`)
  await waitFor(`location.pathname === "/lantern/5/note/tv-live-1"`, "live quest old link redirect")
  await waitFor(`[...document.querySelectorAll('[data-note="tv-live-1"]')].some(e => e.getBoundingClientRect().height > 0)`, "live quest note visible")

  // 3e. Old link #w/lantern/tavern -> History with fold open, unsent draft preserved across fold toggle, submit works, Back works
  // Navigating within the page must also leave the note, without a full reload.
  await evalPage(`location.hash = "#w/lantern/board"`)
  await waitFor(boardReady, "board before tavern link")
  await evalPage(`location.hash = "#w/lantern/tavern"`)
  await waitFor(`location.pathname === "/lantern/history/notes"`, "redirect #w/lantern/tavern -> #w/lantern/history/notes")
  await waitFor(`document.querySelector('.ghist-notes-fold[open] .gn-input')`, "History notes fold open with composer")

  const histCheck = await evalPage<{ fs: number; hasOrphan: boolean; overflow: number }>(`(() => {
    const inp = document.querySelector(".gn-input");
    return {
      fs: parseFloat(getComputedStyle(inp).fontSize),
      hasOrphan: Boolean(document.querySelector('[data-note="tv-missing-q"]')),
      overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    };
  })()`)
  need(histCheck.fs >= 16, `Notes textarea must be >= 16px, got ${histCheck.fs}px`)
  need(histCheck.hasOrphan, "History notes fold must show orphan note whose quest is missing")
  need(histCheck.overflow <= 1, `History notes horizontal overflow: ${histCheck.overflow}px`)

  // Draft persistence across closing and reopening fold
  await evalPage(`(() => {
    const ta = document.querySelector(".gn-input");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "Draft that must survive fold");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await evalPage(`document.querySelector(".ghist-notes-fold summary").click()`)
  await waitFor(`!document.querySelector(".gn-input")`, "fold closed")
  await evalPage(`document.querySelector(".ghist-notes-fold summary").click()`)
  await waitFor(`document.querySelector(".gn-input")`, "fold reopened")
  const draftAfter = await evalPage<string>(`document.querySelector(".gn-input").value`)
  need(draftAfter === "Draft that must survive fold", `Unsent draft lost across fold toggle: ${JSON.stringify(draftAfter)}`)
  // Same key as the old Tavern field had, so that what somebody half wrote there is still there in History
  const kept = await evalPage<string | null>(`localStorage.getItem("text tavern lantern")`)
  need(kept === "Draft that must survive fold", `Unsent draft must stay under the old Tavern key: ${JSON.stringify(kept)}`)

  // Submit note from History fold
  await evalPage(`document.querySelector(".gn-form button[type='submit']").click()`)
  await waitFor(`document.body.innerText.includes("Draft that must survive fold") && document.querySelector(".gn-input").value === ""`, "submitted note appears and clears draft")

  // Back from #w/lantern/history/notes returns to #w/lantern/board without loop
  await evalPage(`history.back()`)
  await waitFor(boardReady, "Back from History notes returns to board")

  // 3f. Unknown old note link -> History with fold open
  await evalPage(`location.hash = "#w/lantern/tavern/unknown-note-id"`)
  await waitFor(`location.pathname === "/lantern/history/notes" && !location.hash && !document.querySelector(".app[data-pending]")
    && Boolean(document.querySelector('.ghist-notes-fold[open] .gn-input')) && document.querySelector(".hist-page").scrollTop > 0`,
    "unknown note opens History fold and finishes redirecting")

  // 3g. Archived workspace History hides composer, keeps note readable
  await evalPage(`location.hash = "#w/cinder/history/notes"`)
  await waitFor(`Boolean(document.querySelector('.ghist-notes-fold[open] [data-note="tv-arch-1"]'))`, "archived note visible")
  const hasArchForm = await evalPage<boolean>(`Boolean(document.querySelector(".gn-form"))`)
  need(!hasArchForm, "Archived workspace must hide note composer")

  // 3g-race. Rapid unknown-note redirect -> archived workspace History must never be clobbered by stale redirect
  for (let round = 1; round <= 5; round++) {
    await openBoard(`board before race round ${round}`)
    const race = await evalPage<{ finalPath: string; hasArch: boolean; clobbered: boolean; log: { from: string; to: string }[] }>(`new Promise(resolve => {
      const log = [];
      const orig = history.replaceState.bind(history);
      history.replaceState = function(state, title, url) {
        log.push({ from: location.pathname + location.hash, to: String(url) });
        return orig(state, title, url);
      };
      let triggered = false;
      const check = () => {
        if (!triggered && location.pathname === "/lantern/history/notes" && document.querySelector(".ghist-notes-fold[open]")) {
          triggered = true;
          location.hash = "#w/cinder/history/notes";
          setTimeout(() => {
            history.replaceState = orig;
            const clobbered = log.some(e => e.from.includes("#w/cinder/history/notes") && e.to === "/lantern/history/notes");
            resolve({
              finalPath: location.pathname,
              hasArch: Boolean(document.querySelector('.ghist-notes-fold[open] [data-note="tv-arch-1"]')),
              clobbered,
              log,
            });
          }, 500);
          return;
        }
        if (!triggered) setTimeout(check, 0);
      };
      location.hash = "#w/lantern/tavern/unknown-note-id";
      check();
    })`)
    need(
      !race.clobbered && race.finalPath === "/cinder/history/notes" && race.hasArch,
      `Race round ${round}: stale History note redirect clobbered navigation: ${JSON.stringify(race)}`,
    )
  }

  // 3g-canonical. Canonical History note URLs keep no redundant self-redirect; .gn-status spans full composer width
  await openBoard("board before canonical history notes check")
  const canonRes = await evalPage<{ path: string; hasForm: boolean; statusW: number; formW: number; statusColor: string; selfRedirects: number }>(`new Promise(resolve => {
    const log = [];
    const orig = history.replaceState.bind(history);
    history.replaceState = function(state, title, url) {
      log.push({ from: location.pathname + location.hash, to: String(url) });
      return orig(state, title, url);
    };
    location.hash = "#w/lantern/history/notes";
    const start = Date.now();
    const check = () => {
      if (location.pathname === "/lantern/history/notes" && document.querySelector('.ghist-notes-fold[open] .gn-form')) {
        setTimeout(() => {
          history.replaceState = orig;
          const form = document.querySelector(".gn-form");
          const p = document.createElement("p");
          p.className = "gn-status";
          p.setAttribute("role", "status");
          p.textContent = "Connection lost. Your note is kept — tap Write to retry.";
          form.appendChild(p);
          const formR = form.getBoundingClientRect();
          const pR = p.getBoundingClientRect();
          const color = getComputedStyle(p).color;
          p.remove();
          const selfRedirects = log.filter(e => e.from === "/lantern/history/notes" && e.to === "/lantern/history/notes").length;
          resolve({ path: location.pathname, hasForm: true, statusW: Math.round(pR.width), formW: Math.round(formR.width), statusColor: color, selfRedirects });
        }, 250);
        return;
      }
      if (Date.now() - start > 10000) {
        history.replaceState = orig;
        resolve({ path: location.pathname, hasForm: false, statusW: 0, formW: 0, statusColor: "", selfRedirects: -1 });
        return;
      }
      setTimeout(check, 20);
    };
    check();
  })`)
  need(canonRes.hasForm && canonRes.path === "/lantern/history/notes", `Canonical History notes check failed: ${JSON.stringify(canonRes)}`)
  need(canonRes.selfRedirects === 0, `Canonical History notes must not trigger redundant self-redirect: ${JSON.stringify(canonRes)}`)
  need(Math.abs(canonRes.statusW - canonRes.formW) <= 1, `.gn-status must span full .gn-form width: ${JSON.stringify(canonRes)}`)
  need(canonRes.statusColor !== "rgb(250, 248, 246)" && canonRes.statusColor !== "", `.gn-status must use error token color, got ${canonRes.statusColor}`)

  // 3h. Old History note links scroll only .hist-page, never document.body, at 390x844, 360x740 and 1440x900
  const sizes: readonly [number, number][] = [[390, 844], [360, 740], [1440, 900]]
  const oldNoteLinks = ["tavern", "history/notes", "tavern/unknown-note-id", "tavern/tv-missing-q"] as const
  for (const [width, height] of sizes) {
    const size = `${width}x${height}`
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 1000 })
    for (const link of oldNoteLinks) {
      await openBoard(`${size} board before ${link}`)
      await evalPage(`document.body.scrollTop = 0; document.documentElement.scrollTop = 0`)

      await evalPage(`location.hash = ${JSON.stringify(`#w/lantern/${link}`)}`)
      await waitFor(
        `Boolean(document.querySelector('.ghist-notes-fold[open] .gn-input')) && (document.querySelector('.hist-page')?.scrollTop ?? 0) > 0`,
        `${size} ${link} opened and scrolled`,
      )
      await Bun.sleep(200)

      const m = await evalPage<{
        bodyScrollTop: number
        docScrollTop: number
        innerH: number
        appTop: number
        appBottom: number
        tabBottom: number | null
        tabHeight: number
        pageTop: number
        pageBottom: number
        pageLeft: number
        pageRight: number
        pageScrollTop: number
        foldTop: number
        noteRect: { top: number; bottom: number; left: number; right: number; width: number; height: number } | null
      }>(`(() => {
        const app = document.querySelector(".app").getBoundingClientRect();
        const tab = document.querySelector(".tabbar")?.getBoundingClientRect();
        const page = document.querySelector(".hist-page");
        const pageR = page.getBoundingClientRect();
        const foldR = document.querySelector(".ghist-notes-fold").getBoundingClientRect();
        const noteEl = document.querySelector('[data-note="tv-missing-q"]');
        const noteR = noteEl ? noteEl.getBoundingClientRect() : null;
        return {
          bodyScrollTop: document.body.scrollTop,
          docScrollTop: document.documentElement.scrollTop,
          innerH: window.innerHeight,
          appTop: app.top,
          appBottom: app.bottom,
          tabBottom: tab ? tab.bottom : null,
          tabHeight: tab ? tab.height : 0,
          pageTop: pageR.top,
          pageBottom: pageR.bottom,
          pageLeft: pageR.left,
          pageRight: pageR.right,
          pageScrollTop: page.scrollTop,
          foldTop: foldR.top,
          noteRect: noteR
            ? { top: noteR.top, bottom: noteR.bottom, left: noteR.left, right: noteR.right, width: noteR.width, height: noteR.height }
            : null,
        };
      })()`)

      need(
        m.bodyScrollTop === 0 && m.docScrollTop === 0,
        `${size} ${link}: document.body.scrollTop and documentElement.scrollTop must be 0, got body=${m.bodyScrollTop} doc=${m.docScrollTop}`,
      )
      need(
        Math.abs(m.appTop) <= 1 && Math.abs(m.appBottom - m.innerH) <= 1,
        `${size} ${link}: .app must span 0..${m.innerH} (±1px), got top=${m.appTop.toFixed(1)} bottom=${m.appBottom.toFixed(1)}`,
      )
      if (width < 1000) {
        need(
          m.tabBottom !== null && m.tabHeight > 0 && Math.abs(m.tabBottom - m.innerH) <= 1,
          `${size} ${link}: .tabbar bottom must be ${m.innerH} (±1px), got bottom=${m.tabBottom === null ? "null" : m.tabBottom.toFixed(1)} height=${m.tabHeight.toFixed(1)}`,
        )
      }
      if (link === "tavern/tv-missing-q") {
        const r = m.noteRect
        const inside = Boolean(
          r && r.width > 0 && r.height > 0
          && r.top >= m.pageTop && r.bottom <= m.pageBottom
          && r.left >= m.pageLeft && r.right <= m.pageRight,
        )
        need(
          inside,
          `${size} ${link}: [data-note="tv-missing-q"] must be inside .hist-page (${m.pageLeft.toFixed(1)},${m.pageTop.toFixed(1)}..${m.pageRight.toFixed(1)},${m.pageBottom.toFixed(1)}), got ${r ? `${r.left.toFixed(1)},${r.top.toFixed(1)}..${r.right.toFixed(1)},${r.bottom.toFixed(1)}` : "null"}`,
        )
      } else {
        const diff = Math.abs(m.foldTop - m.pageTop)
        need(
          diff <= 4,
          `${size} ${link}: .ghist-notes-fold top must be within 4px of .hist-page top, got foldTop=${m.foldTop.toFixed(1)} pageTop=${m.pageTop.toFixed(1)} diff=${diff.toFixed(1)}px scrollTop=${m.pageScrollTop.toFixed(1)}`,
        )
      }
    }
  }
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })

  ws.close()
  console.log("Live Chromium checks passed (4 tabs, oldest of 110 notes visible + Back works, 110 pagination, live quest link, History fold + draft persistence + submit, unknown link, archived, old note links keep body scroll 0 and tab bar aligned at 390x844/360x740/1440x900).")
} finally {
  await cleanup()
}
