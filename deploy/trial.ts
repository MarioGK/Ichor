/**
 * Plays the real Ichor engine through whole quests on this machine, without any model or real T3 Code.
 * Everything lives inside one temporary folder that is removed at the end, also after an error.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Quest, Task } from "../src/types.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

const root = process.env.ICHOR_TRIAL_ROOT
if (!root) {
  // Bun.spawn without `env` inherits the startup OS environ, not later mutations to process.env.
  // Re-exec inside a clean, isolated environment and remove the temporary folder on exit.
  const tmp = mkdtempSync("/tmp/ichor-trial-")
  const clean = () => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  const child = Bun.spawn([process.execPath, import.meta.path], {
    stdout: "inherit", stderr: "inherit", stdin: "inherit",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_TRIAL_ROOT: tmp,
      ICHOR_TRIAL_REAL_HOME: process.env.HOME ?? "",
      ICHOR_TRIAL_REAL_T3: process.env.T3CODE_HOME ?? "",
    },
  })
  process.on("SIGINT", () => { child.kill("SIGINT"); clean(); process.exit(130) })
  process.on("SIGTERM", () => { child.kill("SIGTERM"); clean(); process.exit(143) })
  let code = 1
  try { code = await child.exited } finally { clean() }
  if (existsSync(tmp)) { console.error("Temporary folder was left behind:", tmp); process.exit(1) }
  process.exit(code)
}

const realHome = process.env.ICHOR_TRIAL_REAL_HOME
const realT3 = process.env.ICHOR_TRIAL_REAL_T3
const ichorHome = `${root}/ichor`
const t3Home = `${root}/t3`
need(process.env.HOME === root && root !== realHome && root.startsWith("/tmp/ichor-trial-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === ichorHome && ichorHome.startsWith(root), "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === t3Home && t3Home !== realT3 && t3Home.startsWith(root), "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset during trials.")

// Confirm a child login shell without explicit `env` (as servers.ts spawns it) sees only the temporary folder.
const shellCheck = Bun.spawnSync(["bash", "-lc", 'printf "%s|%s" "$HOME" "$T3CODE_HOME"'], { stdout: "pipe", stderr: "pipe" })
need(new TextDecoder().decode(shellCheck.stdout) === `${root}|${t3Home}`, `Child shell escaped isolation: ${new TextDecoder().decode(shellCheck.stdout)}`)

// Git identity inside the temporary HOME only.
writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Trial\n\temail = trial@localhost\n[init]\n\tdefaultBranch = main\n")

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out
}

// --- Make-believe T3 Code CLI ---

export type Turn = {
  thread: string
  title: string
  model: string
  message: string
  branch: string
  worktree: string
  turn: number
  /** Writes a file inside the thread's worktree. */
  write: (relPath: string, content: string | Uint8Array) => void
  /** Commits everything in the worktree and pushes to origin/<branch>. */
  ship: (msg?: string) => string
  /** Runs git inside the thread's worktree. */
  git: (...args: string[]) => string
}

export type Reply = string | { text: string; status?: "completed" | "failed" | "running"; error?: unknown; pendingRequestCount?: number }
export type Agent = (t: Turn) => Reply | Promise<Reply>
type Step = Agent | Reply

/** Formats a value inside a ```json fence, as agents answer Ichor. */
export const json = (v: unknown) => `\`\`\`json\n${JSON.stringify(v)}\n\`\`\``

/** First call runs the first step, second call the second, and so on. */
export function seq(...steps: Step[]): Agent {
  let i = 0
  return t => {
    const s = steps[i++]
    if (s === undefined) throw new Error(`No answer left for "${t.title}" (call #${i}).`)
    return typeof s === "function" ? s(t) : s
  }
}

type RoleMap = Partial<Record<"god" | "leader" | "builder" | "tester" | "scout" | "repair" | "judge" | "check" | "any", Step | Step[]>>

/** Routes each turn by the tag in its thread title. A list of steps is played in order. */
export function byRole(map: RoleMap): Agent {
  const handlers: Record<string, Agent> = {}
  for (const [k, v] of Object.entries(map)) {
    if (v === undefined) continue
    handlers[k] = Array.isArray(v) ? seq(...v) : typeof v === "function" ? v : () => v
  }
  const roleOf = (title: string) => {
    if (title.startsWith("[GOD]")) return "god"
    if (title.includes("[LEADER]")) return "leader"
    if (title.includes("[JUDGE")) return "judge"
    if (title.includes("[CHECK]") || title.includes("[HELPER]")) return "check"
    if (title.includes("[REPAIR]")) return "repair"
    if (title.includes("[TESTER]")) return "tester"
    if (title.includes("[SCOUT]")) return "scout"
    if (title.includes("[BUILDER]")) return "builder"
    return "any"
  }
  return t => {
    const fn = handlers[roleOf(t.title)] ?? handlers.any
    if (!fn) throw new Error(`No handler for "${t.title}".`)
    return fn(t)
  }
}

