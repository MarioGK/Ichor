/**
 * Static SSR and route checks for the God's folder page (src/web/folder.tsx and src/web/ui.tsx):
 * - Route parsing with both encoded (#folder/god%2FINSTRUCTIONS.md) and plain (#folder/god/INSTRUCTIONS.md) paths
 * - List grouping order (Instructions: all Gods then workspaces by name, Skills with front matter, Plans by workspace newest first and folded when many)
 * - Filter by name when there are many files
 * - File reading: Markdown rendering, skill front matter shown as name and description (never raw --- lines), 1,500-char instruction budget
 * - History: date, who, why, added/removed line diff, "File then" view, Take back confirmation, server error display
 * - Offline line with waiting count, turned-off state, loading state, and plain non-Git visible wording
 */
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { FIRST_INSTRUCTIONS, type CommitEntry, type HomeFile, type HomeStatus, type ReadResult } from "../../src/home.ts"
import type { Project } from "../../src/types.ts"
import {
  diffLines,
  FileHistoryView,
  FileReadView,
  FolderListView,
  FolderStatusBanner,
  formatSkillDoc,
  INSTRUCTIONS_LIMIT,
  parseSkillDoc,
} from "../../src/web/folder.tsx"
import { folderHref, parseRoute } from "../../src/web/ui.tsx"
import { findChromium } from "../logo-shots.ts"
import { started } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function checkNoGitJargon(html: string, label: string) {
  const text = html.replace(/<[^>]+>/g, " ")
  const forbidden = text.match(/\b(commits?|push(?:ed|ing)?|branch(?:es)?|repositor(?:y|ies)|hash(?:es)?|sha|reverts?|merg(?:e|ed|ing))\b/gi)
  need(!forbidden, `${label}: found Git jargon in visible text: ${forbidden?.join(", ")}`)
}

const models = { god: "c/o", leader: "c/o", party: "c/s", judge: "c/o", helper: "c/h" }
const projects: Project[] = [
  { id: "p-z", name: "Zebra App", folder: "zebra-app", url: "https://example.invalid/z.git", branch: "main", rule: "any", servers: [], push: "ask", models },
  { id: "p-a", name: "Alpha Tool", folder: "alpha-tool", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "ask", models },
]

const T = Date.parse("2026-06-15T14:30:00Z")

// 1. Route parsing: #folder, encoded paths, plain paths, malformed percent escapes.
{
  const root = parseRoute("#folder")
  need(root.at === "folder" && root.id === "", `Expected folder root route, got ${JSON.stringify(root)}`)

  const paths = [
    "god/INSTRUCTIONS.md",
    "god/alpha-tool/INSTRUCTIONS.md",
    "skills/deploy-checks/SKILL.md",
    "plans/zebra-app/12-visual-god.md",
  ]
  for (const p of paths) {
    const href = folderHref(p)
    need(href.startsWith("#folder/") && !href.slice("#folder/".length).includes("/"), `folderHref must encode slashes: ${href}`)
    const fromEncoded = parseRoute(href)
    need(fromEncoded.at === "folder" && fromEncoded.id === p, `Encoded route failed for ${p}: ${JSON.stringify(fromEncoded)}`)
    const fromPlain = parseRoute(`#folder/${p}`)
    need(fromPlain.at === "folder" && fromPlain.id === p, `Plain route failed for ${p}: ${JSON.stringify(fromPlain)}`)
  }

  const badPct = parseRoute("#folder/skills%ZZbroken")
  need(badPct.at === "folder" && badPct.id === "skills%ZZbroken", `Malformed percent route should not throw: ${JSON.stringify(badPct)}`)
}

// 2. Skill front matter builder & parser round-trip.
{
  const doc = formatSkillDoc("Deploy Checks", "Use when: verifying a release \"before\" going live", "# Steps\n\n1. Run smoke.\n")
  const parsed = parseSkillDoc(doc)
  need(parsed && parsed.name === "deploy-checks", `Unexpected parsed skill name: ${JSON.stringify(parsed)}`)
  need(parsed.description === 'Use when: verifying a release "before" going live', `Unexpected parsed skill desc: ${parsed.description}`)
  need(parsed.body.includes("# Steps") && parsed.body.includes("1. Run smoke."), `Unexpected skill body: ${parsed.body}`)
}

