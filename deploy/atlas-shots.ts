/**
 * Verifies the Blood Atlas in a real headless Chromium against production Ichor (ICHOR_EMPTY=1):
 * runs all 9 brief checks (4x CPU throttle perf, lazy chunk loading, 4 viewports x 2 themes x 2 datasets x 8 sheet states,
 * reduced motion, screen-reader AX tree, routes & draft persistence, live wish -> quest, open keyboard viewport,
 * blocked Atlas chunk fallback) and writes reference PNG pictures to $HOME/ichor/shots/atlas (never in the repository).
 *
 * Usage: bun deploy/atlas-shots.ts [--out FOLDER]
 * Exit codes: 0 = all passed, 1 = check failed or error, 2 = no Chromium found.
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { badge } from "../src/status.ts"
import type { Happened, Leader, Message, Project, Quest, QuestState, Task } from "../src/types.ts"
import { leaders as madeUpLeaders, NOW as MADE_UP_NOW, project as madeUpProject, quests as madeUpQuests, tasks as madeUpTasks } from "./made-up.ts"

const DEFAULT_OUT = join(process.env.HOME || homedir(), "ichor", "shots", "atlas")
const REPO = resolve(import.meta.dir, "..")

// --- CLI args ---

let outDir = DEFAULT_OUT

for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--out") {
    const v = process.argv[++i]
    if (!v) { console.error("Missing value for --out"); process.exit(1) }
    outDir = v
  } else if (a.startsWith("--out=")) {
    outDir = a.slice("--out=".length)
  } else if (a === "-h" || a === "--help") {
    console.log("Usage: bun deploy/atlas-shots.ts [--out FOLDER]")
    process.exit(0)
  } else {
    console.error(`Unknown option: ${a}`)
    process.exit(1)
  }
}

const resolvedOut = resolve(outDir)
if (resolvedOut === REPO || resolvedOut.startsWith(`${REPO}/`) || resolvedOut.startsWith(`${REPO}\\`)) {
  console.error(`Refusing to write screenshots inside the repository (${resolvedOut}). Use --out outside the repo.`)
  process.exit(1)
}

// --- Chromium discovery (same strategy as deploy/shots.ts) ---

function worksAsChrome(bin: string): boolean {
  if (!bin || !existsSync(bin)) return false
  try {
    const st = statSync(bin)
    if (!st.isFile()) return false
    const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
    return r.exitCode === 0
  } catch {
    return false
  }
}

function playwrightCandidates(): string[] {
  const home = process.env.HOME || homedir()
  const root = join(home, ".cache", "ms-playwright")
  if (!existsSync(root)) return []
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return []
  }
  const dirs = entries
    .filter(e => e.startsWith("chromium"))
    .sort((a, b) => {
      const aShell = a.startsWith("chromium_headless_shell") ? 1 : 0
      const bShell = b.startsWith("chromium_headless_shell") ? 1 : 0
      if (aShell !== bShell) return aShell - bShell
      const aNum = Number(a.match(/(\d+)$/)?.[1] ?? 0)
      const bNum = Number(b.match(/(\d+)$/)?.[1] ?? 0)
      return bNum - aNum
    })

  const subpaths = [
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome-linux/headless_shell",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
  ]

  const out: string[] = []
  for (const d of dirs) {
    const base = join(root, d)
    for (const sub of subpaths) {
      const full = join(base, sub)
      if (existsSync(full)) out.push(full)
    }
  }
  return out
}

function findChrome(): string | undefined {
  const candidates: string[] = []
  const envChrome = process.env.ICHOR_CHROME?.trim()
  if (envChrome) {
    candidates.push(envChrome)
    const whichEnv = Bun.which(envChrome)
    if (whichEnv && whichEnv !== envChrome) candidates.push(whichEnv)
  }
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"]) {
    const p = Bun.which(name)
    if (p) candidates.push(p)
  }
  candidates.push(...playwrightCandidates())

  const seen = new Set<string>()
  for (const c of candidates) {
    if (seen.has(c)) continue
    seen.add(c)
    if (worksAsChrome(c)) return c
  }
  return undefined
}

const chromeBin = findChrome()
if (!chromeBin) {
  console.log("No Chromium found (checked ICHOR_CHROME, PATH, and ~/.cache/ms-playwright).")
  process.exit(2)
}

// --- Free ports & timestamp shifting ---

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", rej)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(err => (err ? rej(err) : res(port)))
    })
  })
}

const TIME_KEYS = new Set(["at", "started", "ended", "pushed", "ready", "until", "rested", "archived", "used", "next"])
function shiftTimes<T>(v: T, shift: number): T {
  if (Array.isArray(v)) return v.map(x => shiftTimes(x, shift)) as T
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) {
      if (TIME_KEYS.has(k) && typeof val === "number" && val > 1_000_000_000_000) out[k] = val + shift
      else out[k] = shiftTimes(val, shift)
    }
    return out as T
  }
  return v
}

type SeedData = {
  project: Project
  leaders: Leader[]
  quests: Quest[]
  tasks: Task[]
  messages: Message[]
}

function seedDb(homeDir: string, data: SeedData) {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
  const writeAll = db.transaction(() => {
    put.run("project", data.project.id, JSON.stringify(data.project))
    for (const l of data.leaders) put.run("leader", l.id, JSON.stringify(l))
    for (const q of data.quests) put.run("quest", q.id, JSON.stringify(q))
    for (const t of data.tasks) put.run("task", t.id, JSON.stringify(t))
    for (const m of data.messages) put.run("message", m.id, JSON.stringify(m))
  })
  writeAll()
  db.close()
}

// --- Two made-up datasets (never real names or data) ---

function buildWriteSet(now: number): SeedData {
  const full = buildMadeUpSet(now)
  const keepIds = new Set([
    "q-deliv-1",
    "q-deliv-2",
    "q-deliv-3",
    "q-asking",
    "q-working",
    "q-judging",
    "q-stuck-rounds",
    "q-push-ask",
    "q-working-behind",
    "q-posted",
  ])
  const quests = full.quests.filter(q => keepIds.has(q.id))
  const tasks = full.tasks.filter(t => keepIds.has(t.quest))
  return {
    project: full.project,
    leaders: full.leaders,
    quests,
    tasks,
    messages: [],
  }
}

function buildMadeUpSet(now: number): SeedData {
  const shift = now - MADE_UP_NOW
  const wishMsg: Message = {
    id: "000000000000000000000101",
    project: madeUpProject.id,
    from: "you",
    text: "Add keyboard shortcut to jump between reading shelves",
    at: now - 120_000,
    note: "open",
  }
  return {
    project: shiftTimes(madeUpProject, shift),
    leaders: shiftTimes(madeUpLeaders, shift),
    quests: shiftTimes(madeUpQuests, shift),
    tasks: shiftTimes(madeUpTasks, shift),
    messages: [wishMsg],
  }
}

function buildSixtySet(now: number): SeedData {
  const M = 60_000
  const ago = (min: number) => now - min * M

  const project: Project = {
    id: "compass",
    name: "Compass",
    url: "https://example.invalid/compass.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    live: "https://compass.example.invalid/health",
    models: {
      god: "atelier/quill:high",
      leader: "atelier/quill:high",
      party: "atelier/spark:medium",
      judge: "atelier/quill:high",
      helper: "atelier/reed:low",
    },
    allowed: {
      party: ["atelier/spark:medium", "foundry/anvil:high", "atelier/reed:low"],
      leader: ["atelier/quill:high", "foundry/anvil:high"],
      judge: ["atelier/quill:high", "foundry/anvil:high"],
    },
    fallback: "ask",
  }

  const leaders: Leader[] = [
    { id: "c-lead-sable", project: project.id, name: "Sable", field: "Interface", avatar: 1, xp: 520, level: 5, delivered: 9, memory: [], skills: [], at: ago(20_000) },
    { id: "c-lead-kestrel", project: project.id, name: "Kestrel", field: "Sync", avatar: 3, xp: 410, level: 4, delivered: 7, memory: [], skills: [], at: ago(18_000) },
    { id: "c-lead-bramble", project: project.id, name: "Bramble", field: "Checks", avatar: 5, xp: 290, level: 3, delivered: 5, memory: [], skills: [], at: ago(15_000) },
    { id: "c-lead-vesper", project: project.id, name: "Vesper", field: "Layout", avatar: 7, xp: 210, level: 2, delivered: 4, memory: [], skills: [], at: ago(12_000) },
    { id: "c-lead-rowan", project: project.id, name: "Rowan", field: "Search", avatar: 2, xp: 160, level: 2, delivered: 3, memory: [], skills: [], at: ago(9_000) },
    { id: "c-lead-wren", project: project.id, name: "Wren", field: "Print", avatar: 4, xp: 95, level: 1, delivered: 2, memory: [], skills: [], at: ago(6_000) },
  ]

  const camps = [
    { id: "camp-reading", name: "Reading Room", order: 1 },
    { id: "camp-sync", name: "Offline Sync", order: 2 },
    { id: "camp-notes", name: "Margin Notes", order: 3 },
    { id: "camp-search", name: "Archive Search", order: 4 },
    { id: "camp-print", name: "Print Edition", order: 5 },
  ] as const

  const quests: Quest[] = []
  const tasks: Task[] = []
  let seq = 0

  const addQ = (
    id: string,
    title: string,
    state: QuestState,
    extra: Partial<Quest> = {},
    taskList: Partial<Task>[] = [],
  ): Quest => {
    seq++
    const t0 = ago(100 + (65 - seq) * 8)
    const baseEvents: Happened[] = [{ at: t0, what: "posted" }]
    if (state === "delivered") {
      baseEvents.push({ at: t0 + 15 * M, what: "delivered" })
    } else if (state === "asking") {
      baseEvents.push({ at: t0 + 5 * M, what: "planned" })
    } else if (state === "working" || state === "judging") {
      baseEvents.push({ at: t0 + 4 * M, what: "planned" }, { at: t0 + 5 * M, what: "begun", n: 1 })
    } else if (state === "stuck") {
      baseEvents.push({ at: t0 + 10 * M, what: "stuck", cause: "rounds", why: extra.why ?? "Did not pass review." })
    } else if (state === "paused") {
      baseEvents.push({ at: t0 + 6 * M, what: "paused" })
    } else if (state === "stopped") {
      baseEvents.push({ at: t0 + 8 * M, what: "stopped" })
    }
    const q: Quest = {
      id,
      n: seq,
      project: project.id,
      title,
      goal: `Deliver ${title.toLowerCase()} cleanly across phone and desktop.`,
      state,
      round: 1,
      at: t0,
      events: baseEvents,
      ...(state === "delivered" ? { ended: t0 + 15 * M, built: `Delivered ${title.toLowerCase()}.`, commit: `aa00bb11cc22dd33ee44ff5566778899000000${String(seq).padStart(2, "0")}` } : {}),
      ...extra,
    }
    quests.push(q)
    taskList.forEach((t, idx) => {
      tasks.push({
        id: `${id}-${idx + 1}`,
        quest: id,
        n: idx + 1,
        title: t.title ?? `Step ${idx + 1}`,
        brief: t.brief ?? `Complete step ${idx + 1} for ${title}.`,
        role: t.role ?? "builder",
        after: t.after ?? [],
        state: t.state ?? "waiting",
        tries: t.tries ?? 1,
        ...t,
      })
    })
    return q
  }

  // Campaign 1: Reading Room (10 quests: 5 delivered, 1 working, 1 judging, 1 asking, 2 posted)
  for (let i = 1; i <= 5; i++) {
    addQ(`s60-c1-deliv-${i}`, `Reading room milestone ${i}`, "delivered", { campaign: camps[0], hero: "c-lead-sable" })
  }
  addQ("s60-c1-work", "Tune column width and line rhythm for narrow reading panes", "working", {
    campaign: camps[0],
    hero: "c-lead-sable",
  }, [
    { title: "Measure line length", state: "done", result: "Target 62 chars on desktop and full width on phone." },
    { title: "Apply spacing tokens", state: "running", run: { server: "north", thread: "th-c1-2", link: "", model: "atelier/spark:medium", started: ago(12) } },
  ])
  addQ("s60-c1-judge", "Verify light and dark contrast on quiet reading headers", "judging", {
    campaign: camps[0],
    hero: "c-lead-bramble",
    round: 2,
    judge: { server: "south", thread: "th-c1-j", link: "", model: "atelier/quill:high", started: ago(6) },
  }, [{ title: "Adjust dim ink token", state: "done", result: "Passes AA contrast in both themes." }])
  addQ("s60-asking", "Add one-hand font size dial to the reading toolbar", "asking", {
    campaign: camps[0],
    hero: "c-lead-sable",
    plan: {
      summary: "Place a compact font size control in the reading header with 44 px touch buttons.",
      tests: ["Font size persists across reloads and stays within readable limits."],
      risks: ["Very large sizes can wrap short button captions."],
      assumed: ["Default font stays 16 px on phones."],
      hard: 2,
    },
  }, [
    { title: "Add font size control", state: "waiting", plain: "Add minus/plus buttons with 44 px height." },
    { title: "Save size per device", state: "waiting", after: [1], plain: "Remember the chosen scale locally." },
  ])
  addQ("s60-c1-plan-1", "Show chapter progress mark at the top of essays", "posted", { campaign: camps[0] })
  addQ("s60-c1-plan-2", "Keep footnotes aligned beside wide desktop paragraphs", "posted", { campaign: camps[0] })

  // Campaign 2: Offline Sync (10 quests: 4 delivered, 1 stuck, 2 working incl. long name + behind, 1 paused, 2 posted)
  for (let i = 1; i <= 4; i++) {
    addQ(`s60-c2-deliv-${i}`, `Offline sync milestone ${i}`, "delivered", { campaign: camps[1], hero: "c-lead-kestrel" })
  }
  const c2Stuck = addQ("s60-stuck-1", "Reconcile cross-tab bookmark edits while offline", "stuck", {
    campaign: camps[1],
    hero: "c-lead-kestrel",
    why: "It did not pass in 3 rounds. Still wrong: deleting a bookmark in one tab restored it in the other.",
  }, [{ title: "Resolve bookmark merge conflict", state: "stuck", why: "Stale timestamp won after reconnect." }])
  addQ("s60-c2-long", "Synchronize offline reading shelf, saved highlights, archived folders, custom reading queues and local bookmark tags across every signed-in phone without dropping pending edits", "working", {
    campaign: camps[1],
    hero: "c-lead-kestrel",
  }, [
    { title: "Queue offline tag edits", state: "done", result: "Edits stay queued until reconnect." },
    { title: "Merge queued tags cleanly", state: "running", run: { server: "south", thread: "th-c2-l", link: "", model: "atelier/spark:medium", started: ago(9) } },
  ])
  addQ("s60-c2-behind", "Show offline sync badge in the shelf header", "working", {
    campaign: camps[1],
    behind: [c2Stuck.n],
    why: `After quest ${c2Stuck.n}: both touch src/sync.ts.`,
  }, [{ title: "Render sync indicator", state: "waiting" }])
  addQ("s60-c2-paused", "Batch retry delays on flaky mobile networks", "paused", { campaign: camps[1], before: "working" })
  addQ("s60-c2-plan-1", "Compact local sync log weekly", "posted", { campaign: camps[1] })
  addQ("s60-c2-plan-2", "Warn before clearing unsynced local cache", "posted", { campaign: camps[1] })

  // Campaign 3: Margin Notes (10 quests: 4 delivered, 1 wants model choice, 1 planning, 1 judging, 3 posted)
  for (let i = 1; i <= 4; i++) {
    addQ(`s60-c3-deliv-${i}`, `Margin notes milestone ${i}`, "delivered", { campaign: camps[2], hero: "c-lead-vesper" })
  }
  addQ("s60-wants", "Group margin highlights by topic across long notebooks", "working", {
    campaign: camps[2],
    hero: "c-lead-vesper",
    why: "atelier/spark:medium reached its limit.",
    wants: {
      tier: "party",
      model: "atelier/spark:medium",
      models: [
        { model: "atelier/spark:medium", until: now + 40 * M },
        { model: "foundry/anvil:high" },
        { model: "atelier/reed:low" },
      ],
    },
  }, [{ title: "Cluster highlights by heading", state: "waiting" }])
  addQ("s60-c3-planning", "Attach voice memos to individual paragraph notes", "planning", {
    campaign: camps[2],
    hero: "c-lead-vesper",
    leader: { server: "north", thread: "th-c3-p", link: "", model: "atelier/quill:high", started: ago(4) },
  })
  addQ("s60-c3-judging", "Export margin notes alongside quoted source lines", "judging", {
    campaign: camps[2],
    hero: "c-lead-bramble",
    judge: { server: "west", thread: "th-c3-j", link: "", model: "atelier/quill:high", started: ago(5) },
  })
  addQ("s60-c3-plan-1", "Filter notes by highlight color", "posted", { campaign: camps[2] })
  addQ("s60-c3-plan-2", "Pin key definitions above margin list", "posted", { campaign: camps[2] })
  addQ("s60-c3-plan-3", "Share a single margin note as plain text", "posted", { campaign: camps[2] })

  // Campaign 4: Archive Search (10 quests: 5 delivered, 1 push?, 1 pushing, 1 going, 2 posted)
  for (let i = 1; i <= 5; i++) {
    addQ(`s60-c4-deliv-${i}`, `Archive search milestone ${i}`, "delivered", { campaign: camps[3], hero: "c-lead-rowan" })
  }
  addQ("s60-push-ask", "Rank exact title matches above body matches in search", "push?", {
    campaign: camps[3],
    hero: "c-lead-rowan",
    built: "Exact title matches now sort first without slowing 20k-doc queries.",
    evidence: ["Measured 20k search benchmark at 6.1 ms."],
    commit: "11223344556677889900aabbccddeeff00112299",
  }, [{ title: "Weight exact title hits", state: "done", result: "Title matches rank first." }])
  addQ("s60-c4-pushing", "Highlight matching snippets in search results", "pushing", {
    campaign: camps[3],
    hero: "c-lead-rowan",
    commit: "223344556677889900aabbccddeeff00112288",
  })
  addQ("s60-c4-going", "Cache recent search queries per workspace", "going", {
    campaign: camps[3],
    hero: "c-lead-rowan",
    commit: "3344556677889900aabbccddeeff00112277",
    pushed: ago(3),
    why: "On main; compass.example.invalid still runs old010203.",
  })
  addQ("s60-c4-plan-1", "Support date range filter in search box", "posted", { campaign: camps[3] })
  addQ("s60-c4-plan-2", "Remember last search scope across visits", "posted", { campaign: camps[3] })

  // Campaign 5: Print Edition (10 quests: 4 delivered, 3 working incl. done-only for live tests, 1 paused, 2 posted)
  for (let i = 1; i <= 4; i++) {
    addQ(`s60-c5-deliv-${i}`, `Print edition milestone ${i}`, "delivered", { campaign: camps[4], hero: "c-lead-wren" })
  }
  addQ("s60-c5-work-1", "Format chapter headings and page numbers for clean booklet printing", "working", {
    campaign: camps[4],
    hero: "c-lead-wren",
  }, [{ title: "Add print margin rules", state: "done", result: "Page numbers stay inside print safe area." }])
  addQ("s60-c5-work-2", "Generate printable table of contents for monthly digests", "working", {
    campaign: camps[4],
    hero: "c-lead-wren",
  }, [{ title: "Compute page anchors", state: "done", result: "Anchors match rendered chapters." }])
  addQ("s60-c5-work-3", "Hide interactive toolbars in print stylesheets", "working", {
    campaign: camps[4],
    hero: "c-lead-wren",
  }, [{ title: "Add print media rules", state: "done", result: "Toolbars stay hidden on paper." }])
  addQ("s60-c5-paused", "Add two-column index layout for annual printouts", "paused", { campaign: camps[4], before: "working" })
  addQ("s60-c5-plan-1", "Embed QR links in printed study cards", "posted", { campaign: camps[4] })
  addQ("s60-c5-plan-2", "Include ink-saving grayscale mode", "posted", { campaign: camps[4] })

  // 10 Lone quests (no campaign): 2 delivered, 3 linked lone quests waiting for each other, 1 stuck, 3 working (done-only tasks for Check 1), 1 stopped
  addQ("s60-lone-deliv-1", "Add keyboard shortcut sheet", "delivered", { hero: "c-lead-sable" })
  addQ("s60-lone-deliv-2", "Remember collapsed outline groups", "delivered", { hero: "c-lead-rowan" })
  const loneRoot = addQ("s60-lone-1", "Reorganize the standalone weekly archive digest, quick filter chips, keyboard focus ring and touch spacing for narrow phone displays", "working", {
    hero: "c-lead-sable",
  }, [{ title: "Refactor digest grid", state: "done", result: "Fits cleanly at 360 px." }])
  const loneWait1 = addQ("s60-lone-2", "Add quick jump buttons to the weekly archive digest", "working", {
    behind: [loneRoot.n],
    why: `After quest ${loneRoot.n}: both touch src/digest.tsx.`,
  }, [{ title: "Wire jump anchors", state: "waiting" }])
  addQ("s60-lone-3", "Export the weekly archive digest as plain Markdown", "working", {
    behind: [loneWait1.n],
    why: `After quest ${loneWait1.n}: both touch src/digest.tsx.`,
  }, [{ title: "Serialize digest sections", state: "waiting" }])
  addQ("s60-stuck-2", "Update shared workspace toolbar icons across panels", "stuck", {
    why: "Others changed the same places 6 times before it was done. Try again when less is going on.",
    events: [{ at: ago(80), what: "posted" }, { at: ago(5), what: "stuck", cause: "merge", why: "Repeated merge conflicts." }],
  })
  addQ("s60-live-a", "Polish touch feedback on quick filter pills", "working", { hero: "c-lead-vesper" }, [
    { title: "Tune pill hit area", state: "done", result: "All pills are 44 px tall." },
  ])
  addQ("s60-live-b", "Trim duplicate spacing in empty archive notices", "working", { hero: "c-lead-rowan" }, [
    { title: "Align empty notice box", state: "done", result: "Centered cleanly." },
  ])
  addQ("s60-live-c", "Keep scroll anchor steady when live status updates arrive", "working", { hero: "c-lead-wren" }, [
    { title: "Preserve viewport offset", state: "done", result: "Zero scroll jump." },
  ])
  addQ("s60-stopped", "Prototype animated paper curl transition", "stopped", { ended: ago(150) })

  if (quests.length !== 60) {
    throw new Error(`Expected 60 generated quests, got ${quests.length}`)
  }

  const wishMsg: Message = {
    id: "000000000000000000000201",
    project: project.id,
    from: "you",
    text: "Show reading streak summary on the week header",
    at: now - 90_000,
    note: "open",
  }

  return { project, leaders, quests, tasks, messages: [wishMsg] }
}

// --- Process & temporary directory lifecycle ---

const tmpRoot = mkdtempSync(join(tmpdir(), "ichor-atlas-shots-"))
const procs: Bun.Subprocess[] = []
let cleanedUp = false

async function stopProc(p: Bun.Subprocess) {
  try { p.kill("SIGTERM") } catch {}
  try {
    await Promise.race([p.exited, Bun.sleep(2_000)])
    if (p.exitCode === null) p.kill("SIGKILL")
  } catch {}
}

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  for (const p of procs) {
    try { p.kill("SIGTERM") } catch {}
  }
  const deadline = Date.now() + 2_500
  for (const p of procs) {
    const left = Math.max(50, deadline - Date.now())
    try {
      await Promise.race([p.exited, Bun.sleep(left)])
      if (p.exitCode === null) p.kill("SIGKILL")
    } catch {}
  }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void cleanup().finally(() => process.exit(130))
  })
}

type RunningServer = {
  name: string
  url: string
  port: number
  homeDir: string
  key: string
  proc: Bun.Subprocess
}

async function startIchor(name: string, homeDir: string, port: number): Promise<RunningServer> {
  const url = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
    },
  })
  procs.push(proc)

  const errChunks: string[] = []
  void (async () => {
    if (!proc.stderr) return
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      errChunks.push(dec.decode(value))
    }
  })()

  for (let i = 0; i < 400; i++) {
    if (proc.exitCode !== null) {
      await Bun.sleep(30)
      throw new Error(`Ichor (${name}) exited early (${proc.exitCode}): ${errChunks.join("").trim()}`)
    }
    const ok = await fetch(`${url}/health`).then(r => r.ok, () => false)
    if (ok) {
      const key = readFileSync(join(homeDir, "key"), "utf8").trim()
      return { name, url, port, homeDir, key, proc }
    }
    await Bun.sleep(25)
  }
  throw new Error(`Ichor (${name}) did not become ready on ${url}: ${errChunks.join("").trim()}`)
}

// --- Minimal CDP client ---

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private listeners = new Map<string, Set<(params: any) => void>>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
        else p.resolve(msg.result)
        return
      }
      const key = `${msg.sessionId ?? ""}:${msg.method}`
      const set = this.listeners.get(key)
      if (set) for (const fn of set) fn(msg.params)
    }
    ws.onclose = () => {
      for (const [, p] of this.pending) p.reject(new Error("CDP WebSocket closed"))
      this.pending.clear()
    }
  }

  static async launch(bin: string, profileDir: string): Promise<CDP> {
    const isHeadlessShell = basename(bin).includes("headless")
    const args = [
      bin,
      ...(isHeadlessShell ? [] : ["--headless=new"]),
      "--remote-debugging-port=0",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      `--user-data-dir=${profileDir}`,
    ]
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
    procs.push(proc)

    const wsUrl = await new Promise<string>((res, rej) => {
      let buf = ""
      const dec = new TextDecoder()
      const timer = setTimeout(() => rej(new Error(`Chromium did not open DevTools socket: ${buf.trim()}`)), 15_000)
      ;(async () => {
        const reader = proc.stderr.getReader()
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value)
            const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
            if (m) {
              clearTimeout(timer)
              res(m[1]!)
              while (!(await reader.read()).done) {}
              return
            }
          }
          clearTimeout(timer)
          rej(new Error(`Chromium exited before DevTools ready: ${buf.trim()}`))
        } catch (e) {
          clearTimeout(timer)
          rej(e)
        }
      })()
    })

    const ws = new WebSocket(wsUrl)
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res()
      ws.onerror = () => rej(new Error(`Failed to connect to ${wsUrl}`))
    })
    return new CDP(ws)
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify(payload))
    })
  }

  on(sessionId: string | undefined, method: string, fn: (params: any) => void): () => void {
    const key = `${sessionId ?? ""}:${method}`
    let set = this.listeners.get(key)
    if (!set) this.listeners.set(key, set = new Set())
    set.add(fn)
    return () => { set!.delete(fn) }
  }

  async createContext(): Promise<string> {
    const { browserContextId } = await this.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })
    return browserContextId
  }

  async newPage(opts: {
    contextId?: string
    width: number
    height: number
    theme?: "dark" | "light"
    reducedMotion?: boolean
    mobile?: boolean
    touch?: boolean
  }): Promise<Page> {
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      ...(opts.contextId ? { browserContextId: opts.contextId } : {}),
    })
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const mobile = opts.mobile ?? opts.width <= 768
    const touch = opts.touch ?? mobile
    await Promise.all([
      this.send("Page.enable", {}, sessionId),
      this.send("Runtime.enable", {}, sessionId),
      this.send("Emulation.setDeviceMetricsOverride", {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: 1,
        mobile,
      }, sessionId),
      this.send("Emulation.setTouchEmulationEnabled", touch ? {
        enabled: true,
        maxTouchPoints: 5,
      } : {
        enabled: false,
      }, sessionId),
      this.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: opts.theme ?? "dark" },
          { name: "prefers-reduced-motion", value: opts.reducedMotion ? "reduce" : "no-preference" },
        ],
      }, sessionId),
    ])
    return new Page(this, targetId, sessionId, opts.width, opts.height, mobile)
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

class Page {
  constructor(
    private cdp: CDP,
    readonly targetId: string,
    readonly sessionId: string,
    private width: number,
    private height: number,
    private mobile: boolean,
  ) {}

  send<T = any>(method: string, params: Record<string, unknown> = {}) {
    return this.cdp.send<T>(method, params, this.sessionId)
  }

  on(method: string, fn: (params: any) => void) {
    return this.cdp.on(this.sessionId, method, fn)
  }

  async setViewport(width: number, height: number) {
    this.width = width
    this.height = height
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: this.mobile,
    })
  }

  async setCpuThrottle(rate: number) {
    await this.send("Emulation.setCPUThrottlingRate", { rate })
  }

  async goto(url: string) {
    const loaded = new Promise<void>(res => {
      const off = this.on("Page.loadEventFired", () => { off(); res() })
    })
    await this.send("Page.navigate", { url })
    await Promise.race([loaded, Bun.sleep(15_000)])
  }

  async reload() {
    const loaded = new Promise<void>(res => {
      const off = this.on("Page.loadEventFired", () => { off(); res() })
    })
    await this.send("Page.reload", { ignoreCache: false })
    await Promise.race([loaded, Bun.sleep(15_000)])
  }

  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    )
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Runtime.evaluate failed")
    }
    return r.result.value
  }

  async waitFor(predicateExpr: string, label: string, timeoutMs = 15_000) {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (await this.eval<boolean>(`Boolean(${predicateExpr})`)) return
      await Bun.sleep(25)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }

  async settle() {
    await this.eval(`(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`)
  }

  async tapAt(x: number, y: number) {
    const rx = Math.round(x)
    const ry = Math.round(y)
    if (this.mobile) {
      await this.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: rx, y: ry, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
      })
      await this.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      })
    } else {
      await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rx, y: ry, button: "left", clickCount: 1 })
      await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rx, y: ry, button: "left", clickCount: 1 })
    }
  }

  async typeText(text: string) {
    await this.send("Input.insertText", { text })
  }

  async screenshot(): Promise<Buffer> {
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
    })
    return Buffer.from(data, "base64")
  }

  async close() {
    try { await this.cdp.send("Target.closeTarget", { targetId: this.targetId }) } catch {}
  }
}

async function signInContext(cdp: CDP, contextId: string, srv: RunningServer) {
  const p = await cdp.newPage({ contextId, width: 1280, height: 800, theme: "dark", reducedMotion: true, mobile: false, touch: false })
  try {
    await p.goto(`${srv.url}/open/${srv.key}`)
    await p.waitFor(`document.querySelector(".app") && !document.querySelector(".gate")`, `sign-in ${srv.name}`)
  } finally {
    await p.close()
  }
}

function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}

function fmtMs(n: number): string {
  return `${n.toFixed(1)} ms`
}

function fmtKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`
}

// --- Audit script for Check 3 (layout, overflow, 44px touch, elementFromPoint, sheet foot, 12px text, SVG overlaps) ---

type AuditReport = {
  overflows: string[]
  touchErrors: string[]
  boundsErrors: string[]
  coverErrors: string[]
  footErrors: string[]
  tinyTexts: string[]
  svgOverlaps: string[]
  checkedButtons: number
  checkedTexts: number
  placeCount: number
  labelCount: number
}

const ATLAS_AUDIT_EXPR = (opts: { touch: boolean; expectSheetOpen: boolean; wide: boolean }) => `(() => {
  const touch = ${JSON.stringify(opts.touch)};
  const expectSheetOpen = ${JSON.stringify(opts.expectSheetOpen)};
  const wide = ${JSON.stringify(opts.wide)};
  const W = window.innerWidth;
  const H = window.innerHeight;

  function desc(el) {
    if (!el) return "null";
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    const txt = (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 28);
    return tag + cls + (txt ? '("' + txt + '")' : "");
  }

  // 1. Sideways scrolling
  const overflows = [];
  const checkScroll = (name, el) => {
    if (!el) return;
    const cs = getComputedStyle(el);
    if (cs.display === "none") return;
    if (el.scrollWidth > el.clientWidth + 1) {
      overflows.push(name + " (" + el.scrollWidth + " > " + el.clientWidth + ")");
    }
  };
  checkScroll("documentElement", document.documentElement);
  checkScroll("body", document.body);
  checkScroll(".app", document.querySelector(".app"));
  checkScroll("main.atlas", document.querySelector("main.atlas"));
  checkScroll(".atlas-workspace", document.querySelector(".atlas-workspace"));
  checkScroll(".atlas-stage-col", document.querySelector(".atlas-stage-col"));
  checkScroll(".atlas-needs", document.querySelector(".atlas-needs"));
  checkScroll(".atlas-sheet", document.querySelector(".atlas-sheet"));
  checkScroll(".atlas-sheet-body", document.querySelector(".atlas-sheet-body"));
  checkScroll(".atlas-sheet-foot", document.querySelector(".atlas-sheet-foot"));

  // 2. Visible buttons & links: >= 44px on touch, inside window, not covered at center & near corners
  const touchErrors = [];
  const boundsErrors = [];
  const coverErrors = [];
  let checkedButtons = 0;

  const sheet = document.querySelector(".atlas-sheet");
  const sheetOpen = !!(sheet && sheet.getAttribute("data-open") === "true" && getComputedStyle(sheet).display !== "none");
  const stageCol = document.querySelector(".atlas-stage-col");
  const tabbar = document.querySelector(".tabbar");
  const tabbarRect = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.getBoundingClientRect() : null;

  function isHidden(el) {
    if (el.closest(".atlas-sr-only, .sr-only, [hidden]")) return true;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
      if (cur.tagName === "DETAILS" && !cur.open) {
        const directSummary = cur.querySelector(":scope > summary");
        if (!directSummary || !directSummary.contains(el)) return true;
      }
    }
    return false;
  }

  function scrollClipRect(el) {
    let top = 0, bottom = H, left = 0, right = W;
    let inScroll = false;
    for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.overflowY === "auto" || cs.overflowY === "scroll" || cs.overflowX === "auto" || cs.overflowX === "scroll") {
        const r = cur.getBoundingClientRect();
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
        left = Math.max(left, r.left);
        right = Math.min(right, r.right);
        inScroll = true;
      }
    }
    return { top, bottom, left, right, inScroll };
  }

  const controls = document.querySelectorAll("button, a[href], summary");
  for (const el of controls) {
    if (isHidden(el)) continue;
    // On narrow viewports with the bottom sheet open, the composer & reply banner inside .atlas-stage-col sit behind the sheet by design.
    if (!wide && sheetOpen && stageCol && stageCol.contains(el)) continue;
    // On desktop rail, buttons inside .rail are workspace navigation; check them too when visible inside rail.
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;

    const clip = scrollClipRect(el);
    const inSheetFoot = !!el.closest(".atlas-sheet-foot");
    if (clip.inScroll && !inSheetFoot) {
      // Skip items completely scrolled out of a scrolling list (like .atlas-sheet-body or .rail-list)
      if (r.bottom <= clip.top + 1 || r.top >= clip.bottom - 1) continue;
      // If partially clipped at the bottom edge of a scrolling list, skip hit/bounds checks for the clipped item
      if (r.top < clip.top - 0.5 || r.bottom > clip.bottom + 0.5) continue;
    }

    checkedButtons++;

    if (touch && r.height < 43.5) {
      touchErrors.push(desc(el) + " height=" + r.height.toFixed(1) + "px");
    }

    if (r.left < -0.5 || r.top < -0.5 || r.right > W + 0.5 || r.bottom > H + 0.5) {
      boundsErrors.push(desc(el) + " rect=[" + Math.round(r.left) + "," + Math.round(r.top) + "," + Math.round(r.right) + "," + Math.round(r.bottom) + "] vp=" + W + "x" + H);
      continue;
    }

    // elementFromPoint at center and near 4 corners (inset slightly to stay inside rounded border-radius)
    const insetX = Math.min(8, Math.max(3, r.width * 0.2));
    const insetY = Math.min(8, Math.max(3, r.height * 0.2));
    const pts = [
      ["center", r.left + r.width / 2, r.top + r.height / 2],
      ["tl", r.left + insetX, r.top + insetY],
      ["tr", r.right - insetX, r.top + insetY],
      ["bl", r.left + insetX, r.bottom - insetY],
      ["br", r.right - insetX, r.bottom - insetY],
    ];
    for (const [ptName, px, py] of pts) {
      if (px < 0 || py < 0 || px >= W || py >= H) continue;
      const hit = document.elementFromPoint(px, py);
      if (!hit || (hit !== el && !el.contains(hit))) {
        coverErrors.push(desc(el) + "@" + ptName + "(" + Math.round(px) + "," + Math.round(py) + ") covered by " + desc(hit));
        break;
      }
    }
  }

  // 3. Sheet foot visibility
  const footErrors = [];
  if (expectSheetOpen) {
    if (!sheetOpen) {
      footErrors.push("expected open sheet but none visible");
    } else {
      const foot = sheet.querySelector(".atlas-sheet-foot");
      if (foot) {
        const fr = foot.getBoundingClientRect();
        if (fr.height <= 0 || fr.width <= 0) {
          footErrors.push("sheet-foot has zero size");
        } else {
          if (fr.left < -0.5 || fr.top < -0.5 || fr.right > W + 0.5 || fr.bottom > H + 0.5) {
            footErrors.push("sheet-foot outside viewport: [" + Math.round(fr.left) + "," + Math.round(fr.top) + "," + Math.round(fr.right) + "," + Math.round(fr.bottom) + "]");
          }
          if (tabbarRect && tabbarRect.height > 0 && fr.bottom > tabbarRect.top + 0.5) {
            footErrors.push("sheet-foot bottom " + fr.bottom.toFixed(1) + " overlaps tabbar top " + tabbarRect.top.toFixed(1));
          }
          const footCtrls = foot.querySelectorAll("button, a[href], summary");
          for (const fc of footCtrls) {
            if (isHidden(fc)) continue;
            const cr = fc.getBoundingClientRect();
            if (cr.top < fr.top - 0.5 || cr.bottom > fr.bottom + 0.5 || cr.left < fr.left - 0.5 || cr.right > fr.right + 0.5) {
              footErrors.push("foot control " + desc(fc) + " clipped inside foot");
            }
          }
        }
      }
    }
  }

  // 4. No text on the map below 12 px
  const tinyTexts = [];
  let checkedTexts = 0;
  const svg = document.querySelector(".atlas-svg");
  if (svg) {
    const svgRect = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    const scale = vb && vb.width > 0 && vb.height > 0
      ? Math.min(svgRect.width / vb.width, svgRect.height / vb.height)
      : 1;
    for (const t of svg.querySelectorAll("text")) {
      const txt = (t.textContent || "").trim();
      if (!txt) continue;
      checkedTexts++;
      const fs = parseFloat(getComputedStyle(t).fontSize);
      const eff = fs * scale;
      if (!Number.isFinite(fs) || fs < 11.9 || eff < 11.9) {
        tinyTexts.push('"' + txt.slice(0, 24) + '" fs=' + fs.toFixed(1) + " eff=" + eff.toFixed(1));
      }
    }
  }
  const emptyNote = document.querySelector(".atlas-empty-note");
  if (emptyNote) {
    checkedTexts++;
    const fs = parseFloat(getComputedStyle(emptyNote).fontSize);
    if (fs < 11.9) tinyTexts.push("empty-note fs=" + fs.toFixed(1));
  }

  // 5. Signs and labels do not overlap as drawn (getBoundingClientRect)
  const svgOverlaps = [];
  let placeCount = 0;
  let labelCount = 0;
  if (svg && !sheetOpen || (svg && wide)) {
    const svgRect = svg.getBoundingClientRect();
    const signBoxes = [];
    const labelBoxes = [];

    function unionRects(rects) {
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const x of rects) {
        if (x.width <= 0 && x.height <= 0) continue;
        if (x.left < l) l = x.left;
        if (x.top < t) t = x.top;
        if (x.right > r) r = x.right;
        if (x.bottom > b) b = x.bottom;
      }
      if (!Number.isFinite(l)) return null;
      return { left: l, top: t, right: r, bottom: b };
    }

    for (const node of svg.querySelectorAll(".atlas-place-node")) {
      placeCount++;
      const id = node.getAttribute("data-place") || "?";
      const shapes = [];
      for (const ch of node.children) {
        if (ch.classList.contains("atlas-tap") || ch.classList.contains("atlas-beacon") || ch.classList.contains("atlas-fresh-ring") || ch.classList.contains("atlas-focus-ring")) continue;
        shapes.push(ch.getBoundingClientRect());
      }
      const box = unionRects(shapes);
      if (box) {
        signBoxes.push({ id, box });
        if (box.left < svgRect.left - 1 || box.top < svgRect.top - 1 || box.right > svgRect.right + 1 || box.bottom > svgRect.bottom + 1) {
          svgOverlaps.push("sign " + id + " outside svg");
        }
      }
    }

    for (const lbl of svg.querySelectorAll(".atlas-label")) {
      labelCount++;
      const id = lbl.getAttribute("data-place") || "?";
      const rectEl = lbl.querySelector(".atlas-label-box");
      const box = rectEl ? rectEl.getBoundingClientRect() : lbl.getBoundingClientRect();
      labelBoxes.push({ id, box });
      if (box.left < svgRect.left - 1 || box.top < svgRect.top - 1 || box.right > svgRect.right + 1 || box.bottom > svgRect.bottom + 1) {
        svgOverlaps.push("label " + id + " outside svg");
      }
    }

    const citSvg = svg.querySelector(".atlas-citadel > svg");
    const citCap = svg.querySelector(".atlas-citadel-cap-box");
    const citBox = citSvg ? citSvg.getBoundingClientRect() : null;
    const capBox = citCap ? citCap.getBoundingClientRect() : null;

    const tol = 0.5;
    const overlaps = (a, b) => !(a.right <= b.left + tol || b.right <= a.left + tol || a.bottom <= b.top + tol || b.bottom <= a.top + tol);

    for (let i = 0; i < labelBoxes.length; i++) {
      for (let j = i + 1; j < labelBoxes.length; j++) {
        if (overlaps(labelBoxes[i].box, labelBoxes[j].box)) {
          svgOverlaps.push("label " + labelBoxes[i].id + " overlaps label " + labelBoxes[j].id);
        }
      }
      for (const s of signBoxes) {
        if (overlaps(labelBoxes[i].box, s.box)) {
          svgOverlaps.push("label " + labelBoxes[i].id + " overlaps sign " + s.id);
        }
      }
      if (citBox && overlaps(labelBoxes[i].box, citBox)) {
        svgOverlaps.push("label " + labelBoxes[i].id + " overlaps citadel");
      }
      if (capBox && overlaps(labelBoxes[i].box, capBox)) {
        svgOverlaps.push("label " + labelBoxes[i].id + " overlaps citadel-caption");
      }
    }
    for (let i = 0; i < signBoxes.length; i++) {
      for (let j = i + 1; j < signBoxes.length; j++) {
        if (overlaps(signBoxes[i].box, signBoxes[j].box)) {
          svgOverlaps.push("sign " + signBoxes[i].id + " overlaps sign " + signBoxes[j].id);
        }
      }
      if (citBox && overlaps(signBoxes[i].box, citBox)) {
        svgOverlaps.push("sign " + signBoxes[i].id + " overlaps citadel");
      }
      if (capBox && overlaps(signBoxes[i].box, capBox)) {
        svgOverlaps.push("sign " + signBoxes[i].id + " overlaps citadel-caption");
      }
    }
  }

  return {
    overflows,
    touchErrors,
    boundsErrors,
    coverErrors,
    footErrors,
    tinyTexts,
    svgOverlaps,
    checkedButtons,
    checkedTexts,
    placeCount,
    labelCount,
  };
})()`

// --- Main test runner ---

type CheckLine = { num: number; pass: boolean; text: string }
const checkLines: CheckLine[] = []
function recordCheck(num: number, pass: boolean, text: string) {
  checkLines.push({ num, pass, text })
  console.log(`${num}. ${pass ? "PASS" : "FAIL"} — ${text}`)
}

async function run(): Promise<number> {
  const now = Date.now()
  const madeUpData = buildMadeUpSet(now)
  const sixtyData = buildSixtySet(now)

  const madeUpHome = join(tmpRoot, "home-madeup")
  const sixtyHome = join(tmpRoot, "home-sixty")
  const writeHome = join(tmpRoot, "home-write")
  const chromeProfile = join(tmpRoot, "chrome-profile")

  const [madeUpPort, sixtyPort, writePort] = await Promise.all([freePort(), freePort(), freePort()])
  seedDb(madeUpHome, madeUpData)
  seedDb(sixtyHome, sixtyData)
  seedDb(writeHome, buildWriteSet(now))

  // Start production Ichor servers and Chromium in parallel.
  const [madeUpSrv, sixtySrv, writeSrv, cdp] = await Promise.all([
    startIchor("made-up", madeUpHome, madeUpPort),
    startIchor("sixty", sixtyHome, sixtyPort),
    startIchor("write", writeHome, writePort),
    CDP.launch(chromeBin!, chromeProfile),
  ])

  const [madeUpCtx, sixtyCtx, writeCtx] = await Promise.all([
    cdp.createContext(),
    cdp.createContext(),
    cdp.createContext(),
  ])
  await Promise.all([
    signInContext(cdp, madeUpCtx, madeUpSrv),
    signInContext(cdp, sixtyCtx, sixtySrv),
    signInContext(cdp, writeCtx, writeSrv),
  ])

  mkdirSync(outDir, { recursive: true })
  const savedPictures: string[] = []

  // =========================================================================
  // CHECK 1: 60 quests, 390x844, touch, 4x CPU throttle (3 trials -> median) + unthrottled (1x)
  // =========================================================================

  type PerfRun = {
    openMs: number
    frameP50: number
    frameP95: number
    frameCount: number
    tapMs: number
    maxLongTaskMs: number
    maxRafGapMs: number
    liveMutations: number
    liveChangesSent: number
  }

  const postQuestAction = async (srv: RunningServer, qid: string, what: string, text?: string) => {
    const res = await fetch(`${srv.url}/api/quest/${qid}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${srv.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(text !== undefined ? { what, text } : { what }),
    })
    if (!res.ok) throw new Error(`API quest ${qid} ${what} failed: ${res.status} ${await res.text()}`)
  }

  const liveToggleIds = ["s60-c1-work", "s60-c2-long", "s60-c5-work-1", "s60-c5-work-2", "s60-c5-work-3", "s60-lone-1", "s60-live-a", "s60-live-b"]
  const liveTaskIds = ["s60-c5-work-1", "s60-c5-work-2", "s60-c5-work-3", "s60-lone-1", "s60-live-a", "s60-live-b", "s60-live-c"]
  let liveSeq = 0

  async function measurePerfTrial(rate: number): Promise<PerfRun> {
    const p = await cdp.newPage({
      contextId: sixtyCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: false,
      mobile: true,
      touch: true,
    })
    try {
      await p.setCpuThrottle(rate)

      // 1a. Time from opened page to drawn map
      const openStart = performance.now()
      await p.send("Page.navigate", { url: `${sixtySrv.url}/#w/${sixtyData.project.id}` })
      await p.waitFor(`(() => {
        const nodes = document.querySelectorAll(".atlas-svg .atlas-place-node");
        const cit = document.querySelector(".atlas-citadel");
        return nodes.length > 0 && cit && cit.getBoundingClientRect().width > 0;
      })()`, "60-quest map drawn", 20_000)
      await p.eval(`new Promise(r => requestAnimationFrame(() => r()))`)
      const openMs = performance.now() - openStart

      await Bun.sleep(200)

      // 1b. Over 5 seconds standing still with motion on: frame times (p50 <= 20 ms, p95 <= 34 ms)
      const frames = await p.eval<{ p50: number; p95: number; count: number }>(`new Promise(resolve => {
        const deltas = [];
        let last = 0;
        const start = performance.now();
        function step(ts) {
          if (last > 0) deltas.push(ts - last);
          last = ts;
          if (ts - start >= 5000) {
            deltas.sort((a, b) => a - b);
            const n = deltas.length;
            const p50 = n ? deltas[Math.floor(n / 2)] : 999;
            const p95 = n ? deltas[Math.min(n - 1, Math.floor(n * 0.95))] : 999;
            resolve({ p50, p95, count: n });
            return;
          }
          requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      })`)

      // 1c. Tap on a place -> visible sheet (<= 200 ms)
      const tapTarget = await p.eval<{ x: number; y: number; id: string }>(`(() => {
        const node = document.querySelector('.atlas-place-node[data-place="s60-asking"]')
          || document.querySelector('.atlas-place-node[data-kind="quest"]');
        const r = node.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, id: node.getAttribute("data-place") };
      })()`)

      // Install page-side timer from pointer/click to painted visible sheet, AND also measure CDP end-to-end
      await p.eval(`(() => {
        window.__tapStart = 0;
        window.__tapDone = new Promise(resolve => {
          const onStart = () => { if (!window.__tapStart) window.__tapStart = performance.now(); };
          window.addEventListener("touchstart", onStart, { capture: true, once: true });
          window.addEventListener("click", onStart, { capture: true, once: true });
          const mo = new MutationObserver(() => {
            const sh = document.querySelector('.atlas-sheet[data-open="true"]');
            if (sh && sh.getBoundingClientRect().height > 0) {
              mo.disconnect();
              requestAnimationFrame(() => {
                resolve(performance.now() - (window.__tapStart || performance.now()));
              });
            }
          });
          mo.observe(document.body, { childList: true, subtree: true, attributes: true });
        });
      })()`)

      await p.tapAt(tapTarget.x, tapTarget.y)
      const tapMs = await p.eval<number>(`window.__tapDone`)

      // Close sheet before testing 20 live updates on the map
      await p.eval(`document.querySelector(".atlas-sheet-close")?.click()`)
      await p.waitFor(`!document.querySelector('.atlas-sheet[data-open="true"]')`, "sheet closed")
      await p.settle()

      // 1d. 20 live changes of a quest or task while measuring LongTasks (none > 200 ms)
      await p.eval(`(() => {
        window.__longTasks = [];
        window.__maxRafGap = 0;
        window.__liveMutations = 0;
        window.__stopWatch = false;
        if (typeof PerformanceObserver !== "undefined") {
          try {
            const po = new PerformanceObserver(list => {
              for (const e of list.getEntries()) window.__longTasks.push(e.duration);
            });
            po.observe({ type: "longtask", buffered: false });
            window.__po = po;
          } catch {}
        }
        const sr = document.querySelector(".atlas-sr-list");
        if (sr) {
          const mo = new MutationObserver(records => { window.__liveMutations += records.length; });
          mo.observe(sr, { childList: true, subtree: true, characterData: true, attributes: true });
          window.__mo = mo;
        }
        let prev = performance.now();
        function tick(ts) {
          const gap = ts - prev;
          if (gap > window.__maxRafGap) window.__maxRafGap = gap;
          prev = ts;
          if (!window.__stopWatch) requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      })()`)

      let sent = 0
      // 8 pause + 8 resume = 16 quest state changes, plus 4 say calls (creating tasks + updating quests) = 20 live changes
      for (const qid of liveToggleIds) {
        await postQuestAction(sixtySrv, qid, "pause")
        sent++
        await Bun.sleep(45)
      }
      for (let i = 0; i < 4; i++) {
        const qid = liveTaskIds[(liveSeq++) % liveTaskIds.length]!
        await postQuestAction(sixtySrv, qid, "say", `Live update check ${liveSeq}`)
        sent++
        await Bun.sleep(45)
      }
      for (const qid of liveToggleIds) {
        await postQuestAction(sixtySrv, qid, "resume")
        sent++
        await Bun.sleep(45)
      }

      await Bun.sleep(300)
      await p.settle()

      const livePerf = await p.eval<{ maxLongTask: number; maxRafGap: number; liveMutations: number }>(`(() => {
        window.__stopWatch = true;
        try { window.__po?.disconnect(); } catch {}
        try { window.__mo?.disconnect(); } catch {}
        const maxLt = window.__longTasks.length ? Math.max(...window.__longTasks) : 0;
        return { maxLongTask: maxLt, maxRafGap: window.__maxRafGap, liveMutations: window.__liveMutations };
      })()`)

      return {
        openMs,
        frameP50: frames.p50,
        frameP95: frames.p95,
        frameCount: frames.count,
        tapMs,
        maxLongTaskMs: livePerf.maxLongTask,
        maxRafGapMs: livePerf.maxRafGap,
        liveMutations: livePerf.liveMutations,
        liveChangesSent: sent,
      }
    } finally {
      await p.close()
    }
  }

  const throttledTrials: PerfRun[] = []
  for (let i = 0; i < 3; i++) throttledTrials.push(await measurePerfTrial(4))
  const unthrottledTrials: PerfRun[] = []
  for (let i = 0; i < 3; i++) unthrottledTrials.push(await measurePerfTrial(1))

  const summarize = (runs: PerfRun[]) => ({
    openMs: median(runs.map(r => r.openMs)),
    frameP50: median(runs.map(r => r.frameP50)),
    frameP95: median(runs.map(r => r.frameP95)),
    tapMs: median(runs.map(r => r.tapMs)),
    maxLongTaskMs: median(runs.map(r => r.maxLongTaskMs)),
    maxRafGapMs: median(runs.map(r => r.maxRafGapMs)),
    liveMutations: median(runs.map(r => r.liveMutations)),
  })
  const perf4x = summarize(throttledTrials)
  const perf1x = summarize(unthrottledTrials)
  const check1Pass =
    perf4x.frameP50 <= 20
    && perf4x.frameP95 <= 34
    && perf4x.tapMs <= 200
    && perf4x.maxLongTaskMs <= 200
    && perf4x.maxRafGapMs <= 200
    && perf4x.liveMutations >= 16
  recordCheck(
    1,
    check1Pass,
    `60 quests 390x844 touch (median of 3): 4x CPU open=${fmtMs(perf4x.openMs)}, frame p50=${fmtMs(perf4x.frameP50)} (<=20), p95=${fmtMs(perf4x.frameP95)} (<=34), tap->sheet=${fmtMs(perf4x.tapMs)} (<=200), 20-live maxLongTask=${fmtMs(perf4x.maxLongTaskMs)} / maxFrameGap=${fmtMs(perf4x.maxRafGapMs)} (<=200, ${perf4x.liveMutations} live DOM updates) | 1x CPU open=${fmtMs(perf1x.openMs)}, p50=${fmtMs(perf1x.frameP50)}, p95=${fmtMs(perf1x.frameP95)}, tap->sheet=${fmtMs(perf1x.tapMs)}, 20-live maxLongTask=${fmtMs(perf1x.maxLongTaskMs)} / maxFrameGap=${fmtMs(perf1x.maxRafGapMs)}`,
  )

  // =========================================================================
  // CHECK 2: Lazy Atlas script only fetched when Atlas opens; print script sizes
  // =========================================================================

  let atlasChunkUrl = ""
  let entryScriptUrl = ""
  let entryScriptBytes = 0
  let atlasScriptBytes = 0

  {
    const freshCtx = await cdp.createContext()
    await signInContext(cdp, freshCtx, madeUpSrv)
    const p = await cdp.newPage({ contextId: freshCtx, width: 390, height: 844, theme: "dark", reducedMotion: true, mobile: true, touch: true })
    try {
      await p.send("Network.enable")
      await p.send("Network.setCacheDisabled", { cacheDisabled: true })

      const jsRequests = new Map<string, { url: string; phase: "chat" | "atlas"; bytes: number }>()
      let phase: "chat" | "atlas" = "chat"

      p.on("Network.responseReceived", ev => {
        const url: string = ev.response?.url ?? ""
        if (url.endsWith(".js") && !url.endsWith("/sw.js")) {
          jsRequests.set(ev.requestId, { url, phase, bytes: Number(ev.response?.headers?.["content-length"] ?? 0) })
        }
      })
      p.on("Network.loadingFinished", ev => {
        const rec = jsRequests.get(ev.requestId)
        if (rec && ev.encodedDataLength > 0 && rec.bytes === 0) rec.bytes = ev.encodedDataLength
      })

      await p.goto(`${madeUpSrv.url}/#w/${madeUpData.project.id}/chat`)
      await p.waitFor(`document.querySelector(".chatpane")`, "chat loaded")
      await p.settle()
      await Bun.sleep(150)

      const chatScripts = [...jsRequests.values()].filter(r => r.phase === "chat")
      phase = "atlas"

      await p.eval(`location.hash = "#w/${madeUpData.project.id}"`)
      await p.waitFor(`document.querySelector(".atlas-svg .atlas-place-node")`, "atlas loaded after chat")
      await p.settle()
      await Bun.sleep(150)

      const atlasScripts = [...jsRequests.values()].filter(r => r.phase === "atlas")

      // Fetch exact uncompressed byte size of each script from the server
      const byteSize = async (url: string) => {
        const r = await fetch(url)
        return (await r.arrayBuffer()).byteLength
      }
      if (chatScripts.length > 0) {
        entryScriptUrl = chatScripts[0]!.url
        entryScriptBytes = await byteSize(entryScriptUrl)
      }
      if (atlasScripts.length > 0) {
        atlasChunkUrl = atlasScripts[0]!.url
        atlasScriptBytes = await byteSize(atlasChunkUrl)
      }

      const pass = chatScripts.length === 1 && atlasScripts.length >= 1 && entryScriptBytes > 0 && atlasScriptBytes > 0
      recordCheck(
        2,
        pass,
        `Lazy Atlas script: on #w/ID/chat fetched ${chatScripts.length} script (${basename(entryScriptUrl)} ${fmtKb(entryScriptBytes)}); on Atlas fetched ${atlasScripts.length} lazy chunk (${atlasChunkUrl ? basename(atlasChunkUrl) : "none"} ${fmtKb(atlasScriptBytes)})`,
      )
    } finally {
      await p.close()
    }
  }

  // =========================================================================
  // CHECK 3 + PICTURES: 4 viewports x 2 themes x 2 datasets x (closed + 7 open sheet states)
  // =========================================================================

  {
    const viewports = [
      { name: "360x640", width: 360, height: 640, mobile: true, touch: true, wide: false },
      { name: "390x844", width: 390, height: 844, mobile: true, touch: true, wide: false },
      { name: "768x1024", width: 768, height: 1024, mobile: true, touch: true, wide: false },
      { name: "1440x900", width: 1440, height: 900, mobile: false, touch: false, wide: true },
    ] as const

    const datasets = [
      {
        name: "made-up",
        srv: madeUpSrv,
        ctx: madeUpCtx,
        projectId: madeUpData.project.id,
        targets: {
          plan: "q-asking",
          stuck: "q-stuck-rounds",
          model: "q-working-wants",
          running: "q-working",
          wish: "wish-000000000000000000000101",
        },
      },
      {
        name: "60-quests",
        srv: sixtySrv,
        ctx: sixtyCtx,
        projectId: sixtyData.project.id,
        targets: {
          plan: "s60-asking",
          stuck: "s60-stuck-1",
          model: "s60-wants",
          running: "s60-c1-work",
          wish: "wish-000000000000000000000201",
        },
      },
    ] as const

    const failures: string[] = []
    let statesAudited = 0

    async function openPlace(p: Page, placeId: string, kind: "place" | "folded" | "citadel"): Promise<boolean> {
      if (kind === "citadel") {
        const ok = await p.eval<boolean>(`(() => {
          const el = document.querySelector('.atlas-citadel[data-place="citadel"]');
          if (!el) return false;
          el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          return true;
        })()`)
        if (!ok) return false
        await p.waitFor(`document.querySelector('.atlas-sheet[data-open="true"][data-kind="citadel"]')`, "citadel sheet")
        await p.settle()
        return true
      }
      if (kind === "folded") {
        const foldId = await p.eval<string | null>(`(() => {
          const el = document.querySelector('.atlas-place-node[data-kind="folded"]');
          if (!el) return null;
          el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          return el.getAttribute("data-place");
        })()`)
        if (!foldId) return false
        await p.waitFor(`document.querySelector('.atlas-sheet[data-open="true"][data-kind="folded"]')`, "folded sheet")
        await p.settle()
        return true
      }
      const clicked = await p.eval<boolean>(`(() => {
        const node = document.querySelector('.atlas-place-node[data-place="${placeId}"]')
          || document.querySelector('.atlas-label[data-place="${placeId}"]')
          || document.querySelector('[data-sr-place="${placeId}"]');
        if (!node) return false;
        node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        return true;
      })()`)
      if (!clicked) return false
      await p.waitFor(`document.querySelector('.atlas-sheet[data-open="true"][data-place="${placeId}"]')`, `sheet ${placeId}`)
      await p.settle()
      return true
    }

    async function closeSheetIfMobile(p: Page, wide: boolean) {
      if (wide) return
      const hasOpen = await p.eval<boolean>(`Boolean(document.querySelector('.atlas-sheet[data-open="true"]'))`)
      if (!hasOpen) return
      await p.eval(`document.querySelector(".atlas-sheet-close")?.click()`)
      await p.waitFor(`!document.querySelector('.atlas-sheet[data-open="true"]')`, "close sheet")
      await p.settle()
    }

    function collectIssues(tag: string, rep: AuditReport) {
      statesAudited++
      if (rep.overflows.length) failures.push(`${tag} overflow: ${rep.overflows.slice(0, 3).join("; ")}`)
      if (rep.touchErrors.length) failures.push(`${tag} touch<44px: ${rep.touchErrors.slice(0, 3).join("; ")}`)
      if (rep.boundsErrors.length) failures.push(`${tag} out-of-bounds: ${rep.boundsErrors.slice(0, 3).join("; ")}`)
      if (rep.coverErrors.length) failures.push(`${tag} covered: ${rep.coverErrors.slice(0, 3).join("; ")}`)
      if (rep.footErrors.length) failures.push(`${tag} foot: ${rep.footErrors.slice(0, 3).join("; ")}`)
      if (rep.tinyTexts.length) failures.push(`${tag} text<12px: ${rep.tinyTexts.slice(0, 3).join("; ")}`)
      if (rep.svgOverlaps.length) failures.push(`${tag} svg-overlap: ${rep.svgOverlaps.slice(0, 3).join("; ")}`)
    }

    const jobs: (() => Promise<void>)[] = []
    for (const ds of datasets) {
      for (const vp of viewports) {
        for (const theme of ["dark", "light"] as const) {
          jobs.push(async () => {
            const p = await cdp.newPage({
              contextId: ds.ctx,
              width: vp.width,
              height: vp.height,
              theme,
              reducedMotion: true,
              mobile: vp.mobile,
              touch: vp.touch,
            })
            try {
              await p.goto(`${ds.srv.url}/#w/${ds.projectId}`)
              await p.waitFor(`document.querySelector(".atlas-svg .atlas-place-node")`, `${ds.name} ${vp.name} ${theme}`)
              await p.settle()

              const baseTag = `${ds.name}/${vp.name}/${theme}`
              // Closed map (on desktop >=1180, right panel is docked open by design)
              const closedRep = await p.eval<AuditReport>(ATLAS_AUDIT_EXPR({
                touch: vp.touch,
                expectSheetOpen: vp.wide,
                wide: vp.wide,
              }))
              collectIssues(`${baseTag}/closed`, closedRep)

              // Save closed-map pictures
              if (ds.name === "made-up" && (vp.width === 390 || vp.width === 1440)) {
                const file = join(outDir, `atlas-map-${vp.width}-${theme}.png`)
                writeFileSync(file, await p.screenshot())
                savedPictures.push(file)
              }
              if (ds.name === "60-quests" && vp.width === 390) {
                const file = join(outDir, `atlas-60quests-390-${theme}.png`)
                writeFileSync(file, await p.screenshot())
                savedPictures.push(file)
              }

              // Open sheet for all 7 required kinds
              const sheetChecks: [string, string, "place" | "folded" | "citadel"][] = [
                ["plan", ds.targets.plan, "place"],
                ["stuck", ds.targets.stuck, "place"],
                ["model", ds.targets.model, "place"],
                ["running", ds.targets.running, "place"],
                ["folded", "", "folded"],
                ["wish", ds.targets.wish, "place"],
                ["citadel", "citadel", "citadel"],
              ]

              for (const [label, placeId, kind] of sheetChecks) {
                const opened = await openPlace(p, placeId, kind)
                if (!opened) {
                  failures.push(`${baseTag}/${label}: could not open sheet`)
                  continue
                }
                const rep = await p.eval<AuditReport>(ATLAS_AUDIT_EXPR({
                  touch: vp.touch,
                  expectSheetOpen: true,
                  wide: vp.wide,
                }))
                collectIssues(`${baseTag}/${label}`, rep)

                // Save open-sheet pictures (stuck quest on 390 & 1440 dark/light, and 60-quests stuck sheet on 390 dark)
                if (label === "stuck" && ds.name === "made-up" && (vp.width === 390 || vp.width === 1440)) {
                  const file = join(outDir, `atlas-sheet-${vp.width}-${theme}.png`)
                  writeFileSync(file, await p.screenshot())
                  savedPictures.push(file)
                }
                if (label === "stuck" && ds.name === "60-quests" && vp.width === 390 && theme === "dark") {
                  const file = join(outDir, `atlas-60quests-sheet-390-dark.png`)
                  writeFileSync(file, await p.screenshot())
                  savedPictures.push(file)
                }

                await closeSheetIfMobile(p, vp.wide)
              }
            } finally {
              await p.close()
            }
          })
        }
      }
    }

    // Run viewport jobs with concurrency 4
    const concurrency = 4
    let idx = 0
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (idx < jobs.length) {
        const job = jobs[idx++]!
        await job()
      }
    }))

    recordCheck(
      3,
      failures.length === 0,
      failures.length === 0
        ? `All ${statesAudited} states across 360/390/768/1440 x dark/light x 2 sets passed (0 sideways scroll, >=44px touch, uncovered, sheet foot visible, >=12px text, 0 drawn overlaps)`
        : `${failures.length} failure(s) across ${statesAudited} states: ${failures.slice(0, 6).join(" | ")}`,
    )
  }

  // =========================================================================
  // CHECK 4: Reduced motion: document.getAnimations() has nothing running, two shots 1s apart match
  // =========================================================================

  {
    const p = await cdp.newPage({
      contextId: sixtyCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
      mobile: true,
      touch: true,
    })
    try {
      await p.goto(`${sixtySrv.url}/#w/${sixtyData.project.id}`)
      await p.waitFor(`document.querySelector(".atlas-svg .atlas-place-node")`, "reduced-motion map")
      await p.settle()
      await Bun.sleep(150)

      const runningAnims = await p.eval<string[]>(`(() => {
        const out = [];
        for (const a of document.getAnimations({ subtree: true })) {
          if (a.playState === "running") {
            const t = a.effect && a.effect.target ? a.effect.target.tagName : "unknown";
            out.push(t + ":" + (a.animationName || a.id || "anim"));
          }
        }
        return out;
      })()`)

      const shot1 = await p.screenshot()
      await Bun.sleep(1_000)
      const shot2 = await p.screenshot()
      const identical = shot1.equals(shot2)

      recordCheck(
        4,
        runningAnims.length === 0 && identical,
        runningAnims.length === 0 && identical
          ? `Reduced motion: 0 running animations, two screenshots 1s apart are byte-identical (${shot1.length} B)`
          : `Reduced motion failed: runningAnims=[${runningAnims.join(", ")}], screenshotsIdentical=${identical}`,
      )
    } finally {
      await p.close()
    }
  }

  // =========================================================================
  // CHECK 5: Screen-reader accessibility tree has every place of the map with its state
  // =========================================================================

  {
    const p = await cdp.newPage({
      contextId: sixtyCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
      mobile: true,
      touch: true,
    })
    try {
      await p.send("Accessibility.enable")
      await p.goto(`${sixtySrv.url}/#w/${sixtyData.project.id}`)
      await p.waitFor(`document.querySelector(".atlas-svg .atlas-place-node")`, "ax tree map")
      await p.settle()

      const svgHidden = await p.eval<boolean>(`document.querySelector(".atlas-svg")?.getAttribute("aria-hidden") === "true"`)
      const { nodes } = await p.send<{ nodes: { ignored?: boolean; role?: { value?: string }; name?: { value?: string } }[] }>("Accessibility.getFullAXTree")
      const buttonNames = nodes
        .filter(n => !n.ignored && n.role?.value === "button" && typeof n.name?.value === "string")
        .map(n => n.name!.value!)

      const missing: string[] = []
      const mapQuests = sixtyData.quests.filter(q => q.state !== "stopped")
      for (const q of mapQuests) {
        const expectedState = badge(q)
        const found = buttonNames.some(name => name.includes(q.title) && name.includes(expectedState))
        if (!found) missing.push(`${q.id} (${expectedState})`)
      }
      for (const m of sixtyData.messages) {
        const found = buttonNames.some(name => name.includes(m.text.slice(0, 30)) && name.includes("With the God"))
        if (!found) missing.push(`wish-${m.id}`)
      }
      const hasCitadel = buttonNames.some(name => name.includes(`${sixtyData.project.name} Citadel`))
      if (!hasCitadel) missing.push("citadel")

      const expectedTotal = mapQuests.length + sixtyData.messages.length + 1
      recordCheck(
        5,
        svgHidden && missing.length === 0,
        svgHidden && missing.length === 0
          ? `Accessibility tree (AX): SVG aria-hidden=true, all ${expectedTotal} map places (${mapQuests.length} quests + ${sixtyData.messages.length} wish + citadel) present with title and state`
          : `AX tree failed: svgHidden=${svgHidden}, missing=${missing.length} (${missing.slice(0, 5).join(", ")})`,
      )
    } finally {
      await p.close()
    }
  }

  // =========================================================================
  // CHECK 6: Addresses & 1-tap navigation + draft persistence map -> chat -> reload -> map
  // =========================================================================

  {
    const p = await cdp.newPage({
      contextId: madeUpCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
      mobile: true,
      touch: true,
    })
    try {
      const pid = madeUpData.project.id
      const qid = "q-asking"
      const draft = "Check lantern print margins before shipping"

      // #w/ID -> map
      await p.goto(`${madeUpSrv.url}/#w/${pid}`)
      await p.waitFor(`document.querySelector("main.atlas .atlas-svg")`, "check 6 map")
      await p.settle()

      // Write draft on map
      await p.eval(`(() => {
        const ta = document.querySelector(".atlas .write textarea");
        ta.focus();
      })()`)
      await p.typeText(draft)
      await p.eval(`document.querySelector(".atlas .write textarea")?.blur()`)
      await p.settle()

      // 1 tap to chat (#w/ID/chat) via tabbar "God"
      const godBtn = await p.eval<{ x: number; y: number }>(`(() => {
        const btn = Array.from(document.querySelectorAll(".tabbar button")).find(b => (b.textContent || "").trim() === "God");
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      await p.tapAt(godBtn.x, godBtn.y)
      await p.waitFor(`location.pathname === "/compass/chat" && document.querySelector(".chatpane")`, "1-tap chat")
      await p.settle()
      const draftInChat = await p.eval<string>(`document.querySelector(".chatpane .write textarea")?.value ?? ""`)

      // Reload and confirm draft persists
      await p.reload()
      await p.waitFor(`document.querySelector(".chatpane .write textarea")`, "chat after reload")
      await p.settle()
      const draftAfterReload = await p.eval<string>(`document.querySelector(".chatpane .write textarea")?.value ?? ""`)

      // 1 tap back to map (#w/ID) via tabbar "Map"
      const mapBtn = await p.eval<{ x: number; y: number }>(`(() => {
        const btn = Array.from(document.querySelectorAll(".tabbar button")).find(b => (b.textContent || "").includes("Map"));
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      await p.tapAt(mapBtn.x, mapBtn.y)
      await p.waitFor(`location.pathname === "/compass" && document.querySelector("main.atlas .atlas-svg")`, "1-tap back to map")
      await p.settle()
      const draftBackOnMap = await p.eval<string>(`document.querySelector(".atlas .write textarea")?.value ?? ""`)

      // Clear draft so it does not pollute other tests
      await p.eval(`(() => {
        const ta = document.querySelector(".atlas .write textarea");
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        set.call(ta, "");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`)

      // #w/ID/board -> List
      const listBtn = await p.eval<{ x: number; y: number }>(`(() => {
        const btn = Array.from(document.querySelectorAll(".tabbar button")).find(b => (b.textContent || "").includes("List"));
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      await p.tapAt(listBtn.x, listBtn.y)
      await p.waitFor(`location.pathname === "/compass/board" && document.querySelector("aside .board-quests")`, "board list")
      await p.settle()

      // #w/ID/board/QUEST
      await p.eval(`location.hash = "#w/${pid}/board/${qid}"`)
      await p.waitFor(`document.querySelector('aside article.quest[data-quest="${qid}"][data-chosen]')`, "board chosen quest")
      await p.settle()

      // #w/ID -> open sheet -> tap Open -> #w/ID/quest/QUEST -> back to map
      await p.eval(`location.hash = "#w/${pid}"`)
      await p.waitFor(`document.querySelector("main.atlas .atlas-svg")`, "back to map before quest")
      await p.settle()
      await p.eval(`(() => {
        const el = document.querySelector('.atlas-place-node[data-place="${qid}"]') || document.querySelector('[data-sr-place="${qid}"]');
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      })()`)
      await p.waitFor(`document.querySelector('.atlas-sheet[data-open="true"] .atlas-sheet-open')`, "sheet open for quest")
      await p.eval(`document.querySelector('.atlas-sheet[data-open="true"] .atlas-sheet-open').click()`)
      await p.waitFor(`/^\\/compass\\/\\d+/.test(location.pathname) && document.querySelector('main.questpage[data-quest="${qid}"]')`, "quest page opened")
      await p.settle()

      // Back button returns to the map (#w/ID)
      await p.eval(`document.querySelector("main.questpage .qp-back").click()`)
      await p.waitFor(`location.pathname === "/compass" && document.querySelector("main.atlas .atlas-svg")`, "back from quest page to map")
      await p.settle()

      const ok = draftInChat === draft && draftAfterReload === draft && draftBackOnMap === draft
      recordCheck(
        6,
        ok,
        ok
          ? `Addresses (#w/ID, 1-tap #w/ID/chat & back, #w/ID/board, #w/ID/board/${qid}, #w/ID/quest/${qid} & back) all worked; draft preserved across map->chat->reload->map`
          : `Draft mismatch: inChat=${JSON.stringify(draftInChat)} afterReload=${JSON.stringify(draftAfterReload)} backOnMap=${JSON.stringify(draftBackOnMap)}`,
      )
    } finally {
      await p.close()
    }
  }

  // =========================================================================
  // CHECK 7: Writing a wish -> unknown sign within 1s -> server turns it into a quest -> quest in its place
  // =========================================================================

  {
    const p = await cdp.newPage({
      contextId: writeCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
      mobile: true,
      touch: true,
    })
    try {
      const pid = madeUpData.project.id
      const wishText = "Add night reading lamp dimmer switch"
      await p.goto(`${writeSrv.url}/#w/${pid}`)
      await p.waitFor(`document.querySelector("main.atlas .atlas-svg .atlas-place-node")`, "check 7 map")
      await p.settle()

      const existingWishIds = await p.eval<string[]>(
        `Array.from(document.querySelectorAll('[data-sr-place^="wish-"]')).map(el => el.getAttribute("data-sr-place"))`,
      )

      await p.eval(`document.querySelector(".atlas .write textarea").focus()`)
      await p.typeText(wishText)
      await p.settle()

      const sendStart = performance.now()
      await p.eval(`document.querySelector(".atlas .write .send").click()`)
      await p.waitFor(`(() => {
        const known = ${JSON.stringify(existingWishIds)};
        const nodes = Array.from(document.querySelectorAll('.atlas-place-node[data-state="unknown"]'));
        return nodes.some(n => !known.includes(n.getAttribute("data-place")));
      })()`, "unknown sign after send", 3_000)
      const appearMs = performance.now() - sendStart

      const newWishPlaceId = await p.eval<string>(`(() => {
        const known = ${JSON.stringify(existingWishIds)};
        const n = Array.from(document.querySelectorAll('.atlas-place-node[data-state="unknown"]')).find(x => !known.includes(x.getAttribute("data-place")));
        return n ? n.getAttribute("data-place") : "";
      })()`)
      const newMsgId = newWishPlaceId.replace(/^wish-/, "")

      // Wait briefly for the server to store the message in SQLite
      let savedMsg: Message | null = null
      for (let i = 0; i < 40; i++) {
        const r = await fetch(`${writeSrv.url}/api/message/${newMsgId}`, {
          headers: { authorization: `Bearer ${writeSrv.key}` },
        })
        if (r.ok) {
          savedMsg = await r.json() as Message
          break
        }
        await Bun.sleep(50)
      }
      if (!savedMsg) throw new Error(`Sent wish message ${newMsgId} was not stored on server`)

      // Transition server documents: mark the message as became quest & write the new quest in ichor.db, restart server on same port
      await stopProc(writeSrv.proc)
      const convertedQuestId = "q-from-wish-7"
      {
        const db = new Database(join(writeSrv.homeDir, "ichor.db"))
        const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
        const updatedMsg: Message = {
          ...savedMsg,
          note: "done",
          state: undefined,
          became: { kind: "quest", quest: convertedQuestId },
          quest: convertedQuestId,
        }
        const newQuest: Quest = {
          id: convertedQuestId,
          n: 99,
          project: pid,
          title: wishText,
          goal: "Add a gentle night reading lamp dimmer switch.",
          state: "working",
          hero: madeUpLeaders[0]!.id,
          round: 1,
          notes: [newMsgId],
          at: Date.now(),
          events: [{ at: Date.now(), what: "posted" }, { at: Date.now(), what: "planned" }, { at: Date.now(), what: "begun", n: 1 }],
        }
        put.run("message", updatedMsg.id, JSON.stringify(updatedMsg))
        put.run("quest", newQuest.id, JSON.stringify(newQuest))
        db.close()
      }
      await startIchor("write-after", writeSrv.homeDir, writeSrv.port)

      // Live page reconnects automatically (or after socket reconnect) and replaces the wish sign with the quest
      await p.waitFor(`(() => {
        const gone = !document.querySelector('[data-place="${newWishPlaceId}"]') && !document.querySelector('[data-sr-place="${newWishPlaceId}"]');
        const questHere = Boolean(document.querySelector('.atlas-place-node[data-place="${convertedQuestId}"]'));
        return gone && questHere;
      })()`, "wish converted to quest on map", 15_000)

      const pass = appearMs <= 1000 && Boolean(newMsgId)
      recordCheck(
        7,
        pass,
        `Writing wish -> unknown sign (${newWishPlaceId}) appeared in ${fmtMs(appearMs)} (<=1000 ms); after server converted message to quest ${convertedQuestId}, unknown sign disappeared and quest took its place`,
      )
    } finally {
      await p.close()
    }
  }

  // =========================================================================
  // CHECK 8: Open keyboard viewport (390x430, writing box focused): box & send visible, draft stays
  // =========================================================================

  {
    const p = await cdp.newPage({
      contextId: madeUpCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
      mobile: true,
      touch: true,
    })
    try {
      const draft = "Draft kept while mobile keyboard is open"
      await p.goto(`${madeUpSrv.url}/#w/${madeUpData.project.id}`)
      await p.waitFor(`document.querySelector(".atlas .write textarea")`, "check 8 composer")
      await p.settle()

      await p.eval(`document.querySelector(".atlas .write textarea").focus()`)
      await p.typeText(draft)
      await p.setViewport(390, 430)
      await p.settle()

      const kb = await p.eval<{
        focused: boolean
        taInside: boolean
        sendInside: boolean
        taHit: boolean
        sendHit: boolean
        fontSize: number
        draftVal: string
        tabbarHidden: boolean
        overflowX: boolean
      }>(`(() => {
        const W = window.innerWidth, H = window.innerHeight;
        const ta = document.querySelector(".atlas .write textarea");
        const send = document.querySelector(".atlas .write .send");
        const tabbar = document.querySelector(".tabbar");
        const tr = ta.getBoundingClientRect();
        const sr = send.getBoundingClientRect();
        const inside = r => r.width > 0 && r.height > 0 && r.left >= -0.5 && r.top >= -0.5 && r.right <= W + 0.5 && r.bottom <= H + 0.5;
        const hitOk = (el, r) => {
          const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !!(h && (h === el || el.contains(h)));
        };
        return {
          focused: document.activeElement === ta,
          taInside: inside(tr),
          sendInside: inside(sr),
          taHit: hitOk(ta, tr),
          sendHit: hitOk(send, sr),
          fontSize: parseFloat(getComputedStyle(ta).fontSize),
          draftVal: ta.value,
          tabbarHidden: !tabbar || getComputedStyle(tabbar).display === "none",
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      })()`)

      // Clean up draft
      await p.eval(`(() => {
        const ta = document.querySelector(".atlas .write textarea");
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        set.call(ta, "");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`)

      const pass = kb.focused && kb.taInside && kb.sendInside && kb.taHit && kb.sendHit && kb.fontSize >= 16 && kb.draftVal === draft && !kb.overflowX
      recordCheck(
        8,
        pass,
        `Open keyboard 390x430 focused: boxInside=${kb.taInside}(hit=${kb.taHit}), sendInside=${kb.sendInside}(hit=${kb.sendHit}), font=${kb.fontSize}px, tabbarHidden=${kb.tabbarHidden}, draftIntact=${kb.draftVal === draft}, overflowX=${kb.overflowX}`,
      )
    } finally {
      await p.close()
    }
  }

  // =========================================================================
  // CHECK 9: Atlas script blocked -> fallback message with Reload and link to chat shows
  // =========================================================================

  {
    const freshCtx = await cdp.createContext()
    await signInContext(cdp, freshCtx, madeUpSrv)
    const p = await cdp.newPage({
      contextId: freshCtx,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
      mobile: true,
      touch: true,
    })
    try {
      await p.send("Fetch.enable", { patterns: [{ urlPattern: "*.js", requestStage: "Request" }] })
      let blockedCount = 0
      p.on("Fetch.requestPaused", async ev => {
        const url: string = ev.request?.url ?? ""
        const isAtlas = atlasChunkUrl ? url === atlasChunkUrl : (url !== entryScriptUrl && !url.endsWith("/sw.js"))
        try {
          if (isAtlas) {
            blockedCount++
            await p.send("Fetch.failRequest", { requestId: ev.requestId, errorReason: "Failed" })
          } else {
            await p.send("Fetch.continueRequest", { requestId: ev.requestId })
          }
        } catch {}
      })

      await p.goto(`${madeUpSrv.url}/#w/${madeUpData.project.id}`)
      await p.waitFor(`document.querySelector('.atlas-fallback[role="alert"]')`, "atlas fallback alert")
      await p.settle()

      const fb = await p.eval<{
        text: string
        hasReload: boolean
        reloadH: number
        chatHref: string
        chatH: number
      }>(`(() => {
        const root = document.querySelector('.atlas-fallback[role="alert"]');
        const reload = Array.from(root.querySelectorAll("button")).find(b => (b.textContent || "").trim() === "Reload");
        const chat = root.querySelector('a[href="#w/${madeUpData.project.id}/chat"]');
        return {
          text: (root.textContent || "").trim().replace(/\\s+/g, " "),
          hasReload: Boolean(reload),
          reloadH: reload ? reload.getBoundingClientRect().height : 0,
          chatHref: chat ? chat.getAttribute("href") : "",
          chatH: chat ? chat.getBoundingClientRect().height : 0,
        };
      })()`)

      const pass = blockedCount >= 1 && fb.hasReload && fb.reloadH >= 43.5 && fb.chatHref === `#w/${madeUpData.project.id}/chat` && fb.chatH >= 43.5
      recordCheck(
        9,
        pass,
        `Atlas script blocked (${blockedCount} failed req): fallback shown with Reload (${fb.reloadH.toFixed(0)}px) and chat link ${fb.chatHref} (${fb.chatH.toFixed(0)}px)`,
      )
    } finally {
      await p.close()
    }
  }

  cdp.close()

  console.log(`\nPictures (${savedPictures.length}) in ${outDir}:`)
  for (const f of savedPictures.sort()) console.log(`  ${f}`)

  const failed = checkLines.filter(c => !c.pass)
  console.log(`\n${checkLines.length - failed.length}/${checkLines.length} checks passed (Chrome: ${basename(chromeBin!)})`)
  return failed.length ? 1 : 0
}

let exitCode = 1
try {
  exitCode = await run()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  exitCode = 1
} finally {
  await cleanup()
}
process.exit(exitCode)