const FAKE_T3 = `import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
const home = process.env.T3CODE_HOME!
const threadsDir = \`\${home}/threads\`, worktreesDir = \`\${home}/worktrees\`
const projectsFile = \`\${home}/projects.json\`, urlFile = \`\${home}/agent.url\`
mkdirSync(threadsDir, { recursive: true })
mkdirSync(worktreesDir, { recursive: true })

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const flags = (name: string) => { const out: string[] = []; for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]!); return out }
const effortOf = () => flags("--option").find(x => x.startsWith("effort="))?.slice(7) ?? ""
const atomicWrite = (path: string, data: unknown) => { const tmp = \`\${path}.\${process.pid}.\${Math.random().toString(36).slice(2)}\`; writeFileSync(tmp, JSON.stringify(data)); renameSync(tmp, path) }
const threadPath = (id: string) => \`\${threadsDir}/\${id}.json\`
const readThread = (id: string) => { const p = threadPath(id); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined }
const readInput = async (arg: string | undefined) => arg === "-" ? await Bun.stdin.text() : (arg ?? "")

async function askAgent(payload: Record<string, unknown>) {
  const endpoint = readFileSync(urlFile, "utf8").trim()
  const r = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  if (!r.ok) { console.error(await r.text()); process.exit(1) }
  return await r.json() as { text?: string; status?: string; error?: unknown; pendingRequestCount?: number }
}

const [cmd, sub] = args
if (cmd === "project" && sub === "add") {
  const dir = args[2]!, title = flag("--title") ?? ""
  const list: { dir: string; title: string }[] = existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")) : []
  if (list.some(p => p.dir === dir)) { console.error("ProjectAlreadyExists"); process.exit(1) }
  list.push({ dir, title })
  atomicWrite(projectsFile, list)
  process.exit(0)
}

if (cmd === "thread" && sub === "list") {
  const project = flag("--project")
  const out = []
  for (const name of readdirSync(threadsDir)) {
    if (!name.endsWith(".json")) continue
    const d = JSON.parse(readFileSync(\`\${threadsDir}/\${name}\`, "utf8"))
    if (d.settled) continue
    if (project && d.projectDir !== project) continue
    out.push({ threadId: d.threadId, title: d.title, status: d.status, link: d.link, updatedAt: d.updatedAt })
  }
  console.log(JSON.stringify(out))
  process.exit(0)
}

if (cmd === "thread" && sub === "show") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const n = Number(flag("--messages") ?? 0)
  const messages = n > 0 ? (d.messages ?? []).slice(-n) : []
  console.log(JSON.stringify({
    thread: { threadId: d.threadId, status: d.status, link: d.link, branch: d.branch, updatedAt: d.updatedAt, runCount: d.runCount ?? 1, pendingRequestCount: d.pendingRequestCount ?? 0 },
    messages,
    ...(d.error !== undefined ? { error: d.error } : {}),
  }))
  process.exit(0)
}

if (cmd === "thread" && sub === "configure") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const provider = flag("--provider") ?? d.provider, model = flag("--model") ?? d.model, effort = effortOf()
  d.provider = provider; d.model = model; d.effort = effort
  d.fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "settle") {
  const id = args[2]!, d = readThread(id)
  if (d) { d.settled = true; d.updatedAt = new Date().toISOString(); atomicWrite(threadPath(id), d) }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "start") {
  const projectDir = args[2]!, message = await readInput(args[3])
  const title = flag("--title") ?? "", provider = flag("--provider") ?? "", model = flag("--model") ?? "", effort = effortOf()
  const base = flag("--worktree") ?? "HEAD", branch = flag("--branch") ?? ""
  const fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  const threadId = \`thr-\${crypto.randomUUID().slice(0, 12)}\`
  const worktree = \`\${worktreesDir}/\${threadId}\`
  const wtScript = \`set -e
exec 9>"$DIR.wt.lock"; flock -w 60 9
old=$(git -C "$DIR" worktree list --porcelain | awk -v b="refs/heads/$BRANCH" '$1=="worktree"{w=$2} $1=="branch" && $2==b{print w; exit}')
[ -z "$old" ] || git -C "$old" checkout -q --detach 2>/dev/null || true
git -C "$DIR" worktree add -q -B "$BRANCH" "$WT" "$BASE"\`
  const wt = Bun.spawnSync(["bash", "-c", wtScript], { env: { ...process.env, DIR: projectDir, BRANCH: branch, WT: worktree, BASE: base }, stdout: "pipe", stderr: "pipe" })
  if (wt.exitCode !== 0) { console.error(new TextDecoder().decode(wt.stderr) || "worktree add failed"); process.exit(1) }
  const doc: any = {
    threadId, projectDir, title, provider, model, effort, fullModel, branch, worktree,
    link: \`t3://trial/\${threadId}\`, status: "running", updatedAt: new Date().toISOString(), runCount: 1, pendingRequestCount: 0,
    messages: [{ role: "user", text: message }],
  }
  atomicWrite(threadPath(threadId), doc)
  const reply = await askAgent({ thread: threadId, title, model: fullModel, message, branch, worktree, turn: 1 })
  doc.status = reply.status ?? "completed"
  doc.error = reply.error
  doc.pendingRequestCount = reply.pendingRequestCount ?? 0
  if (doc.status !== "running" && reply.text !== undefined) doc.messages.push({ role: "assistant", text: reply.text })
  doc.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(threadId), doc)
  console.log(JSON.stringify({ threadId }))
  process.exit(0)
}

if (cmd === "thread" && sub === "send") {
  const id = args[2]!, message = await readInput(args[3]), d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.runCount = (d.runCount ?? 1) + 1
  d.messages.push({ role: "user", text: message })
  d.status = "running"
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  const reply = await askAgent({ thread: id, title: d.title, model: d.fullModel, message, branch: d.branch, worktree: d.worktree, turn: d.runCount })
  d.status = reply.status ?? "completed"
  d.error = reply.error
  d.pendingRequestCount = reply.pendingRequestCount ?? 0
  if (d.status !== "running" && reply.text !== undefined) d.messages.push({ role: "assistant", text: reply.text })
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

console.error(\`Unknown trial t3 command: \${args.join(" ")}\`)
process.exit(1)
`