// 3. List rendering: 3 groups in exact order, workspace sorting, newest-first folded plans, search field, metadata.
{
  const files: HomeFile[] = [
    { path: "god/zebra-app/INSTRUCTIONS.md", size: 120, kind: "instructions", at: T - 3600_000, who: "the owner", why: "Keep Zebra visual" },
    { path: "god/INSTRUCTIONS.md", size: 420, kind: "instructions", at: T - 7200_000, who: "Ichor", why: "Create first instructions: be visual" },
    { path: "god/alpha-tool/INSTRUCTIONS.md", size: 95, kind: "instructions", at: T - 1800_000, who: "the God of Alpha Tool", why: "Prefer small tables" },
    { path: "skills/visual-cards/SKILL.md", size: 310, kind: "skill", name: "visual-cards", description: "Show quest cards and charts clearly", at: T - 900_000, who: "the owner", why: "Add skill visual-cards" },
    { path: "plans/alpha-tool/1-first-setup.md", size: 900, kind: "plan", at: T - 500_000, who: "Ichor", why: "Record plan for quest 1" },
    { path: "plans/alpha-tool/2-second-step.md", size: 900, kind: "plan", at: T - 400_000, who: "Ichor", why: "Record plan for quest 2" },
    { path: "plans/alpha-tool/3-third-step.md", size: 900, kind: "plan", at: T - 300_000, who: "Ichor", why: "Record plan for quest 3" },
    { path: "plans/alpha-tool/4-fourth-step.md", size: 900, kind: "plan", at: T - 200_000, who: "Ichor", why: "Record plan for quest 4" },
    { path: "plans/alpha-tool/5-fifth-step.md", size: 900, kind: "plan", at: T - 100_000, who: "Ichor", why: "Record plan for quest 5" },
    { path: "plans/alpha-tool/6-newest-plan.md", size: 900, kind: "plan", at: T, who: "Ichor", why: "Record plan for quest 6" },
  ]
  const okStatus: HomeStatus = { state: "ok", pending: 0, failed: [] }
  const html = renderToStaticMarkup(createElement(FolderListView, {
    status: okStatus,
    files,
    projects,
    onNewSkill: () => {},
    onNewWorkspaceInstructions: () => {},
  }))

  // Three groups in order: Instructions -> Skills -> Plans
  const iInst = html.indexOf(">Instructions<")
  const iSkills = html.indexOf(">Skills<")
  const iPlans = html.indexOf(">Plans<")
  need(iInst > 0 && iSkills > iInst && iPlans > iSkills, "Groups must appear in order: Instructions, Skills, Plans.")

  // Instructions order: For all Gods -> Alpha Tool -> Zebra App
  const iAll = html.indexOf("For all Gods")
  const iAlpha = html.indexOf("Alpha Tool")
  const iZebra = html.indexOf("Zebra App")
  need(iAll > iInst && iAlpha > iAll && iZebra > iAlpha, "Instructions must order For all Gods first, then workspaces by name.")

  // Skill shows name and description from front matter, plus who & why
  need(html.includes("visual-cards") && html.includes("Show quest cards and charts clearly"), "Skill row missing name or description.")
  need(html.includes("Add skill visual-cards") && html.includes("the owner"), "Row missing who or why metadata.")

  // Plans are newest first and folded in <details> when there are many
  need(html.includes('<details class="folder-fold">'), "Many plans must be folded in <details>.")
  need(html.includes("6 plans"), "Folded plan group missing count.")
  const iPlan6 = html.indexOf("Quest 6: Newest plan")
  const iPlan1 = html.indexOf("Quest 1: First setup")
  need(iPlan6 > 0 && iPlan1 > iPlan6, "Plans must be sorted newest first.")

  // Links use encoded paths so slashes survive the route reader
  need(html.includes('href="#folder/god%2FINSTRUCTIONS.md"'), "File links must encode slashes.")

  // Search filter field appears when there are many files
  need(html.includes('type="search"') && html.includes("Filter by name"), "Search input missing when there are many files.")

  checkNoGitJargon(html, "folder list")

  // Filtering by name narrows the list
  const filteredHtml = renderToStaticMarkup(createElement(FolderListView, {
    status: okStatus,
    files,
    projects,
    filter: "visual-cards",
  }))
  need(filteredHtml.includes("visual-cards") && !filteredHtml.includes("Zebra App"), "Name filter did not filter list rows.")
}

