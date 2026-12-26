/**
 * Made-up datasets for the phone test (`LITTLE`, `MUCH`, and `EMPTY`), plus throwaway DB/session seeding.
 * Kept separate from `deploy/made-up.ts` so existing tests that rely on `made-up.ts` do not change.
 * All names, projects and addresses are invented.
 */
import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { defaults as rentDefaults } from "../src/elastic.ts"
import { NEWS_KEY } from "../src/reply.ts"
import { WAIT_PLACE } from "../src/status.ts"
import type { Habit, Leader, Message, Project, Quest, Routine, Schedule, Server, Settings, Task, Tavern, Todo, User } from "../src/types.ts"
import { seedServerWork } from "./phone-servers.ts"
import { makeGoLiveData, writeGoLiveMedia } from "./golive-data.ts"
import { byKey, leaders as baseLeaders, project as baseProject, quests as baseQuests, tasks as baseTasks } from "./made-up.ts"

export type DatasetKind = "little" | "much" | "empty"

export type SeededDb = {
  kind: DatasetKind
  ownerEmail: string
  ownerToken: string
  guestToken: string
  /** Somebody who belongs to the first God and to no other. */
  memberToken: string
  noGodToken: string
  hasFolder: boolean
  /** Placeholder values used to fill `src/web/routes.ts` patterns. */
  placeholders: {
    workspace: string
    quest: string
    thread: string
    turn: string
    file: string
    entry: string
  }
  /** Made-up pre-"Go live" quests seeded in MUCH so the phone test opens and audits each one. */
  goLiveQuests?: { id: string; key: string }[]
}

function seedFolderRepo(ichorHome: string, files: Record<string, string>): string {
  const bareDir = join(ichorHome, "home.git")
  const seedDir = join(ichorHome, "home-seed")
  const gitHome = join(ichorHome, "git-home")
  mkdirSync(gitHome, { recursive: true })
  writeFileSync(join(gitHome, ".gitconfig"), "[user]\n\tname = Owner\n\temail = owner@example.invalid\n[init]\n\tdefaultBranch = main\n")
  const gitEnv = { PATH: process.env.PATH!, HOME: gitHome }
  const git = (args: string[], cwd?: string) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`)
  }
  git(["init", "-q", "--bare", "-b", "main", bareDir])
  git(["clone", "-q", bareDir, seedDir])
  for (const [rel, content] of Object.entries(files)) {
    const full = join(seedDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  git(["add", "-A"], seedDir)
  git(["commit", "-q", "-m", "Seed made-up folder files"], seedDir)
  git(["push", "-q", "-u", "origin", "main"], seedDir)
  rmSync(seedDir, { recursive: true, force: true })
  rmSync(gitHome, { recursive: true, force: true })
  return bareDir
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const tok = () => randomBytes(24).toString("base64url")

const SVG_AMBER = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><polygon points="32,4 58,28 32,60 6,28" fill="#d97706"/><polygon points="32,14 48,28 32,48 16,28" fill="#fef3c7"/></svg>`
const SVG_INK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect x="10" y="10" width="44" height="44" rx="10" fill="#101218"/><circle cx="32" cy="32" r="10" fill="#101218"/></svg>`
const SVG_CHALK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="22" fill="#ffffff"/></svg>`

function writeLogoFile(ichorHome: string, svg: string, path: string) {
  const bytes = new TextEncoder().encode(svg)
  const id = createHash("sha256").update(bytes).digest("hex")
  const dir = join(ichorHome, "logos")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, id), bytes)
  return { id, type: "image/svg+xml", size: bytes.byteLength, w: 64, h: 64, path }
}