const versionDir = `${t3Home}/runtime/versions/trial`
mkdirSync(`${t3Home}/userdata`, { recursive: true })
mkdirSync(versionDir, { recursive: true })
writeFileSync(`${t3Home}/userdata/server-runtime.json`, JSON.stringify({ serverVersion: "trial" }))
writeFileSync(`${versionDir}/t3.ts`, FAKE_T3)
writeFileSync(`${versionDir}/t3`, `#!/usr/bin/env bash\nexec "${process.execPath}" "${versionDir}/t3.ts" "$@"\n`)
chmodSync(`${versionDir}/t3`, 0o755)

// Dynamic imports AFTER the isolated environment is in place.
const store = await import("../src/store.ts")
const quests = await import("../src/quests.ts")
const going = await import("../src/going.ts")
const models = await import("../src/models.ts")
const t3 = await import("../src/t3.ts")

need(store.home.startsWith(root), `Store home escaped the temporary folder: ${store.home}`)
need(store.state.kind === "file", `Expected local file store, got ${store.state.kind}`)

// Two local servers with ssh null and fresh load renewed every few seconds.
const SERVERS = ["alpha", "beta"] as const
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const id of SERVERS) {
  store.save("server", { id, ssh: null, on: true })
  store.show("server", { id, ssh: null, on: true, load: freshLoad() })
}
const renew = setInterval(() => {
  for (const id of SERVERS) {
    const s = store.get("server", id)
    if (s) store.show("server", { ...s, load: freshLoad() })
  }
}, 5_000)
renew.unref()

// In-process handler for turns coming from the make-believe t3 CLI.
type RecordedTurn = { thread: string; title: string; model: string; message: string; branch: string; worktree: string; turn: number }
let currentAgent: Agent = () => { throw new Error("No scenario agent set.") }
let currentTurns: RecordedTurn[] = []

const agentServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    try {
      const body = await r.json() as RecordedTurn
      currentTurns.push(body)
      const turn: Turn = {
        ...body,
        write(relPath, content) {
          const full = join(body.worktree, relPath)
          mkdirSync(dirname(full), { recursive: true })
          writeFileSync(full, content)
        },
        git: (...args) => gitCmd(args, body.worktree),
        ship(msg = `Work on ${body.branch}`) {
          gitCmd(["add", "-A"], body.worktree)
          gitCmd(["commit", "-q", "-m", msg], body.worktree)
          gitCmd(["push", "-q", "-u", "origin", `HEAD:${body.branch}`], body.worktree)
          return gitCmd(["rev-parse", "HEAD"], body.worktree).trim()
        },
      }
      const res = await currentAgent(turn)
      const out = typeof res === "string" ? { text: res, status: "completed" } : { status: "completed", ...res }
      return Response.json(out)
    } catch (e) {
      return new Response(e instanceof Error ? e.message : String(e), { status: 500 })
    }
  },
})
writeFileSync(`${t3Home}/agent.url`, `http://127.0.0.1:${agentServer.port}/turn`)

const defaultModels: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

const origRunning = going.probe.running
let repoSeq = 0