// 4. File reading: skill hides raw YAML front matter and shows Name + Description; instructions show 1,500-char budget.
{
  const skillText = "---\nname: visual-cards\ndescription: Prefer cards and small charts\n---\n\n# Visual cards\n\nUse `[quest 12]` on its own line.\n"
  const skillFile: ReadResult = { path: "skills/visual-cards/SKILL.md", text: skillText, version: "abcdef123456" }
  const skillHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: skillFile.path,
    file: skillFile,
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(skillHtml.includes("<dt>Name</dt><dd>visual-cards</dd>"), "Skill reader must show Name from front matter.")
  need(skillHtml.includes("<dt>Description</dt><dd>Prefer cards and small charts</dd>"), "Skill reader must show Description from front matter.")
  need(!skillHtml.includes("---"), "Skill reader must not show raw YAML front matter delimiters.")
  need(skillHtml.includes("Visual cards") && skillHtml.includes("<code>[quest 12]</code>"), "Skill reader must render Markdown body.")
  checkNoGitJargon(skillHtml, "skill read view")

  const instText = "# How to answer\n\nBe visual.\n"
  const instFile: ReadResult = { path: "god/INSTRUCTIONS.md", text: instText, version: "abcdef123456" }
  const instHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: instFile.path,
    file: instFile,
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(instHtml.includes(`${instText.length} of ${INSTRUCTIONS_LIMIT.toLocaleString("en-US")} characters read in one turn`), "Instructions view missing 1,500-char usage budget.")
  need(instHtml.includes('role="meter"') && instHtml.includes('aria-valuemax="1500"'), "Instructions budget missing accessible meter.")
  checkNoGitJargon(instHtml, "instructions read view")

  // FIRST_INSTRUCTIONS (and older god/INSTRUCTIONS.md with literal ```chart) render the last bullet cleanly without flipped code tags.
  const firstInstHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: "god/INSTRUCTIONS.md",
    file: { path: "god/INSTRUCTIONS.md", text: FIRST_INSTRUCTIONS, version: "abcdef123456" },
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(firstInstHtml.includes("<code>chart</code>") && firstInstHtml.includes("<code>bar Title</code>")
    && firstInstHtml.includes("<code>line Title</code>") && firstInstHtml.includes("<code>label: number</code>"),
    `FIRST_INSTRUCTIONS chart bullet did not render inline code spans cleanly:\n${firstInstHtml}`)
  need(!firstInstHtml.includes("<code> or </code>") && !firstInstHtml.includes("<code>, followed by </code>"),
    `FIRST_INSTRUCTIONS flipped code tags:\n${firstInstHtml}`)

  const legacyInst = FIRST_INSTRUCTIONS.replace("A fenced `chart` block", "A fenced ```chart block")
  const legacyInstHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: "god/INSTRUCTIONS.md",
    file: { path: "god/INSTRUCTIONS.md", text: legacyInst, version: "abcdef123456" },
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(legacyInstHtml.includes("<code>bar Title</code>") && legacyInstHtml.includes("<code>line Title</code>") && legacyInstHtml.includes("<code>label: number</code>"),
    `Legacy triple-backtick chart bullet did not render inline code spans cleanly:\n${legacyInstHtml}`)
  need(!legacyInstHtml.includes("<code> or </code>") && !legacyInstHtml.includes("<code>, followed by </code>"),
    `Legacy triple-backtick chart bullet flipped code tags:\n${legacyInstHtml}`)
}

// 5. History view: date, who, why, added/removed diff, "File then" tab, Take back button, and server error display.
{
  const entries: CommitEntry[] = [
    { commit: "3333333333333333333333333333333333333333", why: "Take back 2222222: Add chart rule", who: "the owner", at: T + 60_000 },
    { commit: "2222222222222222222222222222222222222222", why: "Add chart rule", who: "the owner", at: T },
    { commit: "1111111111111111111111111111111111111111", why: "Create first instructions", who: "Ichor", at: T - 3600_000 },
  ]
  const selectedRead: ReadResult = {
    path: "god/INSTRUCTIONS.md",
    text: "# How to answer\n\nBe visual.\nPrefer charts.\n",
    prevText: "# How to answer\n\nBe brief.\n",
    version: entries[1]!.commit,
  }
  const d = diffLines(selectedRead.prevText!, selectedRead.text)
  need(d.added === 2 && d.removed === 1, `Expected 2 added and 1 removed, got ${JSON.stringify(d)}`)

  const histChangesHtml = renderToStaticMarkup(createElement(FileHistoryView, {
    path: "god/INSTRUCTIONS.md",
    entries,
    selectedCommit: entries[1]!.commit,
    selectedRead,
    onSelect: () => {},
    onTakeBack: () => {},
    takeBackError: "Later changes are in the way, so this save could not be taken back. Nothing was changed.",
  }))
  need(histChangesHtml.includes("Take back: Add chart rule"), "Take-back entry should strip internal short hash.")
  need(histChangesHtml.includes("Add chart rule") && histChangesHtml.includes("the owner"), "History missing why or who.")
  need(histChangesHtml.includes("2 lines added, 1 line removed"), "History diff missing added/removed summary.")
  need(histChangesHtml.includes("Added: ") && histChangesHtml.includes("Prefer charts."), "History diff missing added line.")
  need(histChangesHtml.includes("Removed: ") && histChangesHtml.includes("Be brief."), "History diff missing removed line.")
  need(histChangesHtml.includes("Take back"), "History detail missing Take back button.")
  need(histChangesHtml.includes("Later changes are in the way, so this save could not be taken back. Nothing was changed."), "History missing server take-back error.")
  need(!histChangesHtml.includes("2222222"), "History visible HTML must not display raw hashes.")
  checkNoGitJargon(histChangesHtml, "history diff view")

  const histThenHtml = renderToStaticMarkup(createElement(FileHistoryView, {
    path: "god/INSTRUCTIONS.md",
    entries,
    selectedCommit: entries[0]!.commit,
    selectedRead,
    initialTab: "then",
    onSelect: () => {},
    onTakeBack: () => {},
  }))
  need(histThenHtml.includes("Prefer charts.") && histThenHtml.includes("folder-then-card"), "History 'File then' view did not render file contents.")
  checkNoGitJargon(histThenHtml, "history file-then view")
}