/** Creates throwaway `ichor.db` and `auth.db` inside `ichorHome` before Ichor starts. */
export function seedPhoneDb(ichorHome: string, kind: DatasetKind): SeededDb {
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })

  const ownerEmail = "owner@example.invalid"
  const ownerToken = tok()
  const guestToken = tok()
  const memberToken = tok()
  const noGodToken = tok()

  // Seed auth.db with cookie sessions (via "ts", never using /open).
  const authPath = join(ichorHome, "auth.db")
  const auth = new Database(authPath, { create: true })
  chmodSync(authPath, 0o600)
  auth.run("PRAGMA journal_mode = WAL")
  auth.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
  const until = Date.now() + 7 * 86_400_000
  auth.run("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)", [sha(ownerToken), "owner", ownerEmail, "ts", until])
  auth.run("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)", [sha(guestToken), "guest-maren", "maren@example.invalid", "ts", until])
  auth.run("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)", [sha(memberToken), "member-ines", "ines@example.invalid", "ts", until])
  auth.run("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)", [sha(noGodToken), "guest-nogod", "nogod@example.invalid", "ts", until])
  auth.close()

  // Seed ichor.db with documents.
  const dbPath = join(ichorHome, "ichor.db")
  const db = new Database(dbPath, { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = (docKind: string, doc: { id: string } & Record<string, unknown>) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [docKind, doc.id, JSON.stringify(doc)])

  const now = Date.now()
  const min = (m: number) => now - m * 60_000

  const users: User[] = [
    { id: "owner", name: "Owner", email: ownerEmail, role: "owner", at: min(10_000), seen: now, ...(kind === "much" && { looked: { [NEWS_KEY]: min(1_000) } }) },
    { id: "guest-maren", name: "Maren Lind", email: "maren@example.invalid", role: "guest", at: min(5_000), seen: min(2) },
    { id: "member-ines", name: "Ines Arvid", email: "ines@example.invalid", role: "guest", at: min(4_500), seen: min(3), ...(kind === "much" && { looked: { [NEWS_KEY]: min(1_000) } }) },
    { id: "guest-nogod", name: "Orin Vale", email: "nogod@example.invalid", role: "guest", at: min(4_000), seen: min(10) },
  ]
  for (const u of users) put("user", u)

  const writeTranscript = (id: string, messages: { turn: number; who: "told" | "owner" | "agent"; text: string; result?: Record<string, unknown> }[]) => {
    const dir = join(ichorHome, "transcripts")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const raw = JSON.stringify({ v: 1, size: 320, messages })
    writeFileSync(join(dir, id), Bun.gzipSync(Buffer.from(raw, "utf8")))
    return Buffer.byteLength(raw, "utf8")
  }

  if (kind === "empty") {
    const settings: Settings = { id: "main", rent: { ...rentDefaults } }
    put("settings", settings)
    db.close()
    return {
      kind,
      ownerEmail,
      ownerToken,
      guestToken,
      memberToken,
      noGodToken,
      hasFolder: false,
      placeholders: { workspace: "", quest: "", thread: "", turn: "", file: "", entry: "" },
    }
  }

  const entry = "ask-export-name"
  const multi = byKey.question_multi!
  put("quest", {
    ...multi, id: "q-export-name", n: 901, title: "Name exported reading notes", at: min(9),
    questions: [{ ...multi.questions![0]!, id: entry, at: min(3), parts: [{
      text: `When two books share a title, how should we name their exported notes so that the files stay distinct on a phone and on a shared drive? The longest title in the collection is ${"NotesFromTheReadingRoom".repeat(12)}. What should the file name look like for the second book?`,
      choices: [],
    }] }],
  } satisfies Quest)
  put("message", { id: "m-inbox", project: "lantern", from: "god", at: now, asks: true,
    text: "Where should I put the reading summary?", answers: ["In the chat", "On the board"] } satisfies Message)

  if (kind === "little") {
    for (const q of [byKey.question_choices!, multi]) put("quest", { ...q, at: min(14), questions: q.questions!.map(x => ({ ...x, at: min(5) })) })
    const godStarted = min(21)
    const trWSize = writeTranscript("tr-lit-w", [
      { turn: 1, who: "told", text: "Add a mute toggle to the timer settings." },
      { turn: 1, who: "agent", text: "Added the mute toggle and verified narrow screens.", result: { done: true, result: "Added mute toggle to timer settings." } },
    ])
    const trRSize = writeTranscript("tr-lit-r", [
      { turn: 1, who: "told", text: "Keep weekend schedule cards readable at 360px." },
      { turn: 1, who: "agent", text: "Formatted weekend schedule rows cleanly for phones.", result: { done: true, result: "Formatted weekend rows." } },
    ])
    const trGodSize = writeTranscript("tr-lit-god", [
      { turn: 1, who: "told", text: "Owner wrote: Add a gentle chime when a study timer ends." },
      { turn: 1, who: "agent", text: "Posted Quest 1 and asked a Leader to plan it.", result: { reply: "Posted quest 1 and asked a Leader to plan it." } },
    ])
    const proj: Project = {
      ...baseProject,
      id: "lantern",
      name: "Lantern",
      url: "https://example.invalid/lantern.git",
      members: ["member-ines"],
      memory: [],
      godTurns: [
        { started: godStarted, ended: godStarted + 12_000, thread: "th-lit-god", server: "north", model: "atelier/quill:high", state: "done", transcript: "tr-lit-god", size: trGodSize },
      ],
    }
    const hearth: Project = { ...proj, id: "hearth", name: "Hearth", url: "https://example.invalid/hearth.git", members: ["guest-maren"] }
    const qWorkspace: Quest = {
      ...byKey.asking!,
      id: "q-little-w",
      project: proj.id,
      n: 1,
      at: min(20),
      agents: [
        { thread: "th-lw-1", role: "builder", n: 1, server: "north", model: "atelier/spark:medium", started: min(18), ended: min(14), state: "done", transcript: "tr-lit-w", size: trWSize },
      ],
    }
    const qHearth: Quest = {
      id: "q-little-r",
      project: hearth.id,
      n: 2,
      title: "Show weekend schedule in Hearth",
      goal: "Make the weekend schedule clear on small screens.",
      state: "working",
      round: 1,
      at: min(12),
      events: [{ at: min(12), what: "posted" }],
      agents: [
        { thread: "th-lr-1", role: "builder", n: 1, server: "north", model: "atelier/spark:medium", started: min(8), ended: min(4), state: "done", transcript: "tr-lit-r", size: trRSize },
      ],
    }
    const tWorkspace: Task = {
      id: "t-little-w-1",
      quest: qWorkspace.id,
      n: 1,
      title: "Add mute toggle to timer",
      plain: "Add a mute toggle to the timer settings.",
      brief: "Add a mute switch in timer settings.",
      role: "builder",
      after: [],
      state: "waiting",
      tries: 1,
    }
    const tHearth: Task = {
      id: "t-little-r-1",
      quest: qHearth.id,
      n: 1,
      title: "Format weekend rows",
      plain: "Format weekend rows for narrow viewports.",
      brief: "Keep weekend schedule cards readable at 360px.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "north", thread: "th-lr-1", link: "https://t3.example.invalid/lr1", model: "atelier/spark:medium", started: min(8) },
    }
    const msgs: Message[] = [
      { id: "m-lit-1", project: proj.id, from: "you", by: "owner", text: "Add a gentle chime when a study timer ends.", at: min(22), note: "done", became: { kind: "quest", quest: qWorkspace.id } },
      { id: "m-lit-2", project: proj.id, from: "god", text: "Posted quest 1 and asked a Leader to plan it.", quest: qWorkspace.id, at: min(21) },
      { id: "m-lit-r1", project: hearth.id, from: "you", by: "guest-maren", text: "Could Hearth show the weekend schedule cleanly?", at: min(15), note: "done", became: { kind: "quest", quest: qHearth.id } },
      { id: "m-lit-r2", project: hearth.id, from: "god", text: "Posted the quest for Hearth.", quest: qHearth.id, at: min(14) },
    ]
    put("project", proj)
    put("project", hearth)
    put("quest", qWorkspace)
    put("quest", qHearth)
    put("task", tWorkspace)
    put("task", tHearth)
    for (const m of msgs) put("message", m)
    const littleTodos: Todo[] = [
      {
        id: "td-lit-1",
        project: proj.id,
        text: "Send the weekend summary once quest 1 is live",
        by: "god",
        from: "m-lit-1",
        state: "open",
        when: { after: qWorkspace.id },
        order: 1,
        at: min(21),
        changed: min(21),
      },
      {
        id: "td-lit-2",
        project: proj.id,
        text: "Check the study timer chime on phone speakers",
        by: "you",
        state: "open",
        order: 2,
        at: min(10),
        changed: min(10),
        due: { at: min(5), why: "now" },
      },
      {
        id: "td-lit-3",
        project: proj.id,
        text: "Verify mute button label",
        by: "god",
        state: "done",
        order: 3,
        at: min(200),
        changed: min(30),
        ended: min(30),
        closed: "Done by the God",
      },
    ]
    for (const td of littleTodos) put("todo", td)
    put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)
    db.close()

    return {
      kind,
      ownerEmail,
      ownerToken,
      guestToken,
      memberToken,
      noGodToken,
      hasFolder: false,
      placeholders: {
        workspace: proj.id,
        quest: qWorkspace.id,
        thread: "th-lw-1",
        turn: String(godStarted),
        entry,
        file: "god/INSTRUCTIONS.md",
      },
    }
  }

  // --- MUCH dataset: dense workspaces, quests, messages, long names, long unbroken words, code, tables ---

  const fAmber = writeLogoFile(ichorHome, SVG_AMBER, "public/logo.svg")
  const fInk = writeLogoFile(ichorHome, SVG_INK, "assets/logo-dark.svg")
  const fChalk = writeLogoFile(ichorHome, SVG_CHALK, "assets/logo-white.svg")

  const extraUsers: User[] = [
    { id: "guest-tomas", name: "Tomas Halvorsen-Kowalski The Third", email: "tomas@example.invalid", role: "guest", at: min(8_000), seen: min(5) },
    { id: "guest-linnea", name: "Linnea Sorensson", email: "linnea@example.invalid", role: "guest", at: min(7_000), seen: min(1) },
  ]
  for (const u of extraUsers) put("user", u)

  const longUnbroken = "superlongunbrokenidentifierwithoutanyspacesanywhere_0123456789abcdef0123456789abcdef_end"
  const wideCode = [
    "```ts",
    "export function formatLongMetricRow(workspaceIdentifier: string, thresholdMilliseconds: number, extraPayloadTag: string): string {",
    `  const token = "${longUnbroken}"`,
    "  return `${workspaceIdentifier} :: ${thresholdMilliseconds}ms :: ${extraPayloadTag} :: ${token}`",
    "}",
    "```",
  ].join("\n")
  const wideTable = [
    "| Metric | Baseline | Current | Change | Server | Notes |",
    "| --- | ---: | ---: | ---: | --- | --- |",
    "| First paint | 412 ms | 380 ms | -7.8% | north-primary-eu | Cached stylesheets and compact shell |",
    `| Bundle weight | 118 KB | 121 KB | +2.5% | south-secondary-us | ${longUnbroken.slice(0, 42)} |`,
    "| Search latency | 18 ms | 14 ms | -22.2% | north-primary-eu | Indexed quests, tasks and notes |",
  ].join("\n")

  const muchGodStarted = min(18)
  const trMuchWSize = writeTranscript("tr-much-w", [
    { turn: 1, who: "told", text: `Update the weekly reading progress layout and keep unbroken tokens like ${longUnbroken} inside 360px screens.` },
    {
      turn: 1,
      who: "agent",
      text: `Updated the chart header and verified 360 px and 390 px layouts.\n\n${wideCode}\n\n${wideTable}`,
      result: {
        done: true,
        result: "Updated the weekly reading progress view with zero horizontal overflow.",
        summary: "Checked 360px and 390px in dark and light themes.",
      },
    },
  ])
  const trMuchRSize = writeTranscript("tr-much-r", [
    { turn: 1, who: "told", text: `Create print media rules for shared reading notes without overflowing ${longUnbroken}.` },
    {
      turn: 1,
      who: "agent",
      text: "Added print rules and wrapped long headings in shared reading notes.",
      result: { done: true, result: "Added print stylesheet for shared reading notes." },
    },
  ])
  const trMuchGodSize = writeTranscript("tr-much-god", [
    { turn: 1, who: "told", text: `Owner wrote: Audit phone layouts and long identifiers like ${longUnbroken}.` },
    {
      turn: 1,
      who: "agent",
      text: "Reviewed the open quests and checked phone contrast across dark and light themes.",
      result: { reply: "Posted the phone audit quest and updated the board." },
    },
  ])

  const lanternProject: Project = {
    ...baseProject,
    id: "lantern",
    name: "Lantern Reading Studio",
    members: ["member-ines"],
    url: "https://example.invalid/atelier-collective/lantern-reading-studio-monorepo.git",
    live: "https://lantern-studio.example.invalid/health",
    routing: "Use Quill for planning and judging. Use Spark for UI builders. Use Reed for focused unit tests.",
    logo: { pick: "auto", show: fAmber, found: fAmber, list: [fAmber, fInk, fChalk], mark: "m-much", commit: "a".repeat(40), at: min(120) },
    godTurns: [
      { started: muchGodStarted, ended: muchGodStarted + 15_000, thread: "th-much-god", server: "north", model: "atelier/quill:high", state: "done", transcript: "tr-much-god", size: trMuchGodSize },
    ],
    memory: [
      { id: "mem-1", text: "Keep every tap target at least 44 px tall on phones, including icon buttons and summary rows.", from: "the owner", at: min(400) },
      { id: "mem-2", text: `Never let unbroken identifiers like \`${longUnbroken}\` force sideways scrolling on narrow screens.`, from: "Quest 4", at: min(300) },
      { id: "mem-3", text: "Always check both dark and light themes at 360 px and 390 px widths before shipping.", from: "the owner", at: min(200) },
      { id: "mem-4", text: "Prefer concise status sentences over stacked badges.", from: "Quest 6", at: min(100) },
    ],
  }

  const projects: Project[] = [
    lanternProject,
    { ...baseProject, id: "cinder", name: "Cinder Notes", url: "https://example.invalid/cinder-notes.git", logo: { pick: "auto", show: fInk, found: fInk, list: [fInk] } },
    { ...baseProject, id: "quill-long", name: "Quill Accounting For Independent Bookbinders And Small Print Workshops", url: "https://example.invalid/quill-accounting-workshops.git", logo: { pick: "auto", show: fChalk, found: fChalk, list: [fChalk] } },
    { ...baseProject, id: "northbridge", name: "NorthbridgeSupercalifragilisticexpialidociousPlatformServices", url: "https://example.invalid/northbridge.git" },
    { ...baseProject, id: "harbor", name: "Harbor Transit", url: "https://example.invalid/harbor-transit.git" },
    { ...baseProject, id: "meadow", name: "Meadow Almanac", url: "https://example.invalid/meadow-almanac.git" },
    { ...baseProject, id: "old-loom", name: "Old Loom Archive", url: "https://example.invalid/old-loom.git", archived: min(9_000) },
    { ...baseProject, id: "old-press", name: "Retired Press Notes With A Very Long Historical Workspace Title", url: "https://example.invalid/old-press.git", archived: min(12_000) },
  ]
  for (const p of projects) put("project", p)

  // Gods that several people share: many people, a very long name, and one word that cannot be broken.
  const shared = (id: string, name: string, members: string[]): Project => ({ ...lanternProject, id, name, url: `https://example.invalid/${id}.git`, members, memory: [], fresh: undefined })
  put("project", shared("design", "Design Review And Cross-Studio Mobile Architecture Sync", ["guest-maren", "guest-tomas", "guest-linnea", "member-ines"]))
  put("project", shared("longword", "GodWithAnUnbrokenTitleSupercalifragilisticexpialidocious", ["guest-maren"]))

  // All made-up quests (covering every state, wait, pause, stuck, delivered, legacy) shifted near current time
  const shift = now - Math.max(...baseQuests.map(q => q.ended ?? q.at)) - 5 * 60_000
  const shiftRun = <T extends { started: number; ended?: number } | undefined>(r: T): T =>
    r ? { ...r, started: r.started + shift, ...(r.ended !== undefined && { ended: r.ended + shift }) } : r
  for (const q of baseQuests) {
    put("quest", {
      ...q,
      at: q.at + shift,
      questions: q.questions?.map(x => ({ ...x, at: x.at + shift })),
      ...(q.ready !== undefined && { ready: q.ready + shift }),
      ...(q.pushed !== undefined && { pushed: q.pushed + shift }),
      ...(q.ended !== undefined && { ended: q.ended + shift }),
      leader: shiftRun(q.leader),
      judge: shiftRun(q.judge),
      events: q.events?.map(e => ({ ...e, at: e.at + shift })),
      ...(q.id === byKey.working_tasks!.id ? {
        agents: [
          { thread: "th-much-w-4", role: "builder", n: 4, server: "north", model: "atelier/spark:medium", branch: "ichor/q14-4-streak", started: min(14), ended: min(6), state: "done", transcript: "tr-much-w", size: trMuchWSize },
        ],
      } : {}),
    })
  }
  for (const t of baseTasks) {
    put("task", { ...t, run: shiftRun(t.run), check: shiftRun(t.check) })
  }

  // Line of 14 waiting quests for "This one first": #84 waits for #81 and #82 and is marked first,
  // #81 and #82 moved up with it, and #80 carries a long title.
  const waitingLineTitles = [
    "Add quick jump to pinned notebooks from the top bar",
    "Keep search filter words when switching back from a note",
    "Show total reading time for each saved shelf",
    "Allow renaming tags without losing existing links",
    "Add plain text copy button on every weekly summary",
    "Warn before closing a draft with unsaved edits",
    "Remember collapsed chapters inside long essays",
    "Highlight search matches inside quoted passages",
    "Show offline queue count on the notebook header",
    "Reorganize the multi-column archive sidebar, keyboard shortcut overlay, and print layout headers without crowding narrow phone screens",
    "Prepare shared shelf data format for instant filtering",
    "Add lightweight index cache for archived notebooks",
    "Add export shortcut for weekly reading notes",
    "Instant filtered shelf built on the new format and cache",
  ]
  for (let i = 0; i < waitingLineTitles.length; i++) {
    const n = 71 + i
    const id = `q-line-${i + 1}`
    const isMarkedFirst = n === 84
    const isMovedUp = n === 81 || n === 82
    const postedAt = min(40 - i)
    const plannedAt = min(38 - i)
    const waitedAt = min(36 - i)
    const quest: Quest = {
      id,
      project: "lantern",
      n,
      title: waitingLineTitles[i]!,
      goal: isMarkedFirst
        ? "Build on quests 81 and 82: instant filtered shelf using the shared format and cache."
        : `Deliver ${waitingLineTitles[i]!.toLowerCase()} cleanly on phone and desktop.`,
      state: "working",
      round: 1,
      at: postedAt,
      ...(isMarkedFirst
        ? {
            behind: [81, 82],
            after: [81, 82],
            first: { at: min(2), with: [81, 82] },
            why: "After quests 81 and 82.",
            events: [
              { at: postedAt, what: "posted" },
              { at: plannedAt, what: "planned" },
              { at: waitedAt, what: "waits", cause: "quest", why: "After quests 81 and 82." },
            ],
          }
        : {
            ...(isMovedUp ? { firstFor: 84 } : {}),
            why: WAIT_PLACE,
            events: [
              { at: postedAt, what: "posted" },
              { at: plannedAt, what: "planned" },
              { at: waitedAt, what: "waits", cause: "room", why: WAIT_PLACE },
            ],
          }),
    }
    put("quest", quest)
    put("task", {
      id: `${id}-1`,
      quest: id,
      n: 1,
      title: `Build part 1 of quest ${n}`,
      plain: `Complete ${waitingLineTitles[i]!.toLowerCase()}.`,
      brief: `Implement quest ${n}.`,
      role: "builder",
      after: [],
      state: "waiting",
      tries: 0,
    } satisfies Task)
  }

  // Pre-"Go live" quests from deploy/golive-data.ts (kept separate from deploy/made-up.ts).
  const goLive = makeGoLiveData({ projectId: lanternProject.id, now })
  writeGoLiveMedia(ichorHome)
  for (const gq of goLive.quests) put("quest", gq)
  for (const gt of goLive.tasks) put("task", gt)
  for (const gm of goLive.media) put("media", gm)
  for (const gmsg of goLive.messages) put("message", gmsg)

  // Quests of the shared God in several states, so that its board and quest pages are full too.
  const sharedQuests: Quest[] = [
    {
      id: "q-shared-ask",
      project: "design",
      n: 60,
      title: "Print shared reading notes cleanly across narrow and wide phone screens",
      goal: "Add a clean print layout and verify that long headings never overflow horizontally.",
      words: [
        "Make shared reading notes print cleanly without clipping long headings.",
        `Also test unbroken tokens like ${longUnbroken} inside quoted blocks.`,
      ],
      state: "asking",
      hero: "lead-sable",
      round: 1,
      at: min(25),
      plan: {
        summary: "Update print stylesheet and wrap long unbroken tokens in notes and headings.",
        tests: ["Print preview stays single-column with zero clipped margins."],
        risks: ["Safari handles page-break properties differently from Chromium."],
        assumed: ["Default print font stays readable in black and white."],
        hard: 2,
      },
      events: [{ at: min(25), what: "posted" }, { at: min(20), what: "planned" }],
      agents: [
        { thread: "th-much-r-1", role: "builder", n: 1, server: "north", model: "atelier/spark:medium", started: min(19), ended: min(15), state: "done", transcript: "tr-much-r", size: trMuchRSize },
      ],
    },
    {
      id: "q-shared-work",
      project: "design",
      n: 61,
      title: `Compact chat header for ${longUnbroken.slice(0, 36)}`,
      goal: "Keep the chat header tidy when many people and Gods are listed.",
      state: "working",
      hero: "lead-kestrel",
      round: 1,
      at: min(40),
      events: [{ at: min(40), what: "posted" }, { at: min(35), what: "begun", n: 1 }],
    },
    {
      id: "q-shared-done",
      project: "design",
      n: 62,
      title: "Sync bookmarks on reconnect",
      goal: "Keep bookmarks up to date after a drop.",
      state: "delivered",
      hero: "lead-bramble",
      built: "Re-synced bookmarks automatically after websocket reconnect.",
      round: 1,
      at: min(400),
      ended: min(360),
      events: [{ at: min(400), what: "posted" }, { at: min(360), what: "delivered" }],
    },
  ]
  for (const rq of sharedQuests) put("quest", rq)
  put("task", {
    id: "t-shared-ask-1",
    quest: "q-shared-ask",
    n: 1,
    title: "Add print layout stylesheet",
    plain: "Add clean print rules for shared reading notes.",
    brief: "Create print media rules and wrap long words.",
    role: "builder",
    after: [],
    state: "waiting",
    tries: 1,
  } satisfies Task)
  put("task", {
    id: "t-shared-work-1",
    quest: "q-shared-work",
    n: 1,
    title: "Trim overflow on the strip of members",
    plain: "Keep member names from overflowing narrow screens.",
    brief: "Ensure `.members` truncates cleanly.",
    role: "builder",
    after: [],
    state: "running",
    tries: 1,
    run: { server: "north", thread: "th-rw-1", link: "https://t3.example.invalid/rw1", model: "atelier/spark:medium", started: min(18) },
  } satisfies Task)

  // Leaders: active with memories & skills + archived leaders
  const richLeaders: Leader[] = [
    {
      ...baseLeaders[0]!,
      memory: [
        { id: "lm-1", text: "Check both 360 px and 390 px viewports with touch enabled.", from: "Quest 4", at: min(800), used: 3 },
        { id: "lm-2", text: `Watch for long unbroken strings such as ${longUnbroken}.`, from: "Quest 5", at: min(500), used: 1 },
      ],
      skills: [
        { id: "ls-1", name: "Phone target audit", text: "Measure every button, summary, and input at 360px and 390px before finishing.", tried: 4, at: min(900) },
        { id: "ls-2", name: "Contrast check", text: "Verify 4.5:1 normal text and 3:1 large text contrast on both themes.", tried: 2, at: min(600) },
      ],
    },
    {
      ...baseLeaders[1]!,
      memory: [{ id: "lm-3", text: "Seed throwaway databases without touching production files.", from: "Quest 3", at: min(700), used: 2 }],
      skills: [{ id: "ls-3", name: "Fast test fixtures", text: "Use deterministic timestamps and invented names.", tried: 1, at: min(650) }],
    },
    baseLeaders[2]!,
    baseLeaders[3]!,
    {
      id: "lead-rowan",
      project: "lantern",
      name: "Rowan",
      field: "Legacy Archive Maintenance",
      avatar: 9,
      xp: 90,
      level: 2,
      delivered: 3,
      memory: [{ id: "lm-old", text: "Old migrations stayed backward compatible.", from: "Quest 1", at: min(4000) }],
      skills: [],
      archived: min(1_500),
      at: min(20_000),
    },
  ]
  for (const l of richLeaders) put("leader", l)

  // 320 workspace messages (triggers "Show earlier messages" + rich markdown/code/tables/suggestions/long words)
  for (let i = 0; i < 312; i++) {
    const id = `m-bulk-${String(i).padStart(4, "0")}`
    const from = i % 2 === 0 ? "you" : "god"
    const text = i % 25 === 0
      ? `Long token check #${i}: ${longUnbroken}`
      : i % 30 === 1
        ? `Code sample #${i}:\n${wideCode}`
        : i % 35 === 2
          ? `Summary table #${i}:\n${wideTable}`
          : from === "you"
            ? `Review step ${i}: confirm spacing, typography and contrast on phone screens.`
            : `Noted step ${i}. Checked layout boundaries and queued follow-up verification.`
    put("message", {
      id,
      project: "lantern",
      from,
      ...(from === "you" ? { by: "owner", note: "done" as const, became: { kind: "answer" as const } } : {}),
      text,
      at: min(4_000 - i * 10),
    } satisfies Message)
  }

  // Recent special messages in Lantern chat (open notes, suggestions, code, table, attachment, state lines)
  const specialMsgs: Message[] = [
    {
      id: "m-special-code",
      project: "lantern",
      from: "god",
      text: `Here is a wide code block and an unbroken word (${longUnbroken}):\n\n${wideCode}`,
      at: min(90),
    },
    {
      id: "m-special-table",
      project: "lantern",
      from: "god",
      text: `Recent measurements across regions:\n\n${wideTable}`,
      at: min(85),
    },
    {
      id: "m-special-suggest-open",
      project: "lantern",
      from: "god",
      text: "",
      at: min(70),
      suggest: {
        key: "sug-open-1",
        kind: "model",
        tier: "helper",
        model: "atelier/reed:low",
        was: "atelier/spark:medium",
        why: "Helper checks ran twice as fast with Reed and caught the same issues over the last ten quests.",
        state: "open",
      },
    },
    {
      id: "m-special-suggest-done",
      project: "lantern",
      from: "god",
      text: "",
      at: min(65),
      suggest: {
        key: "sug-done-1",
        kind: "wish",
        text: "Warn early when a workspace route is missing from the route table.",
        why: "Two recent changes added views that were skipped by manual checks.",
        state: "done",
        result: "Posted as quest 18.",
      },
    },
    {
      id: "m-special-suggest-no",
      project: "lantern",
      from: "god",
      text: "",
      at: min(60),
      suggest: {
        key: "sug-no-1",
        kind: "servers",
        rule: "only",
        servers: ["north"],
        wasRule: "any",
        wasServers: [],
        why: "North finished builds faster than south this week.",
        state: "no",
        result: "Declined by owner.",
      },
    },
    {
      id: "m-special-open-note",
      project: "lantern",
      from: "you",
      by: "owner",
      text: `Check that long filenames and unbroken links like https://example.invalid/${longUnbroken} wrap cleanly on 360px.`,
      at: min(15),
      note: "open",
    },
    {
      id: "m-special-file",
      project: "lantern",
      from: "you",
      by: "owner",
      text: "Attached the mobile audit log.",
      media: ["media-log-1"],
      at: min(12),
      note: "done",
      became: { kind: "answer" },
    },
    {
      id: `asking-${byKey.asking!.id}`,
      project: "lantern",
      from: "god",
      quest: byKey.asking!.id,
      text: "Plan ready for your review.",
      at: min(10),
    },
    {
      id: "m-cinder-1",
      project: "cinder",
      from: "you",
      by: "owner",
      text: "Unique Cinder search keyword: moonstone-beacon.",
      at: min(30),
      note: "done",
      became: { kind: "answer" },
    },
  ]
  for (const m of specialMsgs) put("message", m)

  put("media", {
    id: "media-log-1",
    name: `mobile-verification-report-${longUnbroken.slice(0, 32)}.txt`,
    type: "text/plain",
    size: 48_120,
    by: "owner",
    project: "lantern",
    at: min(12),
  })

  // 310 messages of the shared chat so that a member and the owner both see much + "Show earlier messages"
  for (let i = 0; i < 310; i++) {
    const id = `m-shared-${String(i).padStart(4, "0")}`
    const isGod = i % 5 === 0
    const by = isGod ? undefined : i % 3 === 0 ? "guest-maren" : i % 3 === 1 ? "guest-tomas" : "owner"
    const text = i === 308
      ? `Testing wide code in a shared chat:\n${wideCode}`
      : i === 309
        ? `Unbroken token in the chat: ${longUnbroken}`
        : `Shared note ${i}: checking how multi-person replies wrap on narrow screens.`
    put("message", {
      id,
      project: "design",
      from: isGod ? "god" : "you",
      ...(by ? { by } : {}),
      ...(i === 307 ? { note: "open" as const } : {}),
      text,
      at: min(3_500 - i * 10),
    } satisfies Message)
  }

  // Notes (110 entries: 80 on working_tasks, 25 without a quest, 5 with a deleted quest; asking stays without notes)
  for (let i = 0; i < 110; i++) {
    const kind = i % 4 === 0 ? "leader" : i % 4 === 1 ? "you" : i % 4 === 2 ? "god" : "ichor"
    const text = i === 78 || i === 108
      ? `Long token in note: ${longUnbroken}\n\n${wideCode}`
      : `Note ${i}: keeping phone layouts crisp across 360px and 390px widths.`
    const quest = i < 80 ? byKey.working_tasks!.id : i >= 105 ? "q-missing-old" : undefined
    put("tavern", {
      id: `tv-${String(i).padStart(3, "0")}`,
      project: "lantern",
      ...(quest ? { quest } : {}),
      from: kind === "leader" ? "lead-sable" : kind === "you" ? "owner" : kind,
      kind,
      text,
      at: min(1_800 - i * 12),
    } satisfies Tavern)
  }

  // Servers (own + rented) and rent settings
  const servers: Server[] = [
    { id: "north", ssh: null, on: true, load: { at: now, online: true, cores: 16, load1: 3.4, freeGb: 42, totalGb: 64, diskGb: 180, turns: 2 } },
    { id: "south", ssh: "builder@south.example.invalid", on: true, load: { at: now, online: true, cores: 8, load1: 7.4, freeGb: 2, totalGb: 32, diskGb: 8, turns: 4 } },
    { id: "east-paused", ssh: "builder@east.example.invalid", on: false, load: { at: min(15), online: true, cores: 8, load1: 0.4, freeGb: 24, totalGb: 32, diskGb: 95 } },
    { id: "west-away", ssh: "builder@west.example.invalid", on: true, load: { at: min(30), online: false, cores: 4, load1: 0, freeGb: 0, totalGb: 16, error: `Could not reach west-away over SSH (${longUnbroken.slice(0, 32)}).` } },
    { id: "rent-a1", ssh: "ichor@rent-a1", on: true, load: { at: now, online: true, cores: 8, load1: 2.1, freeGb: 12, totalGb: 16, diskGb: 60, turns: 1 }, rented: { instance: "inst-a1", state: "awake", made: min(90) } },
    { id: "rent-a2", ssh: "ichor@rent-a2", on: true, rented: { instance: "inst-a2", state: "asleep", made: min(600), idle_since: min(140) } },
  ]
  for (const s of servers) put("server", s)
  seedServerWork(put, now)

  const muchHomeRepo = seedFolderRepo(ichorHome, {
    "god/INSTRUCTIONS.md": `# How to answer\n\nKeep answers plain, visual, and readable on 360px and 390px phone screens.\n\nToken check: ${longUnbroken}\n`,
    "god/lantern/INSTRUCTIONS.md": "# Lantern instructions\n\nPrefer quest cards, compact tables, and short sentences.\n",
    "skills/mobile-checks/SKILL.md": "---\nname: mobile-checks\ndescription: Verify 360px and 390px touch targets, contrast, and zero horizontal overflow\n---\n\n# Steps\n\n1. Check both dark and light themes.\n2. Verify every button and summary is at least 44px tall.\n",
    "plans/lantern/1-phone-test.md": "# Plan for Quest 1\n\nAdd automated phone checks across every routed page.\n",
  })

  const settings: Settings = {
    id: "main",
    home: muchHomeRepo,
    rent: { ...rentDefaults, on: true, most: 4, day_usd: 25, month_usd: 200 },
    rent_state: { at: now, balance_usd: 142.5, day_usd: 6.4, month_usd: 84.2 },
  }
  put("settings", settings)

  // Habits (on & off, long text, skipped)
  const habits: Habit[] = [
    { id: "h-1", project: "lantern", text: "Check mobile contrast and touch targets after every UI release.", by: "owner", on: true, tz: "UTC", when: { days: [1, 3, 5], at: "09:00" }, at: min(5_000), last: min(1_200), next: now + 3_600_000 },
    { id: "h-2", project: "lantern", text: `Audit unbroken identifiers and long titles (${longUnbroken.slice(0, 40)}) on small screens.`, by: "owner", on: false, tz: "America/Sao_Paulo", when: { days: [0, 6], at: "11:30" }, at: min(4_000), skipped: "Skipped while workspace was busy." },
    { id: "h-3", project: "lantern", text: "Review slow tests every two hours during workdays.", by: "owner", on: true, tz: "UTC", when: { days: [1, 2, 3, 4, 5], every: 120, from: "09:00", to: "18:00" }, at: min(3_000), next: now + 7_200_000 },
  ]
  for (const h of habits) put("habit", h)

  // Care & thread cleanup routines (done with undo, failed, undone)
  const routines: Routine[] = [
    { id: "rt-1", project: "lantern", kind: "tidy", state: "done", at: min(900), ended: min(894), changes: ["Merged two duplicate phone-layout memories.", "Archived stale draft note."], undo: [{ kind: "project", doc: lanternProject }] },
    { id: "rt-2", project: "lantern", kind: "improve", state: "failed", at: min(1_500), ended: min(1_495), why: "Temporary timeout waiting for model response." },
    { id: "rt-3", project: "lantern", kind: "tidy", state: "undone", at: min(2_400), ended: min(2_392), changes: ["Shortened Sable's first skill description."] },
    {
      id: "rt-4",
      project: "",
      kind: "threads",
      state: "done",
      at: min(240),
      ended: min(239),
      changes: ["Settled 3 finished quest threads and removed 2 safe folders."],
      threads: [{ server: "north", thread: "th-done-1", title: "Quest 4: finished" }],
    },
  ]
  for (const r of routines) put("routine", r)

  const muchTodos: Todo[] = [
    {
      id: "td-much-1",
      project: "lantern",
      text: "Send the release notes once the delivered quest is live",
      by: "god",
      from: "m-001",
      state: "open",
      when: { after: byKey.delivered!.id },
      order: 1,
      at: min(90),
      changed: min(90),
      due: { at: min(15), why: "live", quest: byKey.delivered!.id },
    },
    {
      id: "td-much-2",
      project: "lantern",
      text: `Audit long unbroken token in to-do row: ${longUnbroken}`,
      by: "you",
      state: "open",
      when: { at: now + 24 * 3_600_000 },
      order: 2,
      at: min(60),
      changed: min(60),
    },
    {
      id: "td-much-3",
      project: "lantern",
      text: "Check follow-up tasks tied to working quest",
      by: "god",
      from: "m-002",
      state: "open",
      when: { with: byKey.working_tasks!.id },
      order: 3,
      at: min(40),
      changed: min(40),
    },
    {
      id: "td-much-4",
      project: "lantern",
      text: "Confirm dark contrast after layout pass",
      by: "god",
      state: "done",
      order: 4,
      at: min(800),
      changed: min(120),
      ended: min(120),
      closed: `Quest ${byKey.delivered!.n} is live`,
    },
    {
      id: "td-much-5",
      project: "lantern",
      text: "Old draft reminder no longer needed",
      by: "you",
      state: "dropped",
      order: 5,
      at: min(1_200),
      changed: min(240),
      ended: min(240),
      closed: "Dropped by the owner",
    },
  ]
  for (const td of muchTodos) put("todo", td)

  put("message", {
    id: "m-todo-line-1",
    project: "lantern",
    from: "god",
    text: "Added to-do: Send the release notes once the delivered quest is live",
    todos: [
      { what: "added", text: "Send the release notes once the delivered quest is live" },
      { what: "done", text: "Confirm dark contrast after layout pass" },
    ],
    at: min(12),
  } satisfies Message)
  put("message", {
    id: "m-todo-wake-1",
    project: "lantern",
    from: "you",
    text: "To-do [much-1]: Send the release notes once the delivered quest is live\nWhy now: quest is live.",
    todo: { id: "td-much-1", why: "live" },
    note: "open",
    at: min(11),
  } satisfies Message)

  const schedules: Schedule[] = [
    {
      id: "memory",
      on: true,
      tz: "UTC",
      when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" },
      from: min(2_000),
      last: min(900),
      next: now + 6 * 3_600_000,
      said: "2 changes.",
      places: {
        lantern: { waits: { since: min(35), why: "Quest 12 is being built" } },
        cinder: { skipped: { at: min(1_440), why: "No own server had room before the next run." } },
      },
    },
    {
      id: "learn",
      on: true,
      tz: "UTC",
      when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:30" },
      from: min(2_000),
      last: min(1_500),
      next: now + 6.5 * 3_600_000,
      said: "Failed: Temporary timeout waiting for model response.",
    },
    {
      id: "threads",
      on: true,
      tz: "UTC",
      when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 },
      from: min(2_000),
      last: min(240),
      next: now + 2 * 3_600_000,
      said: "Settled 3 finished quest threads and removed 2 safe folders.",
      own: {
        north: { at: min(240), quiet: 41, days: 7 },
        "west-away": { at: min(240), quiet: 0, days: 7, why: "Could not reach west-away over SSH." },
      },
    },
  ]
  for (const sc of schedules) put("schedule", sc)

  db.close()

  return {
    kind,
    ownerEmail,
    ownerToken,
    guestToken,
    memberToken,
    noGodToken,
    hasFolder: true,
    placeholders: {
      workspace: lanternProject.id,
      quest: byKey.working_tasks!.id,
      thread: "th-much-w-4",
      turn: String(muchGodStarted),
      entry,
      file: "god/INSTRUCTIONS.md",
    },
    goLiveQuests: [
      { id: goLive.byKey.harmless.id, key: "harmless" },
      { id: goLive.byKey.payments.id, key: "payments" },
      { id: goLive.byKey.data.id, key: "data" },
      { id: goLive.byKey.unsure.id, key: "unsure" },
      { id: goLive.byKey.reading.id, key: "reading" },
      { id: goLive.byKey.longWords.id, key: "long" },
    ],
  }
}