function makeBareRepo(files: Record<string, string> = { "README.md": "# Trial\n" }): string {
  const id = ++repoSeq
  const bare = `${root}/repos/repo-${id}.git`
  const seed = `${root}/repos/seed-${id}`
  mkdirSync(`${root}/repos`, { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", bare])
  gitCmd(["clone", "-q", bare, seed])
  for (const [rel, content] of Object.entries(files)) {
    const full = join(seed, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitCmd(["add", "-A"], seed)
  gitCmd(["commit", "-q", "-m", "Initial commit"], seed)
  gitCmd(["push", "-q", "-u", "origin", "main"], seed)
  rmSync(seed, { recursive: true, force: true })
  return bare
}

type ScenarioContext = {
  project: (overrides?: Partial<Project>, seedFiles?: Record<string, string>) => Project
  post: typeof quests.post
  act: typeof quests.act
  agent: (fn: Agent) => void
  waitFor: (questId: string, pred: (q: Quest) => boolean, ms?: number) => Promise<Quest>
  waitUntil: <T>(what: string, pred: () => T, ms?: number) => Promise<NonNullable<T>>
  mainFile: (p: Project, relPath: string) => string
  mainCommit: (p: Project) => string
  tasks: (questId: string) => Task[]
  turns: RecordedTurn[]
  store: typeof store
  probe: typeof going.probe
}

async function waitUntil<T>(what: string, pred: () => T, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    quests.tick()
    const v = pred()
    if (v) return v as NonNullable<T>
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

async function waitFor(questId: string, pred: (q: Quest) => boolean, ms = 30_000): Promise<Quest> {
  try {
    return await waitUntil(`quest ${questId}`, () => {
      const q = store.get("quest", questId)
      return q && pred(q) ? q : undefined
    }, ms)
  } catch (e) {
    const q = store.get("quest", questId)
    const tasks = store.all("task").filter(t => t.quest === questId).map(t => `T${t.n}:${t.state}${t.why ? `(${t.why})` : ""}`).join(", ")
    throw new Error(`${e instanceof Error ? e.message : e} [state=${q?.state} round=${q?.round} why=${q?.why ?? ""} tasks=${tasks}]`)
  }
}

let failed = 0
async function scenario(name: string, run: (c: ScenarioContext) => Promise<void>) {
  const started = Date.now()
  currentTurns = []
  currentAgent = () => { throw new Error(`Scenario "${name}" set no agent.`) }
  going.probe.running = origRunning
  const ctx: ScenarioContext = {
    project(overrides = {}, seedFiles) {
      const id = overrides.id ?? store.newId()
      const url = overrides.url ?? makeBareRepo(seedFiles)
      return store.save("project", {
        id, name: overrides.name ?? `proj-${repoSeq}`, url, branch: "main",
        rule: "any", servers: [], push: "alone", models: { ...defaultModels }, ...overrides,
      })
    },
    post: quests.post,
    act: quests.act,
    agent(fn) { currentAgent = fn },
    waitFor,
    waitUntil,
    mainFile: (p, rel) => gitCmd(["--git-dir", p.url, "show", `${p.branch}:${rel}`]),
    mainCommit: p => gitCmd(["--git-dir", p.url, "rev-parse", p.branch]).trim(),
    tasks: questId => store.all("task").filter(t => t.quest === questId).sort((a, b) => a.n - b.n),
    get turns() { return currentTurns },
    store,
    probe: going.probe,
  }
  try {
    await run(ctx)
    console.log(`PASS ${name} (${Date.now() - started}ms)`)
  } catch (e) {
    failed++
    console.error(`FAIL ${name}: ${e instanceof Error ? e.message : e}`)
  } finally {
    going.probe.running = origRunning
  }
}

function cleanup() {
  clearInterval(renew)
  agentServer.stop(true)
}
process.on("SIGINT", () => { cleanup(); process.exit(130) })
process.on("SIGTERM", () => { cleanup(); process.exit(143) })

// --- Scenarios ---

const passCheck = json({ passed: true, checks: [{ what: "verify diff", passed: true, saw: "ok" }], problems: [] })
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")

try {
  await scenario("two-task quest is planned, built, checked, judged, pushed and delivered", async c => {
    const p = c.project({ push: "alone" })
    c.agent(byRole({
      leader: json({
        summary: "Add alpha.txt and beta.txt in parallel.",
        hard: 1,
        tasks: [
          { n: 1, title: "Add alpha", brief: "Create alpha.txt", role: "builder", done_means: "alpha.txt exists", files: ["alpha.txt"], after: [] },
          { n: 2, title: "Add beta", brief: "Create beta.txt", role: "builder", done_means: "beta.txt exists", files: ["beta.txt"], after: [] },
        ],
        tests: ["Both files are present on main"],
        ask: false,
      }),
      builder: t => {
        const file = t.title.includes("alpha") ? "alpha.txt" : "beta.txt"
        t.write(file, `${file}\n`)
        t.ship(`Add ${file}`)
        return json({ done: true, summary: `Created ${file}`, checks: [{ what: `read ${file}`, passed: true, saw: file }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["alpha.txt and beta.txt are both present"], problems: [] }),
    }))
    const q = c.post(p, { title: "Add two files", goal: "alpha.txt and beta.txt exist on main" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.commit && done.commit === c.mainCommit(p), "Judged commit must match main.")
    need(c.mainFile(p, "alpha.txt") === "alpha.txt\n" && c.mainFile(p, "beta.txt") === "beta.txt\n", "Both files must be on main.")
    const tasks = c.tasks(q.id)
    need(tasks.length === 2 && tasks.every(t => t.state === "done" && !!t.checked && !!t.commit), "Both tasks must be checked and done.")
    need(c.turns.length === 6, `Expected 6 turns (leader, 2 builders, 2 checks, judge), saw ${c.turns.length}.`)
  })

  await scenario("judge sends it back once, repair fixes it, and it delivers", async c => {
    const p = c.project({ push: "alone" })
    c.agent(byRole({
      leader: json({
        summary: "Create greet.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write greet.txt", brief: "Create greet.txt saying hello", role: "builder", done_means: "greet.txt says hello", files: ["greet.txt"], after: [] },
        ],
        tests: ["greet.txt says hello"],
        ask: false,
      }),
      builder: t => {
        t.write("greet.txt", "helo\n")
        t.ship("Write greet.txt")
        return json({ done: true, summary: "Wrote greet.txt", checks: [{ what: "cat greet.txt", passed: true, saw: "helo" }] })
      },
      check: passCheck,
      judge: [
        json({ passed: false, evidence: ["greet.txt has a typo"], problems: ["Fix typo in greet.txt: write hello instead of helo"] }),
        json({ passed: true, evidence: ["greet.txt now says hello"], problems: [] }),
      ],
      repair: t => {
        t.write("greet.txt", "hello\n")
        t.ship("Fix typo in greet.txt")
        return json({ done: true, summary: "Fixed typo in greet.txt", checks: [{ what: "cat greet.txt", passed: true, saw: "hello" }] })
      },
    }))
    const q = c.post(p, { title: "Write greeting", goal: "greet.txt says hello" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.round === 2, `Expected 2 judging rounds, saw ${done.round}.`)
    need(c.mainFile(p, "greet.txt") === "hello\n", "Repaired greet.txt must be on main.")
    need(c.tasks(q.id).length === 2 && c.tasks(q.id)[1]!.role === "repair", "A repair task must have run.")
  })

  await scenario("failed check goes back to builder in same thread and only checked commit is merged", async c => {
    const p = c.project({ push: "alone" })
    let builderThread = "", builderBranch = "", checkedCommit = "", builderWorktree = ""
    c.agent(byRole({
      leader: json({
        summary: "Write calc.txt with 42.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write calc", brief: "Write 42 to calc.txt", role: "builder", done_means: "calc.txt says 42", files: ["calc.txt"], after: [] },
        ],
        tests: ["calc.txt says 42"],
        ask: false,
      }),
      builder: [
        t => {
          builderThread = t.thread
          builderBranch = t.branch
          builderWorktree = t.worktree
          t.write("calc.txt", "41\n")
          t.ship("Write 41")
          return json({ done: true, summary: "Wrote calc.txt (41)", checks: [{ what: "cat calc.txt", passed: true, saw: "41" }] })
        },
        t => {
          need(t.thread === builderThread && t.turn === 2, `Expected repair in same thread (${builderThread}, turn 2), got ${t.thread} turn ${t.turn}.`)
          need(t.message.includes("calc.txt says 41 instead of 42"), "Builder must receive the check's failure reason.")
          t.write("calc.txt", "42\n")
          checkedCommit = t.ship("Fix calc.txt to 42")
          return json({ done: true, summary: "Fixed calc.txt to 42", checks: [{ what: "cat calc.txt", passed: true, saw: "42" }] })
        },
      ],
      check: [
        t => {
          need(t.title.includes("[CHECK]"), `Expected [CHECK] title, got ${t.title}.`)
          need(t.model === defaultModels.helper, `Expected helper model, got ${t.model}.`)
          return json({ passed: false, checks: [{ what: "cat calc.txt", passed: false, saw: "41" }], problems: ["calc.txt says 41 instead of 42"] })
        },
        () => {
          // Simulate an extra commit pushed to the builder's branch AFTER t.commit was resolved.
          writeFileSync(join(builderWorktree, "unverified.txt"), "should not be merged\n")
          gitCmd(["add", "unverified.txt"], builderWorktree)
          gitCmd(["commit", "-q", "-m", "Late unverified push"], builderWorktree)
          gitCmd(["push", "-q", "origin", `HEAD:${builderBranch}`], builderWorktree)
          return json({ passed: true, checks: [{ what: "cat calc.txt", passed: true, saw: "42" }], problems: [] })
        },
      ],
      judge: json({ passed: true, evidence: ["calc.txt says 42"], problems: [] }),
    }))
    const q = c.post(p, { title: "Calculate 42", goal: "calc.txt says 42" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    const [task] = c.tasks(q.id)
    need(task && task.commit === checkedCommit, `Expected task.commit ${checkedCommit}, saw ${task?.commit}.`)
    need(task.checked && task.checked.length > 0, "Expected task.checked summary.")
    need(task.tried?.length === 1 && task.tried[0]!.includes("41 instead of 42"), "task.tried must record the failed check.")
    need(done.events?.some(e => e.what === "again" && e.why?.includes("41 instead of 42")), "Quest events must record 'again' with reason.")
    need(c.mainFile(p, "calc.txt") === "42\n", "Repaired calc.txt must be on main.")
    let leaked = false
    try { c.mainFile(p, "unverified.txt"); leaked = true } catch {}
    need(!leaked, "Only the checked commit must be merged; unverified.txt must not be on main.")
  })

  await scenario("two failures lead to one new plan that keeps finished work", async c => {
    const p = c.project({ push: "alone" })
    let keepRuns = 0, replanSawKeep = false, replanSawFailed = false
    c.agent(byRole({
      leader: [
        json({
          summary: "Write keep.txt and risky.txt.",
          hard: 2,
          tasks: [
            { n: 1, title: "Write keep", brief: "Create keep.txt", role: "builder", done_means: "keep.txt exists", files: ["keep.txt"], after: [] },
            { n: 2, title: "Write risky", brief: "Create risky.txt via approach A", role: "builder", done_means: "risky.txt passes", files: ["risky.txt"], after: [1] },
          ],
          tests: ["keep.txt and final output exist"],
          ask: false,
        }),
        t => {
          replanSawKeep = existsSync(join(t.worktree, "keep.txt")) && readFileSync(join(t.worktree, "keep.txt"), "utf8") === "kept\n"
          replanSawFailed = t.message.includes("approach A broke") && t.message.includes("approach A still broke") && t.message.includes("Created keep.txt")
          return json({
            summary: "Keep task 1 and finish via alt.txt.",
            hard: 2,
            tasks: [
              { n: 3, title: "Write alt", brief: "Create alt.txt instead", role: "builder", done_means: "alt.txt exists", files: ["alt.txt"], after: [1] },
            ],
            tests: ["keep.txt and alt.txt exist"],
            ask: false,
          })
        },
      ],
      builder: t => {
        if (t.title.includes("Write keep")) {
          keepRuns++
          t.write("keep.txt", "kept\n")
          t.ship("Add keep.txt")
          return json({ done: true, summary: "Created keep.txt", checks: [{ what: "cat keep.txt", passed: true, saw: "kept" }] })
        }
        if (t.title.includes("Write risky")) {
          t.write("risky.txt", `try ${t.turn}\n`)
          t.ship(`Risky try ${t.turn}`)
          return json({ done: true, summary: `Tried risky (${t.turn})`, checks: [{ what: "check risky", passed: true, saw: "ok" }] })
        }
        need(existsSync(join(t.worktree, "keep.txt")), "New plan's task must start from quest branch with finished work.")
        t.write("alt.txt", "alternative\n")
        t.ship("Add alt.txt")
        return json({ done: true, summary: "Created alt.txt", checks: [{ what: "cat alt.txt", passed: true, saw: "alternative" }] })
      },
      check: t => {
        if (t.title.includes("Write risky")) {
          const prev = c.turns.filter(x => x.title.includes("Write risky") && x.title.includes("[CHECK]")).length
          return json({ passed: false, checks: [], problems: [prev === 1 ? "approach A broke" : "approach A still broke"] })
        }
        return passCheck
      },
      judge: json({ passed: true, evidence: ["keep.txt and alt.txt are both on the branch"], problems: [] }),
    }))
    const q = c.post(p, { title: "Replan keeping finished work", goal: "keep.txt and alt.txt exist on main" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.replanned && done.replanned.includes("approach A broke"), "quest.replanned must record what was tried.")
    need(replanSawKeep, "Leader replanning must start from the quest branch containing keep.txt.")
    need(replanSawFailed, "Leader replanning prompt must include finished summary and both failure reasons.")
    need(keepRuns === 1, `Finished task 1 must not be re-run (ran ${keepRuns} times).`)
    const tasks = c.tasks(q.id)
    need(tasks.length === 2 && tasks[0]!.n === 1 && tasks[0]!.state === "done" && tasks[1]!.n === 3 && tasks[1]!.after.includes(1),
      `Expected tasks [1 (done), 3 (after [1])], got ${JSON.stringify(tasks.map(t => ({ n: t.n, state: t.state, after: t.after })))}.`)
    need(c.mainFile(p, "keep.txt") === "kept\n" && c.mainFile(p, "alt.txt") === "alternative\n", "Both kept and replanned files must be on main.")
  })

  await scenario("two plans that both fail leave the quest stuck and Try again clears it", async c => {
    const p = c.project({ push: "alone" })
    let allowPass = false
    c.agent(byRole({
      leader: [
        json({
          summary: "First plan.",
          hard: 1,
          tasks: [{ n: 1, title: "Plan one task", brief: "Do plan one", role: "builder", done_means: "ok.txt exists", files: ["ok.txt"], after: [] }],
          tests: ["ok.txt exists"],
          ask: false,
        }),
        json({
          summary: "Second plan.",
          hard: 1,
          tasks: [{ n: 2, title: "Plan two task", brief: "Do plan two", role: "builder", done_means: "ok.txt exists", files: ["ok.txt"], after: [] }],
          tests: ["ok.txt exists"],
          ask: false,
        }),
      ],
      builder: t => {
        if (!allowPass) {
          const tag = t.title.includes("one") ? "way-one" : "way-two"
          return json({ done: false, summary: `${tag} failed`, checks: [] })
        }
        t.write("ok.txt", "recovered\n")
        t.ship("Recover after Try again")
        return json({ done: true, summary: "Wrote ok.txt", checks: [{ what: "cat ok.txt", passed: true, saw: "recovered" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok.txt says recovered"], problems: [] }),
    }))
    const q = c.post(p, { title: "Two failing plans", goal: "ok.txt exists" })
    const stuck = await c.waitFor(q.id, x => x.state === "stuck")
    need(stuck.why?.includes("way-one failed") && stuck.why?.includes("way-two failed"), `Stuck reason must mention both plans, got: ${stuck.why}`)
    need(c.turns.filter(t => t.title.includes("[LEADER]")).length === 2, "Must replan only once before getting stuck.")

    allowPass = true
    c.act(stuck, "again")
    const afterAgain = c.store.get("quest", q.id)!
    need(afterAgain.replanned === undefined, "Try again must clear quest.replanned.")
    const [resetTask] = c.tasks(q.id)
    need(resetTask && resetTask.tries === 0 && !resetTask.tried?.length, "Try again must clear task tries and tried.")
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(c.mainFile(p, "ok.txt") === "recovered\n", "Quest must deliver after Try again.")
  })

  await scenario("lost server with parked work resumes from parked branch on another server", async c => {
    const p = c.project({ push: "alone" })
    let firstServer = "", sawParkedFile = false, sawParkedPrompt = false, secondTries = 0
    c.agent(byRole({
      leader: json({
        summary: "Write wip.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write wip", brief: "Create wip.txt", role: "builder", done_means: "wip.txt has both lines", files: ["wip.txt"], after: [] }],
        tests: ["wip.txt has both lines"],
        ask: false,
      }),
      builder: [
        t => {
          // Leave unfinished uncommitted work in the worktree and keep turn running while server is parked & lost.
          t.write("wip.txt", "part-one\n")
          return { text: "", status: "running" }
        },
        t => {
          sawParkedFile = existsSync(join(t.worktree, "wip.txt")) && readFileSync(join(t.worktree, "wip.txt"), "utf8") === "part-one\n"
          sawParkedPrompt = /unfinished work/i.test(t.message) && t.message.includes("origin/ichor/q") && t.message.includes("-parked")
          const cur = c.tasks(q.id)[0]
          secondTries = cur?.tries ?? 0
          t.write("wip.txt", `${readFileSync(join(t.worktree, "wip.txt"), "utf8")}part-two\n`)
          t.ship("Finish parked wip.txt")
          return json({ done: true, summary: "Finished wip.txt", checks: [{ what: "cat wip.txt", passed: true, saw: "part-one part-two" }] })
        },
      ],
      check: passCheck,
      judge: json({ passed: true, evidence: ["wip.txt has part-one and part-two"], problems: [] }),
    }))
    const q = c.post(p, { title: "Resume parked work", goal: "wip.txt has part-one and part-two" })
    try {
      const runningTask = await c.waitUntil("task 1 running", () => {
        const t = c.tasks(q.id)[0]
        return t?.state === "running" && t.run ? t : undefined
      })
      firstServer = runningTask.run!.server
      const srv = c.store.get("server", firstServer)!
      const parked = await t3.park(srv, runningTask.run)
      need(parked.ok, `Parking failed: ${parked.why}`)
      // Simulate server loss: removing the server makes t3.look fail immediately as lost.
      c.store.remove("server", firstServer)
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
      need(done.state === "delivered", "Quest must deliver on surviving server.")
      need(sawParkedFile, "Second try must start with uncommitted wip.txt from parked work.")
      need(sawParkedPrompt, "prompts.party must tell the builder about earlier unfinished work and origin/<quest branch>.")
      need(secondTries <= 1, `Lost server must not count as a failed try (tries=${secondTries}).`)
      need(c.mainFile(p, "wip.txt") === "part-one\npart-two\n", "Combined parked and finished work must be on main.")
    } finally {
      if (firstServer && !c.store.get("server", firstServer)) {
        c.store.save("server", { id: firstServer, ssh: null, on: true })
        c.store.show("server", { id: firstServer, ssh: null, on: true, load: freshLoad() })
      }
    }
  })

  await scenario("limit hit parks worktree automatically and continues on fallback model", async c => {
    const fallbackModel = "claudeAgent/claude-sonnet-5-5:medium"
    const p = c.project({ push: "alone", fallback: "auto", allowed: { party: [fallbackModel] } })
    let sawParked = false, secondModel = ""
    c.agent(byRole({
      leader: json({
        summary: "Write lim.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write lim", brief: "Create lim.txt", role: "builder", done_means: "lim.txt has both lines", files: ["lim.txt"], after: [] }],
        tests: ["lim.txt has both lines"],
        ask: false,
      }),
      builder: [
        t => {
          t.write("lim.txt", "before-limit\n")
          return { text: "usage limit reached (429)", status: "failed" }
        },
        t => {
          secondModel = t.model
          sawParked = existsSync(join(t.worktree, "lim.txt")) && readFileSync(join(t.worktree, "lim.txt"), "utf8") === "before-limit\n"
          t.write("lim.txt", `${readFileSync(join(t.worktree, "lim.txt"), "utf8")}after-limit\n`)
          t.ship("Finish lim.txt")
          return json({ done: true, summary: "Finished lim.txt", checks: [{ what: "cat lim.txt", passed: true, saw: "ok" }] })
        },
      ],
      check: passCheck,
      judge: json({ passed: true, evidence: ["lim.txt has both lines"], problems: [] }),
    }))
    try {
      const q = c.post(p, { title: "Park on limit", goal: "lim.txt has both lines" })
      await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
      need(sawParked, "Limit hit must park the worktree before switching to the fallback model.")
      need(secondModel === fallbackModel, `Expected fallback model ${fallbackModel}, got ${secondModel}.`)
      need(c.mainFile(p, "lim.txt") === "before-limit\nafter-limit\n", "lim.txt must contain both parts.")
    } finally {
      models.clearLimits()
    }
  })

  await scenario("pictures named by builder are taken over into quest.shots", async c => {
    const p = c.project({ push: "alone" })
    const shotPath = `${root}/ichor/shots/home.png`
    c.agent(byRole({
      leader: json({
        summary: "Update page and take screenshot.",
        hard: 1,
        tasks: [{ n: 1, title: "Update page", brief: "Write page.txt and take a screenshot", role: "builder", done_means: "page.txt exists", files: ["page.txt"], after: [] }],
        tests: ["page.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("page.txt", "visible change\n")
        t.ship("Update page")
        mkdirSync(dirname(shotPath), { recursive: true })
        writeFileSync(shotPath, TINY_PNG)
        return json({
          done: true,
          summary: "Updated page",
          checks: [{ what: "cat page.txt", passed: true, saw: "visible change" }],
          shots: [
            { file: shotPath, what: "Home page after update" },
            { file: "/etc/passwd", what: "Must be skipped safely" },
          ],
        })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["page.txt exists"], problems: [] }),
    }))
    const q = c.post(p, { title: "Visible change", goal: "page.txt exists with screenshot proof" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.shots?.length === 1, `Expected 1 valid shot in quest.shots, got ${JSON.stringify(done.shots)}.`)
    const shot = done.shots[0]!
    need(shot.by === "builder" && shot.n === 1 && shot.what === "Home page after update", `Unexpected shot metadata: ${JSON.stringify(shot)}`)
    const media = c.store.get("media", shot.id)
    need(media && media.type === "image/png" && media.project === p.id, `Expected stored PNG media for shot ${shot.id}.`)
  })

  await scenario("check without a usable answer retries once then proceeds with note for Judge", async c => {
    const p = c.project({ push: "alone" })
    c.agent(byRole({
      leader: json({
        summary: "Write note.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write note", brief: "Create note.txt", role: "builder", done_means: "note.txt exists", files: ["note.txt"], after: [] }],
        tests: ["note.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("note.txt", "hello\n")
        t.ship("Add note.txt")
        return json({ done: true, summary: "Created note.txt", checks: [{ what: "cat note.txt", passed: true, saw: "hello" }] })
      },
      check: [
        "Looks good to me, forgot JSON!",
        "Still no usable JSON block here.",
      ],
      judge: json({ passed: true, evidence: ["note.txt exists and says hello"], problems: [] }),
    }))
    const q = c.post(p, { title: "Unusable check answers", goal: "note.txt exists on main" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    const checks = c.turns.filter(t => t.title.includes("[CHECK]"))
    need(checks.length === 2, `Expected 2 helper check attempts, saw ${checks.length}.`)
    const [task] = c.tasks(q.id)
    need(task?.state === "done" && !!task.checked && /nobody else checked/i.test(task.checked), `Expected task.checked note, got: ${task?.checked}`)
    need(done.state === "delivered" && c.mainFile(p, "note.txt") === "hello\n", "Quest must still go to Judge and deliver.")
  })
} finally {
  cleanup()
}

process.exit(failed ? 1 : 0)