// 6. State banners: offline line with waiting count, off state, loading state.
{
  const offlineStatus: HomeStatus = { state: "offline", pending: 2, failed: [], offline: "Connection refused" }
  const offlineHtml = renderToStaticMarkup(createElement(FolderStatusBanner, { status: offlineStatus, onRetry: () => {} }))
  need(offlineHtml.includes("Saved here. It goes to GitHub as soon as it answers."), "Offline banner missing required calm sentence.")
  need(offlineHtml.includes("2 changes waiting."), "Offline banner missing number of waiting changes.")
  checkNoGitJargon(offlineHtml, "offline banner")

  const offHtml = renderToStaticMarkup(createElement(FolderListView, {
    status: { state: "off", pending: 0, failed: [] },
    files: [],
    projects,
  }))
  need(offHtml.includes("turned off") && offHtml.includes('href="#settings"'), "Off state must explain folder is off and link to Settings.")
  checkNoGitJargon(offHtml, "off state")

  const loadingHtml = renderToStaticMarkup(createElement(FolderStatusBanner, { loading: true }))
  need(loadingHtml.includes("Loading the folder"), "Loading banner missing calm loading message.")
  checkNoGitJargon(loadingHtml, "loading banner")
}

// 7. Live headless Chromium check with a bare repository whose pre-receive hook sleeps a few seconds:
// - Ordinary save by the owner must NEVER show a conflict banner while the slow push is under way.
// - A real change by another writer must STILL report a conflict (both via strict save and via live update while editing).
async function verifySlowSaveAndConflictInBrowser() {
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("Chromium not installed; skipping live slow-push folder editor test.")
    return
  }

  const repoRoot = resolve(import.meta.dir, "../..")
  const tmp = mkdtempSync("/tmp/ichor-folder-browser-")
  const homeDir = join(tmp, "ichor")
  const bareDir = join(tmp, "home.git")
  const seedDir = join(tmp, "seed")
  const slowFlag = join(bareDir, "slow")
  mkdirSync(homeDir, { recursive: true })
  writeFileSync(join(tmp, ".gitconfig"), "[user]\n\tname = Folder Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")

  const gitEnv = { PATH: process.env.PATH!, HOME: tmp }
  const gitRun = (args: string[], cwd?: string) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr || r.stdout).trim()}`)
    return new TextDecoder().decode(r.stdout)
  }

  const freePort = () => new Promise<number>((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const p = typeof a === "object" && a ? a.port : 0
      s.close(() => ok(p))
    })
  })

  // Seed bare repository with god/INSTRUCTIONS.md and a pre-receive hook that sleeps 2.5s when `slow` flag exists.
  gitRun(["init", "-q", "--bare", "-b", "main", bareDir])
  gitRun(["clone", "-q", bareDir, seedDir])
  mkdirSync(join(seedDir, "god"), { recursive: true })
  writeFileSync(join(seedDir, "god/INSTRUCTIONS.md"), "# How to answer\n\nBe visual.\n")
  gitRun(["add", "-A"], seedDir)
  gitRun(["commit", "-q", "-m", "Initial instructions"], seedDir)
  gitRun(["push", "-q", "-u", "origin", "main"], seedDir)
  rmSync(seedDir, { recursive: true, force: true })

  const hookPath = join(bareDir, "hooks/pre-receive")
  writeFileSync(hookPath, `#!/usr/bin/env bash
cat >/dev/null
if [ -f "${slowFlag}" ]; then
  sleep 2.5
fi
`)
  chmodSync(hookPath, 0o755)

  // Seed isolated ichor.db with an own local server, Settings.home -> bareDir, and one workspace.
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id))")
  const putDoc = (kind: string, doc: { id: string } & Record<string, unknown>) =>
    db.run("INSERT OR REPLACE INTO docs (kind, id, json) VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])
  putDoc("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
  })
  putDoc("settings", { id: "main", rent: { ...rentDefaults }, home: bareDir })
  putDoc("project", {
    id: "p-folder-test",
    name: "Lantern",
    folder: "lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })
  putDoc("quest", {
    id: "q-folder-ref",
    n: 1,
    project: "p-folder-test",
    title: "Add health check endpoint",
    goal: "Expose /healthz",
    state: "delivered",
    round: 1,
    at: Date.now() - 60_000,
    closed: true,
    cleaned: true,
  })
  putDoc("message", {
    id: "m-folder-saved-ref",
    project: "p-folder-test",
    from: "god",
    text: "Delivered the health check.\n\n[quest 1]\n\n[quest 1]",
    saved: [{ path: "god/INSTRUCTIONS.md", id: "save-ref-1", pushed: true }],
    at: Date.now() - 30_000,
  })
  db.close()

  const appPort = await freePort()
  const cdpPort = await freePort()
  const baseUrl = `http://127.0.0.1:${appPort}`

  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(appPort),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@test.invalid",
      ICHOR_EMPTY: "1",
    },
  })

  let chrome: ReturnType<typeof Bun.spawn> | undefined
  let ws: WebSocket | undefined
  try {
    await started(`${baseUrl}/health`, app.exited)
    const key = readFileSync(join(homeDir, "key"), "utf8").trim()
    const profileDir = join(tmp, "chrome-profile")
    mkdirSync(profileDir, { recursive: true })
    chrome = Bun.spawn([
      chromeBin,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "about:blank",
    ], { stdout: "pipe", stderr: "pipe" })

    let wsUrl = ""
    for (let i = 0; i < 120; i++) {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json() as { type: string; webSocketDebuggerUrl?: string }[]
        const target = pages.find(p => p.type === "page" && p.webSocketDebuggerUrl)
        if (target?.webSocketDebuggerUrl) { wsUrl = target.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(50)
    }
    need(wsUrl, "Chromium CDP target did not appear.")

    ws = new WebSocket(wsUrl)
    let nextId = 1
    const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!
        pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
    await new Promise<void>((ok, fail) => {
      ws!.onopen = () => ok()
      ws!.onerror = () => fail(new Error("CDP WebSocket error"))
    })
    const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((ok, fail) => {
      const id = nextId++
      pending.set(id, { ok, fail })
      ws!.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async <T = any>(expression: string): Promise<T> => {
      const res = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(`Page eval failed: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
      return res.result?.value as T
    }
    const waitPage = async <T>(what: string, expr: string, ms = 15_000): Promise<NonNullable<T>> => {
      for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) {
        const v = await evaluate<T>(expr)
        if (v) return v as NonNullable<T>
      }
      throw new Error(`Timed out waiting for: ${what}`)
    }

    await cdp("Page.enable")
    await cdp("Runtime.enable")
    await cdp("Page.navigate", { url: `${baseUrl}/open/${encodeURIComponent(key)}` })
    await waitPage("signed-in app shell", `Boolean(document.querySelector(".rail, .bar-top"))`)

    await evaluate(`location.hash = "#folder/god%2FINSTRUCTIONS.md"`)
    await waitPage("folder file loaded", `document.body.innerText.includes("Be visual.")`)

    // 7a. Owner edits and saves while bare repo pre-receive hook sleeps 2.5s -> NO conflict banner at any moment!
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Edit")
      if (!btn) throw new Error("Edit button missing")
      btn.click()
    })()`)
    await waitPage("editor textarea", `Boolean(document.querySelector("textarea.folder-textarea"))`)

    const firstEditText = "# How to answer\n\nBe visual.\nPrefer short tables.\n"
    await evaluate(`((val) => {
      const ta = document.querySelector("textarea.folder-textarea")
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
      setter.call(ta, val)
      ta.dispatchEvent(new Event("input", { bubbles: true }))
    })(${JSON.stringify(firstEditText)})`)

    // Install a MutationObserver + 30ms sampler to catch even a single-frame false conflict flash.
    await evaluate(`(() => {
      window.__conflictSeen = []
      const check = () => {
        const el = document.querySelector(".folder-conflict")
        if (el || document.body.innerText.includes("Somebody else changed this file")) {
          window.__conflictSeen.push({ at: Date.now(), text: el ? el.textContent : "body" })
        }
      }
      window.__conflictObs = new MutationObserver(check)
      window.__conflictObs.observe(document.body, { childList: true, subtree: true, characterData: true })
      window.__conflictTimer = setInterval(check, 30)
    })()`)

    writeFileSync(slowFlag, "1")
    const saveStarted = Date.now()
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll("button[type=submit]")].find(b => b.textContent?.trim() === "Save")
      if (!btn) throw new Error("Save button missing")
      btn.click()
    })()`)

    await waitPage("Saving indicator during slow push", `[...document.querySelectorAll("button[type=submit]")].some(b => b.textContent?.includes("Saving"))`)
    await waitPage("Slow save finishes and returns to read view", `!document.querySelector("textarea.folder-textarea") && document.body.innerText.includes("Prefer short tables.")`, 20_000)
    const elapsed = Date.now() - saveStarted
    need(elapsed >= 2_000, `Expected slow pre-receive hook (>= 2000ms), finished in ${elapsed}ms.`)

    const seenDuringOwnSave = await evaluate<{ at: number; text: string }[]>(`(() => {
      window.__conflictObs?.disconnect()
      clearInterval(window.__conflictTimer)
      return window.__conflictSeen || []
    })()`)
    need(seenDuringOwnSave.length === 0,
      `False conflict banner appeared during owner's slow save: ${JSON.stringify(seenDuringOwnSave)}`)
    need(gitRun(["--git-dir", bareDir, "show", "main:god/INSTRUCTIONS.md"]) === firstEditText,
      "Owner's slow save did not reach the bare repository.")

    // 7b. Real change by another writer while editing -> strict save MUST report a conflict!
    rmSync(slowFlag, { force: true })
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Edit")
      if (!btn) throw new Error("Second Edit button missing")
      btn.click()
    })()`)
    await waitPage("second editor textarea", `Boolean(document.querySelector("textarea.folder-textarea"))`)

    const ownerDraft = "# How to answer\n\nOwner's concurrent draft.\n"
    await evaluate(`((val) => {
      const ta = document.querySelector("textarea.folder-textarea")
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
      setter.call(ta, val)
      ta.dispatchEvent(new Event("input", { bubbles: true }))
    })(${JSON.stringify(ownerDraft)})`)

    // Another writer commits and pushes a real change to the bare repo while the owner is editing.
    const extDir = join(tmp, "ext-writer")
    const otherText = "# How to answer\n\nChanged by another writer.\n"
    gitRun(["clone", "-q", bareDir, extDir])
    writeFileSync(join(extDir, "god/INSTRUCTIONS.md"), otherText)
    gitRun(["commit", "-qam", "External writer change"], extDir)
    gitRun(["push", "-q", "origin", "main"], extDir)
    rmSync(extDir, { recursive: true, force: true })

    // Owner clicks Save -> strict save detects the external change and shows the conflict banner.
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll("button[type=submit]")].find(b => b.textContent?.trim() === "Save")
      if (!btn) throw new Error("Second Save button missing")
      btn.click()
    })()`)
    await waitPage("real conflict banner on strict save", `Boolean(document.querySelector(".folder-conflict")) && document.body.innerText.includes("Somebody else changed this file while you were editing it")`)

    // Owner's draft is preserved and "Look at the newer version" shows the other writer's text.
    const preserved = await evaluate<string>(`document.querySelector("textarea.folder-textarea")?.value ?? ""`)
    need(preserved === ownerDraft, `Owner draft was overwritten on conflict: ${JSON.stringify(preserved)}`)
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll(".folder-conflict button")].find(b => b.textContent?.includes("Look at the newer version"))
      if (!btn) throw new Error("Look at the newer version button missing")
      btn.click()
    })()`)
    await waitPage("newer version preview shows external text", `document.querySelector(".folder-conflict-preview")?.textContent?.includes("Changed by another writer.")`)

    // 7c. Live conflict notification while editing (without clicking Save) still reports a real external change!
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll(".folder-conflict button")].find(b => b.textContent?.includes("Use newer version"))
      if (!btn) throw new Error("Use newer version button missing")
      btn.click()
    })()`)
    await waitPage("conflict cleared after accepting newer version", `!document.querySelector(".folder-conflict")`)

    const liveDraft = "# How to answer\n\nOwner editing before live update.\n"
    await evaluate(`((val) => {
      const ta = document.querySelector("textarea.folder-textarea")
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
      setter.call(ta, val)
      ta.dispatchEvent(new Event("input", { bubbles: true }))
    })(${JSON.stringify(liveDraft)})`)

    const extLiveDir = join(tmp, "ext-live-writer")
    const liveOtherText = "# How to answer\n\nChanged live by another writer.\n"
    gitRun(["clone", "-q", bareDir, extLiveDir])
    writeFileSync(join(extLiveDir, "god/INSTRUCTIONS.md"), liveOtherText)
    gitRun(["commit", "-qam", "Second external writer change"], extLiveDir)
    gitRun(["push", "-q", "origin", "main"], extLiveDir)
    rmSync(extLiveDir, { recursive: true, force: true })

    // Trigger a live folder refresh through a separate owner WebSocket so the open editor receives the home status update.
    const openRes = await fetch(`${baseUrl}/open/${encodeURIComponent(key)}`, { redirect: "manual" })
    const cookie = openRes.headers.getSetCookie().find(c => c.startsWith("ichor="))?.split(";")[0] ?? ""
    need(cookie, "Could not get owner cookie for live refresh.")
    const ctrlWs = new WebSocket(`ws://127.0.0.1:${appPort}/live`, { headers: { cookie, origin: baseUrl } } as never)
    try {
      await new Promise<void>((ok, fail) => {
        ctrlWs.onopen = () => ok()
        ctrlWs.onerror = () => fail(new Error("Control WS error"))
      })
      ctrlWs.send(JSON.stringify({ order: "home.refresh", ask: 999 }))
      await waitPage("live conflict banner appears while editing", `Boolean(document.querySelector(".folder-conflict")) && document.body.innerText.includes("Somebody else changed this file while you were editing it")`)
    } finally {
      try { ctrlWs.close() } catch {}
    }
    const stillPreserved = await evaluate<string>(`document.querySelector("textarea.folder-textarea")?.value ?? ""`)
    need(stillPreserved === liveDraft, `Live conflict overwrote owner draft: ${JSON.stringify(stillPreserved)}`)

    // 7d. Leave the live conflict before measuring a newly opened editor.
    await evaluate(`document.querySelector(".folder-editor > .orders button[type=button]").click()`)
    await waitPage("closed conflict editor", `!document.querySelector(".folder-editor")`)
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
    const phone = async (width: number, height = 800) => {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true })
      await waitPage(`phone ${width}×${height}`, `innerWidth === ${width} && innerHeight === ${height} && navigator.maxTouchPoints > 0`)
    }
    const checkEditor = async (name: "Edit" | "New skill", width: number) => {
      const label = `${name} at ${width}×800`
      const body = "Keep this line in the draft.\n".repeat(40)
      const reason = `Keep my ${name} reason at ${width}`
      const values = name === "Edit" ? [body, reason] : ["a".repeat(64), "Check the release", body, reason]
      const inspect = async (stage: string, expected?: string[], allowScroll = false) => {
        const state = await evaluate<{
          visible: boolean; hits: boolean; rect: object; overflow: number; scroll: number
          fields: boolean; values: string[]; hint: string; scrollable: boolean
        }>(`(() => {
          const form = document.querySelector(".folder-editor")
          const page = form.closest(".page")
          const save = form.querySelector("button[type=submit]")
          const rect = save.getBoundingClientRect()
          const bounds = page.getBoundingClientRect()
          const bar = document.querySelector(".tabbar")?.getBoundingClientRect()
          const bottom = Math.min(innerHeight, bounds.bottom, bar?.height ? bar.top : innerHeight)
          const fields = [...form.querySelectorAll("input, textarea")]
          const ta = form.querySelector("textarea")
          return {
            visible: save.textContent.trim() === "Save" && !save.disabled && rect.width >= 44 && rect.height >= 44
              && rect.left >= 0 && rect.right <= innerWidth && rect.top >= Math.max(0, bounds.top) && rect.bottom <= bottom,
            hits: [0.15, 0.5, 0.85].every(x => [0.1, 0.5, 0.9].every(y =>
              save.contains(document.elementFromPoint(rect.left + x * rect.width, rect.top + y * rect.height)))),
            rect: rect.toJSON(),
            overflow: Math.max(document.documentElement.scrollWidth - innerWidth, page.scrollWidth - page.clientWidth),
            scroll: page.scrollTop,
            fields: fields.every(f => parseFloat(getComputedStyle(f).fontSize) >= 16 && f.getBoundingClientRect().height >= 44)
              && ta.clientHeight >= 110 && [...form.querySelectorAll("button")].every(b => b.getBoundingClientRect().height >= 44),
            values: fields.map(f => f.value),
            hint: form.querySelector("small")?.textContent ?? "",
            scrollable: ta.scrollHeight > ta.clientHeight && ["auto", "scroll"].includes(getComputedStyle(ta).overflowY),
          }
        })()`)
        need(state.visible && state.hits && (allowScroll || state.scroll === 0), `${label} ${stage}: Save clipped, obstructed or scrolled: ${JSON.stringify(state.rect)}, scroll ${state.scroll}`)
        need(state.fields && state.overflow <= 0, `${label} ${stage}: field or touch sizing failed or horizontal overflow ${state.overflow}px`)
        if (expected) {
          need(JSON.stringify(state.values) === JSON.stringify(expected), `${label} ${stage}: draft fields changed`)
          need(state.scrollable, `${label} ${stage}: long draft must scroll inside the textarea`)
          if (name === "New skill") need(state.hint.includes(`skills/${expected[0]}/SKILL.md`), `${label}: missing skill path`)
        }
      }
      await inspect("on open")
      // Native setters exercise React's input handlers without scrolling a field into view.
      await evaluate(`((values) => {
        document.querySelectorAll(".folder-editor input, .folder-editor textarea").forEach((field, i) => {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, values[i])
          field.dispatchEvent(new Event("input", { bubbles: true }))
        })
      })(${JSON.stringify(values)})`)
      await inspect("filled", values)
      // A short viewport stands in for a keyboard that resizes the layout.
      await evaluate(`document.querySelector(".folder-textarea").focus({ preventScroll: true })`)
      await phone(width === 390 ? 360 : 390, 480)
      await evaluate(`document.querySelector(".folder-editor button[type=submit]").scrollIntoView({ block: "center" })`)
      await inspect("short viewport", values, true)
      await evaluate(`document.querySelector(".folder-textarea").blur()`)
      await phone(width)
      await inspect("after resize", values)
    }

    for (const width of [390, 360]) {
      await phone(width)
      await evaluate(`location.hash = "#folder/god%2FINSTRUCTIONS.md"`)
      await waitPage(`Edit button at ${width}px`, `Boolean(document.querySelector(".folder-file-bar button.go"))`)
      await evaluate(`document.querySelector(".folder-file-bar button.go").click()`)
      await waitPage(`folder edit textarea at ${width}px`, `Boolean(document.querySelector("textarea.folder-textarea"))`)
      await checkEditor("Edit", width)

      // Cancel Edit -> open History -> expand first entry -> check .folder-seg-tabs buttons >= 44px.
      await evaluate(`(() => {
        const cancel = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel")
        cancel?.click()
      })()`)
      await waitPage(`History button at ${width}px`, `[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "History")`)
      await evaluate(`(() => {
        const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "History")
        if (!btn) throw new Error("History button missing on phone")
        btn.click()
      })()`)
      await waitPage(`history entry at ${width}px`, `Boolean(document.querySelector(".folder-hist-toggle"))`)
      await evaluate(`document.querySelector(".folder-hist-toggle")?.click()`)
      await waitPage(`history tabs at ${width}px`, `document.querySelectorAll(".folder-seg-tabs button").length === 2`)
      const histCheck = await evaluate<{ tabs: { label: string; height: number }[]; overflow: number }>(`(() => ({
        tabs: [...document.querySelectorAll(".folder-seg-tabs button")].map(b => ({
          label: b.textContent?.trim() ?? "",
          height: Math.round(b.getBoundingClientRect().height * 10) / 10,
        })),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }))()`)
      need(histCheck.tabs.length === 2 && histCheck.tabs.every(t => t.height >= 44),
        `History .folder-seg-tabs buttons at ${width}px must be >= 44px high, got ${JSON.stringify(histCheck.tabs)}`)
      need(histCheck.overflow <= 0, `History view overflows horizontally at ${width}px by ${histCheck.overflow}px`)

      // New skill view: .folder-textarea font-size >= 16px, no overflow.
      await evaluate(`location.hash = "#folder"`)
      await waitPage(`New skill button at ${width}px`, `[...document.querySelectorAll("button")].some(b => b.textContent?.includes("New skill"))`)
      await evaluate(`(() => {
        const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("New skill"))
        if (!btn) throw new Error("New skill button missing on phone")
        btn.click()
      })()`)
      await waitPage(`New skill textarea at ${width}px`, `Boolean(document.querySelector("textarea.folder-textarea"))`)
      await checkEditor("New skill", width)
      await evaluate(`document.querySelector(".folder-editor > .orders button[type=button]").click()`)

      // Chat view: SavedLine link and .md-quest-ref card >= 44px tall, no overflow.
      await evaluate(`location.hash = "#w/p-folder-test/chat"`)
      await waitPage(`SavedLine and md-quest-ref at ${width}px`, `Boolean(document.querySelector(".saved-line a") && document.querySelector(".md-quest-ref"))`)
      const chatCheck = await evaluate<{ savedHeight: number; questRefHeight: number; overflow: number }>(`(() => ({
        savedHeight: Math.round(document.querySelector(".saved-line a").getBoundingClientRect().height * 10) / 10,
        questRefHeight: Math.round(document.querySelector(".md-quest-ref").getBoundingClientRect().height * 10) / 10,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }))()`)
      need(chatCheck.savedHeight >= 44, `SavedLine link at ${width}px must be >= 44px high, got ${chatCheck.savedHeight}px`)
      need(chatCheck.questRefHeight >= 44, `.md-quest-ref at ${width}px must be >= 44px high, got ${chatCheck.questRefHeight}px`)
      need(chatCheck.overflow <= 0, `Chat view overflows horizontally at ${width}px by ${chatCheck.overflow}px`)
    }
    await cdp("Emulation.clearDeviceMetricsOverride")
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: false })
  } finally {
    try { ws?.close() } catch {}
    try { chrome?.kill() } catch {}
    try { app.kill() } catch {}
    try { await Promise.allSettled([chrome?.exited, app.exited]) } catch {}
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

await verifySlowSaveAndConflictInBrowser()

console.log("All God's folder page SSR, route, and slow-push browser checks passed (encoded/plain routes, list groups, skill reader, 1500-char budget, history diff/then/take-back, offline/off/loading, plain wording, no false conflict during slow push, real conflict still reported).")
